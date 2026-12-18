/* Mapa Wi-Fi — mapeia rotas dos manobristas e depois o sinal Wi-Fi sobre elas.
   Dados vêm do app Android (window.Android) ou do simulador (window.SimBridge) no PC. */
'use strict';

const BR = window.Android || window.SimBridge;
const SIM = !window.Android;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const fmtTime = (t) => new Date(t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const fmtDur = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };

const DEFAULTS = { gpsOnly: true, smooth: true, intervalMs: 1000, pingEnabled: true, pingTarget: '', pingEveryMs: 2000, maxAcc: 25, good: -67, fair: -75, scanEveryS: 30 };

function newProject() {
  return { version: 1, name: 'Pátio', createdAt: Date.now(), settings: { ...DEFAULTS }, origin: null, routes: [], marks: [], sessions: [], apNames: {} };
}

let P = newProject();
const live = { posMode: 'gps', ar: { pose: null, cps: [], fit: null, run: null, awaiting: false, starting: false, pendingInstall: false }, kf: {}, rejected: 0, skipped: 0, raw: null, loc: null, wifi: null, ping: null, scan: null, mode: 'idle', route: null, session: null, follow: true, scanTimer: null };
const view = { tab: 'area', metric: 'avg', cell: 5, points: false, roams: true, aps: true, zones: true, base: 0 };

/* ------------------------------------------------------------------ persistência */
let saveTimer = null;
function save(now) {
  clearTimeout(saveTimer);
  const doIt = () => { const ok = BR.save(JSON.stringify(P)); if (!ok) toast('⚠ Falha ao salvar'); };
  if (now) doIt(); else saveTimer = setTimeout(doIt, 1500);
}
function load() {
  try {
    const raw = BR.load();
    if (raw) {
      const p = JSON.parse(raw);
      P = Object.assign(newProject(), p);
      P.settings = Object.assign({ ...DEFAULTS }, p.settings || {});
    }
  } catch (e) { toast('Não consegui ler o projeto salvo'); }
}

/* ------------------------------------------------------------------ geometria (metros locais) */
function ensureOrigin(lat, lon) { if (!P.origin) P.origin = [lat, lon]; }
function kx() { return 111320 * Math.cos((P.origin ? P.origin[0] : 0) * Math.PI / 180); }
function toXY(lat, lon) { const o = P.origin || [lat, lon]; return [(lon - o[1]) * kx(), (lat - o[0]) * 110540]; }
function fromXY(x, y) { const o = P.origin; return [o[0] + y / 110540, o[1] + x / kx()]; }
function dist(a, b) { const [x1, y1] = toXY(a[0], a[1]), [x2, y2] = toXY(b[0], b[1]); return Math.hypot(x2 - x1, y2 - y1); }

/* ------------------------------------------------------------------ cores */
function rssiColor(r) {
  if (r == null) return '#a855f7';
  const g = P.settings.good, f = P.settings.fair;
  const stops = [[f - 15, [127, 29, 29]], [f - 7, [239, 68, 68]], [f, [249, 115, 22]], [(f + g) / 2, [234, 179, 8]], [g, [132, 204, 22]], [g + 12, [22, 163, 74]]];
  if (r <= stops[0][0]) return rgb(stops[0][1]);
  for (let i = 1; i < stops.length; i++) {
    if (r <= stops[i][0]) {
      const [a, ca] = stops[i - 1], [b, cb] = stops[i], k = (r - a) / (b - a);
      return rgb(ca.map((v, j) => v + (cb[j] - v) * k));
    }
  }
  return rgb(stops[stops.length - 1][1]);
}
function rgb(c) { return `rgb(${c.map(Math.round).join(',')})`; }
function pingColor(ms) {
  if (ms == null) return '#a855f7';
  if (ms < 20) return '#16a34a'; if (ms < 50) return '#84cc16'; if (ms < 100) return '#eab308'; if (ms < 200) return '#f97316'; return '#ef4444';
}
const AP_PALETTE = ['#38bdf8', '#f472b6', '#a3e635', '#fbbf24', '#c084fc', '#2dd4bf', '#fb7185', '#facc15', '#60a5fa', '#4ade80', '#f97316', '#e879f9'];
const apColorMap = {};
function apColor(b) {
  if (!apColorMap[b]) {
    const known = Object.keys(apColorMap).length;
    let h = 0; for (const ch of b) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    apColorMap[b] = known < AP_PALETTE.length ? AP_PALETTE[known] : `hsl(${h % 360},75%,60%)`;
  }
  return apColorMap[b];
}
function quality(r, connected) {
  if (!connected) return { k: 'disc', t: 'Sem conexão' };
  if (r >= P.settings.good) return { k: 'good', t: 'Bom' };
  if (r >= P.settings.fair) return { k: 'fair', t: 'Aceitável' };
  return { k: 'bad', t: 'Ruim' };
}
function apName(b) { return P.apNames[b] || (b ? 'AP …' + b.slice(-5) : '—'); }
function band(f) { return f ? (f < 3000 ? '2,4 GHz' : f < 5900 ? '5 GHz' : '6 GHz') : ''; }

/* ------------------------------------------------------------------ mapa */
const BASES = [
  { name: 'Satélite', url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', attr: 'Imagens © Esri' },
  { name: 'Ruas', url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attr: '© OpenStreetMap' },
  { name: 'Sem fundo', url: null },
];
const map = L.map('map', { zoomControl: false, preferCanvas: true, maxZoom: 22, attributionControl: true }).setView([-23.55, -46.63], 12);
const renderer = L.canvas({ padding: 0.3 });
let baseLayer = null;
function setBase(i, quiet) {
  view.base = i;
  if (baseLayer) map.removeLayer(baseLayer);
  baseLayer = null;
  const b = BASES[i];
  if (b.url) baseLayer = L.tileLayer(b.url, { maxZoom: 22, maxNativeZoom: 19, attribution: b.attr }).addTo(map);
  if (!quiet) toast('Fundo: ' + b.name);
}
const L_routes = L.layerGroup().addTo(map);
const L_uncov = L.layerGroup().addTo(map);
const L_cells = L.layerGroup().addTo(map);
const L_points = L.layerGroup().addTo(map);
const L_events = L.layerGroup().addTo(map);
const L_aps = L.layerGroup().addTo(map);
const L_zones = L.layerGroup().addTo(map);
const L_marks = L.layerGroup().addTo(map);
const L_live = L.layerGroup().addTo(map);
const L_cp = L.layerGroup().addTo(map);
map.on('click', (e) => { if (live.posMode === 'ar' && (live.ar.awaiting || live.ar.cps.length < 2)) arAddControl(e.latlng.lat, e.latlng.lng); });
let meMarker = null, meCircle = null, liveRouteLine = null;

map.on('dragstart', () => { live.follow = false; $('btnCenter').classList.remove('on'); });

function updateMe() {
  const l = live.loc; if (!l) return;
  const ll = [l.lat, l.lon];
  if (!meMarker) {
    meMarker = L.marker(ll, { icon: L.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }), zIndexOffset: 1000, interactive: false }).addTo(map);
    meCircle = L.circle(ll, { radius: l.acc, color: '#38bdf8', weight: 1, fillOpacity: 0.08, interactive: false, renderer }).addTo(map);
    if (!hasData()) map.setView(ll, 18);
  } else { meMarker.setLatLng(ll); meCircle.setLatLng(ll).setRadius(l.acc); }
  if (live.follow && live.mode !== 'idle') map.panTo(ll, { animate: true });
}
function hasData() { return P.routes.length || P.sessions.some(s => s.samples.length) || P.marks.length; }

function fitAll() {
  const pts = [];
  P.routes.forEach(r => r.pts.forEach(p => pts.push([p[0], p[1]])));
  P.marks.forEach(m => pts.push([m.lat, m.lon]));
  P.sessions.forEach(s => { if (!s.hidden) s.samples.forEach((x, i) => { if (i % 5 === 0) pts.push([x.la, x.lo]); }); });
  if (pts.length) map.fitBounds(L.latLngBounds(pts).pad(0.1), { maxZoom: 19 });
  else if (live.loc) map.setView([live.loc.lat, live.loc.lon], 18);
}

/* ------------------------------------------------------------------ eventos nativos */
window.Native = {
  onLocation(l) {
    const S = P.settings;
    if (l.sats != null) live.sats = l.sats;
    if (live.posMode === 'ar') return; // no modo câmera a posição vem do ARCore
    // posição por rede (antena/Wi-Fi) erra dezenas de metros: no modo "só GPS" ela é ignorada
    if (l.provider !== 'gps' && !l.stale) {
      if (S.gpsOnly) return;
      if (live.loc && live.loc.provider === 'gps' && l.t - live.loc.t < 6000) return;
    }
    if (l.stale) { if (live.loc) return; l = Object.assign({}, l, { acc: Math.max(l.acc, 999) }); }
    // filtro de saltos: deslocamento impossível entre duas leituras
    const prev = live.raw;
    if (prev && !l.stale) {
      const dt = (l.t - prev.t) / 1000, d = distLL(prev, l);
      if (dt > 0 && d / dt > 25 && d > l.acc + prev.acc) { live.rejected++; return; }
    }
    live.raw = l;
    const out = Object.assign({}, l);
    if (S.smooth && !l.stale) { const k = kalman(l); out.lat = k.lat; out.lon = k.lon; }
    setLoc(out);
  },
  onArPose(p) { arPose(p); },
  onArStatus(st) { arStatus(st.status || ''); },
  onWifi(w) {
    live.wifi = w;
    updateChips(); updateGauge(); checkWarnings();
    if (live.mode === 'signal') recordSample();
  },
  onPing(p) { live.ping = p; updateChips(); },
  onScan(s) {
    live.scan = s;
    renderScanList();
    if (live.mode === 'signal' && locFresh()) {
      const sc = { t: s.t, la: live.loc.lat, lo: live.loc.lon, a: Math.round(live.loc.acc), aps: s.aps.map(a => [a.bssid, a.ssid, a.rssi, a.freq]) };
      if (live.loc.provider === 'ar') Object.assign(sc, { t: live.loc.t, ar: live.ar.run, ax: live.loc.ax, az: live.loc.az });
      live.session.scans.push(sc);
    }
  },
  onStatus(s) { if (s.type === 'providerDisabled' && s.provider === 'gps') toast('⚠ GPS desligado'); },
  onPermissions(p) { if (!p.location) toast('Sem permissão de localização o app não funciona'); else restartSensors(); },
};

function restartSensors() {
  const s = P.settings;
  try { BR.start(+s.intervalMs || 1000, !!s.pingEnabled, s.pingTarget || '', +s.pingEveryMs || 2000); } catch (e) { console.error(e); }
}
function setLoc(out) {
  live.loc = out;
  updateChips(); updateMe(); checkWarnings();
  if (live.mode === 'route') addRoutePoint(out);
}

/* ------------------------------------------------------------------ modo interno (câmera / ARCore) */
function setPosMode(mode) {
  if (mode === live.posMode && !(mode === 'ar' && !live.ar.run)) return;
  if (live.mode !== 'idle') { toast('Pare a gravação antes de trocar o modo de posição'); return; }
  if (mode === 'ar') {
    if (!BR.arStart) return toast('Atualize o app para usar o modo câmera');
    live.ar.starting = true;
    arHint('Ligando a câmera…');
    BR.arStart();
  } else {
    if (BR.arStop) BR.arStop();
    live.posMode = 'gps'; live.ar.run = null; live.ar.fit = null; live.ar.awaiting = false; live.loc = null; live.kf = {};
    $('arHint').hidden = true; L_cp.clearLayers();
    syncPosSeg(); restartSensors(); toast('Modo GPS');
  }
}
function syncPosSeg() {
  document.querySelectorAll('.posSeg button').forEach(b => b.classList.toggle('on', b.dataset.pos === live.posMode));
}
function arStatus(st) {
  const A2 = live.ar;
  if (st === 'ok') {
    A2.starting = false; A2.pendingInstall = false;
    if (live.posMode !== 'ar') {
      live.posMode = 'ar'; live.loc = null;
      A2.run = uid(); A2.cps = []; A2.fit = null; A2.awaiting = true; L_cp.clearLayers();
      P.arRuns = P.arRuns || {}; P.arRuns[A2.run] = { start: Date.now(), cps: [] };
      syncPosSeg(); arHintUpdate(); BR.vibrate(40);
    }
  } else if (st === 'camera') arHint('Permita o uso da câmera para o modo interno.');
  else if (st === 'camera_ok') BR.arStart();
  else if (st === 'camera_denied') { A2.starting = false; $('arHint').hidden = true; toast('Sem câmera não dá para usar o modo interno'); }
  else if (st === 'installing') { A2.pendingInstall = true; arHint('Instale ou atualize o “Google Play Services para RA” na Play Store e volte para o app.'); }
  else if (st === 'unsupported') { A2.starting = false; $('arHint').hidden = true; toast('Este aparelho não é compatível com ARCore (modo câmera)'); syncPosSeg(); }
  else if (st === 'declined') { A2.starting = false; $('arHint').hidden = true; toast('Instalação do ARCore recusada'); }
  else if (st.startsWith('warn:')) console.warn(st);
  else if (st.startsWith('error:')) { A2.starting = false; toast('Erro na câmera: ' + st.slice(6)); if (live.posMode !== 'ar') $('arHint').hidden = true; }
}
function arHint(txt, cls) {
  const h = $('arHint'); h.hidden = false; $('arText').innerHTML = txt;
  h.className = cls || '';
  const fixable = live.posMode === 'ar';
  $('arFix').hidden = !fixable || live.ar.cps.length < 2;
}
function arHintUpdate() {
  const A2 = live.ar, p = A2.pose;
  if (live.posMode !== 'ar') return;
  const lost = !p || p.state !== 'TRACKING';
  const reasons = { INSUFFICIENT_LIGHT: 'pouca luz', EXCESSIVE_MOTION: 'movimento rápido demais', INSUFFICIENT_FEATURES: 'a câmera não vê detalhes (parede lisa/chão liso)', CAMERA_UNAVAILABLE: 'câmera ocupada por outro app', BAD_STATE: 'reiniciando' };
  if (lost) {
    const why = p && p.reason && reasons[p.reason] ? ' (' + reasons[p.reason] + ')' : '';
    return arHint(`⚠ Câmera procurando referências${why}. Aponte o celular para a frente, para prateleiras/paletes/colunas, e mexa devagar.`, 'warn');
  }
  if (A2.cps.length === 0) return arHint('<b>Calibração 1/2:</b> toque no mapa exatamente onde você está agora (ou num 📍 ponto de referência).', 'await');
  if (A2.cps.length === 1) {
    const d = Math.hypot(p.x - A2.cps[0].ax, p.z - A2.cps[0].az);
    return arHint(`<b>Calibração 2/2:</b> ande em linha reta pelo menos 10 m (já andou ${d.toFixed(0)} m) e toque de novo no mapa onde você está.`, 'await');
  }
  if (A2.awaiting) return arHint('Toque no mapa (ou num 📍 ponto) onde você está agora para corrigir.', 'await');
  const d = A2.cps.length ? Math.hypot(p.x - A2.cps[A2.cps.length - 1].ax, p.z - A2.cps[A2.cps.length - 1].az) : 0;
  arHint(`✔ Câmera rastreando. ${Math.round(d)} m desde a última correção.` + (d > 60 ? ' <b>Corrija a posição num ponto conhecido</b> para não acumular erro.' : ' Corrija sempre que passar por um ponto conhecido.'));
}
let arHintT = 0;
function arPose(p) {
  const A2 = live.ar;
  A2.pose = p;
  if (Date.now() - arHintT > 700) { arHintT = Date.now(); arHintUpdate(); }
  if (live.posMode !== 'ar' || p.state !== 'TRACKING' || !A2.fit) return;
  const [lat, lon] = arToMap(p.x, p.z, p.t);
  const last = A2.cps[A2.cps.length - 1];
  const d = Math.hypot(p.x - last.ax, p.z - last.az);
  setLoc({ t: p.t, lat, lon, acc: Math.min(20, 1.5 + 0.03 * d), speed: -1, provider: 'ar', ax: p.x, az: p.z });
}
function arAddControl(lat, lon) {
  const A2 = live.ar, p = A2.pose;
  if (!p || p.state !== 'TRACKING') return toast('Espere a câmera rastrear (mexa o celular devagar)');
  if (A2.cps.length === 1 && Math.hypot(p.x - A2.cps[0].ax, p.z - A2.cps[0].az) < 8) return toast('Ande pelo menos 10 m em linha reta antes do 2º toque');
  ensureOrigin(lat, lon);
  const cp = { t: p.t, ax: p.x, az: p.z, lat, lon };
  A2.cps.push(cp);
  if (P.arRuns && P.arRuns[A2.run]) P.arRuns[A2.run].cps = A2.cps;
  L.marker([lat, lon], { icon: L.divIcon({ className: '', html: '<div class="cp"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }), interactive: false }).addTo(L_cp);
  BR.vibrate(40);
  if (A2.cps.length >= 2) {
    A2.fit = arFit(A2.cps);
    A2.awaiting = false;
    arRecompute();
    toast(A2.cps.length === 2 ? 'Calibrado ✔ Agora pode gravar' : 'Posição corrigida ✔');
    arPose(p);
  }
  arHintUpdate(); save();
}
// encaixe rígido (rotação + deslocamento) do sistema da câmera para o mapa, por mínimos quadrados
function arFit(cps) {
  const A0 = cps.map(c => [c.ax, -c.az]), B0 = cps.map(c => toXY(c.lat, c.lon)), n = cps.length;
  const ca = [0, 0], cb = [0, 0];
  A0.forEach(a => { ca[0] += a[0] / n; ca[1] += a[1] / n; });
  B0.forEach(b => { cb[0] += b[0] / n; cb[1] += b[1] / n; });
  let sc = 0, ss = 0;
  for (let i = 0; i < n; i++) {
    const au = A0[i][0] - ca[0], av = A0[i][1] - ca[1], bu = B0[i][0] - cb[0], bv = B0[i][1] - cb[1];
    sc += au * bu + av * bv; ss += au * bv - av * bu;
  }
  const th = Math.atan2(ss, sc), c = Math.cos(th), s = Math.sin(th);
  const tx = cb[0] - (c * ca[0] - s * ca[1]), ty = cb[1] - (s * ca[0] + c * ca[1]);
  const T = (u, v) => [c * u - s * v + tx, s * u + c * v + ty];
  const res = cps.map((cp, i) => { const q = T(A0[i][0], A0[i][1]); return [B0[i][0] - q[0], B0[i][1] - q[1]]; });
  return { T, res, cps: cps.slice() };
}
// converte pose da câmera para lat/lon, distribuindo o erro (drift) entre os pontos de correção
function arToMap(ax, az, t, F) {
  F = F || live.ar.fit;
  const q = F.T(ax, -az), cps = F.cps, r = F.res;
  let off;
  if (t <= cps[0].t) off = r[0];
  else if (t >= cps[cps.length - 1].t) off = r[r.length - 1];
  else {
    let i = 0; while (i < cps.length - 2 && t >= cps[i + 1].t) i++;
    const k = (t - cps[i].t) / Math.max(1, cps[i + 1].t - cps[i].t);
    off = [r[i][0] + (r[i + 1][0] - r[i][0]) * k, r[i][1] + (r[i + 1][1] - r[i][1]) * k];
  }
  return fromXY(q[0] + off[0], q[1] + off[1]);
}
// após nova correção, reposiciona tudo que foi gravado nesta sessão da câmera
function arRecompute() {
  const run = live.ar.run, F = live.ar.fit;
  if (!run || !F) return;
  for (const ses of P.sessions) for (const s of ses.samples) if (s.ar === run) { const [la, lo] = arToMap(s.ax, s.az, s.t, F); s.la = +la.toFixed(7); s.lo = +lo.toFixed(7); }
  for (const ev of P.sessions.flatMap(x => x.events || [])) if (ev.ar === run) { const [la, lo] = arToMap(ev.ax, ev.az, ev.t, F); ev.la = la; ev.lo = lo; }
  for (const ses of P.sessions) for (const sc of ses.scans || []) if (sc.ar === run) { const [la, lo] = arToMap(sc.ax, sc.az, sc.t, F); sc.la = la; sc.lo = lo; }
  for (const r of P.routes.concat(live.route ? [live.route] : [])) for (const pt of r.pts) if (pt[6] === run) { const [la, lo] = arToMap(pt[4], pt[5], pt[3], F); pt[0] = +la.toFixed(7); pt[1] = +lo.toFixed(7); }
  redrawLive(); refresh();
}
function redrawLive() {
  L_live.clearLayers();
  if (live.mode === 'route' && live.route) liveRouteLine = L.polyline(live.route.pts.map(p => [p[0], p[1]]), { color: '#38bdf8', weight: 4, renderer }).addTo(L_live);
  if (live.mode === 'signal' && live.session) live.session.samples.forEach(s => { if (s.a <= P.settings.maxAcc) addPointMarker(s, L_live); });
}

function distLL(a, b) {
  const kx2 = 111320 * Math.cos(a.lat * Math.PI / 180);
  return Math.hypot((b.lon - a.lon) * kx2, (b.lat - a.lat) * 110540);
}
// filtro de Kalman simples: suaviza o "chacoalho" do GPS sem atrasar muito
function kalman(l) {
  const K = live.kf, q = Math.max(3, l.speed > 0 ? l.speed : 0);
  if (!K.v || l.t - K.t > 15000) { Object.assign(K, { lat: l.lat, lon: l.lon, v: l.acc * l.acc, t: l.t }); return K; }
  const dt = (l.t - K.t) / 1000;
  if (dt > 0) { K.v += dt * q * q; K.t = l.t; }
  const g = K.v / (K.v + l.acc * l.acc);
  K.lat += g * (l.lat - K.lat); K.lon += g * (l.lon - K.lon); K.v = (1 - g) * K.v;
  return K;
}
function gpsOk() { return locFresh() && live.loc.acc <= P.settings.maxAcc; }
function locFresh() { return live.loc && Date.now() - live.loc.t < 4000; }

/* ------------------------------------------------------------------ etapa 1: rotas */
function arReady() {
  if (live.posMode !== 'ar') return true;
  if (!live.ar.fit) { toast('Calibre a câmera primeiro (2 toques no mapa)'); return false; }
  return true;
}
function startRoute() {
  if (live.mode !== 'idle' || !arReady()) return;
  live.route = { id: uid(), name: 'Rota ' + (P.routes.length + 1), start: Date.now(), pts: [] };
  live.mode = 'route'; live.skipped = 0;
  liveRouteLine = L.polyline([], { color: '#38bdf8', weight: 4, renderer }).addTo(L_live);
  live.follow = true; $('btnCenter').classList.add('on');
  BR.keepScreenOn(true);
  setRecUI();
  if (live.loc) addRoutePoint(live.loc);
}
function addRoutePoint(l) {
  if (l.acc > P.settings.maxAcc) { live.skipped++; setRecUI(); return; }
  const pts = live.route.pts;
  const last = pts[pts.length - 1];
  ensureOrigin(l.lat, l.lon);
  if (last && dist(last, [l.lat, l.lon]) < 1.5) return;
  const pt = [+l.lat.toFixed(7), +l.lon.toFixed(7), Math.round(l.acc), l.t];
  if (l.provider === 'ar') pt.push(+l.ax.toFixed(3), +l.az.toFixed(3), live.ar.run);
  pts.push(pt);
  liveRouteLine.addLatLng([l.lat, l.lon]);
  setRecUI();
}
function stopRoute() {
  const r = live.route;
  live.mode = 'idle'; live.route = null; L_live.clearLayers(); liveRouteLine = null;
  BR.keepScreenOn(false);
  if (r && r.pts.length >= 2) { P.routes.push(r); save(true); toast(`Rota salva (${routeLen(r)} m)`); }
  else toast('Rota descartada (poucos pontos com GPS bom)');
  setRecUI(); refresh();
}
function routeLen(r) { let d = 0; for (let i = 1; i < r.pts.length; i++) d += dist(r.pts[i - 1], r.pts[i]); return Math.round(d); }

async function addMark() {
  if (!live.loc) return toast('Aguardando GPS…');
  const name = await ask('Marcar ponto aqui', 'Nome do local (ex.: Portaria, Doca 12, Balança)', '');
  if (!name) return;
  ensureOrigin(live.loc.lat, live.loc.lon);
  P.marks.push({ id: uid(), name, lat: live.loc.lat, lon: live.loc.lon });
  save(); refresh(); BR.vibrate(40);
}

/* ------------------------------------------------------------------ etapa 2: sinal */
function startSignal() {
  if (live.mode !== 'idle' || !arReady()) return;
  if (!P.routes.length) toast('Dica: grave as rotas (etapa 1) para acompanhar a cobertura');
  let dev = 'Android'; try { dev = JSON.parse(BR.status()).device; } catch (e) {}
  live.session = { id: uid(), name: 'Medição ' + (P.sessions.length + 1), start: Date.now(), end: null, device: dev, samples: [], scans: [], events: [] };
  P.sessions.push(live.session);
  live.mode = 'signal'; live.last = null; live.skipped = 0;
  live.follow = true; $('btnCenter').classList.add('on');
  BR.keepScreenOn(true);
  const sc = +P.settings.scanEveryS;
  if (sc > 0) { BR.requestScan(); live.scanTimer = setInterval(() => BR.requestScan(), sc * 1000); }
  setRecUI(); refresh();
}
function recordSample() {
  const w = live.wifi, l = live.loc, ses = live.session;
  if (!w) return;
  if (!gpsOk()) { live.skipped++; setRecUI(); return; }
  ensureOrigin(l.lat, l.lon);
  const now = Date.now();
  const pingWindow = (+P.settings.pingEveryMs || 2000) * 2 + 1500;
  const p = live.ping && now - live.ping.t < pingWindow ? (live.ping.ok ? live.ping.ms : -1) : null;
  const s = {
    t: now, la: +l.lat.toFixed(7), lo: +l.lon.toFixed(7), a: Math.round(l.acc),
    c: w.connected ? 1 : 0, r: w.connected ? w.rssi : null, b: w.connected ? w.bssid : '', s: w.connected ? w.ssid : '',
    f: w.connected ? w.freq : 0, l: w.connected ? w.link : 0, p,
  };
  if (l.provider === 'ar') { s.ar = live.ar.run; s.ax = +l.ax.toFixed(3); s.az = +l.az.toFixed(3); }
  const evAr = l.provider === 'ar' ? { ar: live.ar.run, ax: s.ax, az: s.az } : {};
  // eventos: troca de AP (roaming) e queda de conexão
  const prev = live.last;
  if (prev) {
    if (prev.c && s.c && prev.b !== s.b) {
      ses.events.push(Object.assign({ k: 'roam', t: now, la: s.la, lo: s.lo, from: prev.b, to: s.b, r1: prev.r, r2: s.r }, evAr));
    } else if (prev.c && !s.c) {
      ses.events.push(Object.assign({ k: 'drop', t: now, la: s.la, lo: s.lo, from: prev.b, r1: prev.r }, evAr));
      BR.vibrate(250);
    }
  }
  live.last = s;
  ses.samples.push(s);
  ses.end = now;
  if (s.a <= P.settings.maxAcc) addPointMarker(s, L_live);
  setRecUI();
  if (ses.samples.length % 5 === 0) throttledRefresh();
  if (ses.samples.length % 30 === 0) save();
}
function stopSignal() {
  const ses = live.session;
  clearInterval(live.scanTimer); live.scanTimer = null;
  live.mode = 'idle'; live.session = null; L_live.clearLayers();
  BR.keepScreenOn(false);
  if (ses) {
    ses.end = Date.now();
    if (ses.samples.length < 3) { P.sessions = P.sessions.filter(x => x !== ses); toast('Medição descartada (poucas leituras)'); }
    else toast(`Medição salva: ${ses.samples.length} leituras`);
  }
  save(true); setRecUI(); refresh();
}

function addPointMarker(s, layer) {
  const color = s.c ? rssiColor(s.r) : '#a855f7';
  L.circleMarker([s.la, s.lo], { radius: 5, color: '#0f172a', weight: 1, fillColor: color, fillOpacity: 0.95, renderer })
    .bindPopup(() => pointPopup(s)).addTo(layer);
}
function pointPopup(s) {
  return `<b>${s.c ? s.r + ' dBm' : 'Sem conexão'}</b> · ${quality(s.r, s.c).t}<br>${s.c ? esc(apName(s.b)) + ' · ' + band(s.f) + ' · ' + s.l + ' Mbps<br>' : ''}` +
    `${s.p == null ? '' : s.p < 0 ? 'ping: falhou<br>' : 'ping: ' + s.p + ' ms<br>'}GPS ±${s.a} m · ${fmtTime(s.t)}`;
}

/* ------------------------------------------------------------------ análise */
let A = null;
function analyze() {
  const S = P.settings, cs = view.cell;
  const cells = new Map(), aps = new Map();
  const tot = { n: 0, good: 0, fair: 0, bad: 0, disc: 0, pings: [], pingFail: 0, dur: 0, roams: [], drops: [] };
  const ownSsids = new Set();
  if (!P.origin) return { cells, aps: [], tot, zones: [], routeCells: new Map(), coverage: null, uncovered: [] };

  for (const ses of P.sessions) {
    if (ses.hidden) continue;
    tot.dur += (ses.end || ses.start) - ses.start;
    for (const e of ses.events || []) (e.k === 'roam' ? tot.roams : tot.drops).push(e);
    for (const s of ses.samples) {
      if (s.a > S.maxAcc) continue;
      tot.n++;
      const [x, y] = toXY(s.la, s.lo);
      const i = Math.floor(x / cs), j = Math.floor(y / cs), key = i + ',' + j;
      let c = cells.get(key);
      if (!c) { c = { i, j, n: 0, nc: 0, sum: 0, min: null, disc: 0, ap: new Map(), ps: 0, pn: 0, pf: 0 }; cells.set(key, c); }
      c.n++;
      if (s.c) {
        ownSsids.add(s.s);
        c.nc++; c.sum += s.r; c.min = c.min == null ? s.r : Math.min(c.min, s.r);
        c.ap.set(s.b, (c.ap.get(s.b) || 0) + 1);
        if (s.r >= S.good) tot.good++; else if (s.r >= S.fair) tot.fair++; else tot.bad++;
        let a = aps.get(s.b);
        if (!a) { a = { b: s.b, ssid: s.s, f: s.f, n: 0, sum: 0, min: 0, max: -200, pts: [], conn: true }; aps.set(s.b, a); }
        a.n++; a.sum += s.r; a.min = a.n === 1 ? s.r : Math.min(a.min, s.r); a.max = Math.max(a.max, s.r); a.pts.push([s.r, x, y]);
      } else { c.disc++; tot.disc++; }
      if (s.p != null) { if (s.p >= 0) { c.ps += s.p; c.pn++; tot.pings.push(s.p); } else { c.pf++; tot.pingFail++; } }
    }
    for (const sc of ses.scans || []) {
      if (sc.a > S.maxAcc) continue;
      const [x, y] = toXY(sc.la, sc.lo);
      for (const [b, ssid, r, f] of sc.aps) {
        let a = aps.get(b);
        if (!a) { a = { b, ssid, f, n: 0, sum: 0, min: 0, max: -200, pts: [], conn: false }; aps.set(b, a); }
        a.pts.push([r, x, y]); a.max = Math.max(a.max, r); a.seen = (a.seen || 0) + 1;
      }
    }
  }

  // valor por célula
  for (const c of cells.values()) {
    c.avg = c.nc ? c.sum / c.nc : null;
    c.discR = c.disc / c.n;
    c.ping = c.pn ? c.ps / c.pn : null;
    c.pingFailR = c.pn + c.pf ? c.pf / (c.pn + c.pf) : 0;
    let best = null, bn = 0; for (const [b, n] of c.ap) if (n > bn) { bn = n; best = b; }
    c.mainAp = best;
    c.bad = c.n >= 2 && ((c.avg != null && c.avg < S.fair) || c.discR >= 0.2);
  }

  // zonas críticas = grupos de células ruins vizinhas
  const zones = [], seen = new Set();
  for (const [key, c] of cells) {
    if (!c.bad || seen.has(key)) continue;
    const stack = [c], group = []; seen.add(key);
    while (stack.length) {
      const k = stack.pop(); group.push(k);
      // vizinhança de 2 células: junta trechos ruins separados por um "respiro" curto
      for (let di = -2; di <= 2; di++) for (let dj = -2; dj <= 2; dj++) {
        const kk = (k.i + di) + ',' + (k.j + dj), nb = cells.get(kk);
        if (nb && nb.bad && !seen.has(kk)) { seen.add(kk); stack.push(nb); }
      }
    }
    let sx = 0, sy = 0, sr = 0, nr = 0, n = 0, disc = 0, worst = null;
    for (const g of group) {
      sx += (g.i + 0.5) * cs; sy += (g.j + 0.5) * cs;
      if (g.nc) { sr += g.sum; nr += g.nc; worst = worst == null ? g.min : Math.min(worst, g.min); }
      n += g.n; disc += g.disc;
    }
    const cx = sx / group.length, cy = sy / group.length;
    const ll = fromXY(cx, cy);
    const z = { cells: group, ll, avg: nr ? sr / nr : null, worst, discR: disc / n, area: group.length * cs * cs, n };
    z.score = group.length * (1 + z.discR * 3) + (z.avg == null ? 10 : Math.max(0, S.fair - z.avg) / 3);
    let nm = null, nd = Infinity;
    for (const m of P.marks) { const d = dist([m.lat, m.lon], ll); if (d < nd) { nd = d; nm = m; } }
    z.near = nm ? { name: nm.name, d: Math.round(nd) } : null;
    if (group.length >= 2 || z.discR >= 0.5) zones.push(z); // ignora célula isolada (ruído do GPS)
  }
  zones.sort((a, b) => b.score - a.score);

  // cobertura das rotas (com tolerância de 1 célula para o "chacoalho" do GPS)
  const routeCells = new Map();
  for (const r of P.routes) {
    for (let k = 1; k < r.pts.length; k++) {
      const [x1, y1] = toXY(r.pts[k - 1][0], r.pts[k - 1][1]), [x2, y2] = toXY(r.pts[k][0], r.pts[k][1]);
      const L2 = Math.hypot(x2 - x1, y2 - y1), steps = Math.max(1, Math.ceil(L2 / (cs / 3)));
      for (let q = 0; q <= steps; q++) {
        const x = x1 + (x2 - x1) * q / steps, y = y1 + (y2 - y1) * q / steps;
        const i = Math.floor(x / cs), j = Math.floor(y / cs);
        routeCells.set(i + ',' + j, [i, j]);
      }
    }
  }
  let covered = 0; const uncovered = [];
  for (const [key, [i, j]] of routeCells) {
    let ok = false;
    for (let di = -1; di <= 1 && !ok; di++) for (let dj = -1; dj <= 1 && !ok; dj++) if (cells.has((i + di) + ',' + (j + dj))) ok = true;
    if (ok) covered++; else uncovered.push([i, j]);
  }
  const coverage = routeCells.size ? covered / routeCells.size : null;

  // APs: posição aproximada = média ponderada dos pontos mais fortes
  const apList = [];
  for (const a of aps.values()) {
    if (!a.conn && !ownSsids.has(a.ssid)) continue; // ignora redes de vizinhos
    const top = a.pts.filter(p => p[0] >= a.max - 5).sort((p, q) => q[0] - p[0]).slice(0, 20);
    let wx = 0, wy = 0, ws = 0;
    for (const [r, x, y] of top) { const w = Math.pow(10, r / 20); wx += x * w; wy += y * w; ws += w; }
    a.est = ws ? fromXY(wx / ws, wy / ws) : null;
    a.avg = a.n ? a.sum / a.n : null;
    a.cellsMain = 0;
    apList.push(a);
  }
  for (const c of cells.values()) { const a = aps.get(c.mainAp); if (a) a.cellsMain++; }
  apList.sort((a, b) => (b.n - a.n) || (b.max - a.max));

  return { cells, aps: apList, tot, zones, routeCells, coverage, uncovered };
}

function cellBounds(i, j) {
  const cs = view.cell;
  return [fromXY(i * cs, j * cs), fromXY((i + 1) * cs, (j + 1) * cs)];
}
function cellStyle(c) {
  let color;
  if (view.metric === 'avg') color = c.discR >= 0.5 ? '#a855f7' : rssiColor(c.avg);
  else if (view.metric === 'min') color = c.discR >= 0.5 ? '#a855f7' : rssiColor(c.min);
  else if (view.metric === 'ap') color = c.mainAp ? apColor(c.mainAp) : '#a855f7';
  else color = c.pingFailR >= 0.5 ? '#a855f7' : pingColor(c.ping);
  return { color, fillColor: color, weight: 0.5, opacity: 0.6, fillOpacity: 0.62, renderer };
}
function cellPopup(c) {
  const main = c.mainAp ? `${esc(apName(c.mainAp))}${c.ap.size > 1 ? ` (+${c.ap.size - 1} AP)` : ''}` : '—';
  return `<b>${c.avg == null ? 'Sem conexão' : Math.round(c.avg) + ' dBm (média)'}</b><br>` +
    (c.min != null ? `pior: ${c.min} dBm<br>` : '') +
    `${c.n} leituras · ${Math.round(c.discR * 100)}% sem conexão<br>AP principal: ${main}<br>` +
    (c.ping != null ? `ping médio: ${Math.round(c.ping)} ms` : '') + (c.pingFailR ? ` · ${Math.round(c.pingFailR * 100)}% falhas` : '');
}

/* ------------------------------------------------------------------ desenho */
let refreshTimer = null;
function throttledRefresh() { if (!refreshTimer) refreshTimer = setTimeout(() => { refreshTimer = null; refresh(); }, 1200); }

function refresh() {
  A = analyze();
  drawMap();
  renderLists();
}

function drawMap() {
  [L_routes, L_uncov, L_cells, L_points, L_events, L_aps, L_zones, L_marks].forEach(l => l.clearLayers());
  const tab = view.tab;
  const routeColor = tab === 'area' ? '#38bdf8' : 'rgba(248,250,252,.35)';
  for (const r of P.routes) {
    L.polyline(r.pts.map(p => [p[0], p[1]]), { color: routeColor, weight: tab === 'area' ? 4 : 2, renderer })
      .bindPopup(`<b>${esc(r.name)}</b><br>${routeLen(r)} m · ${fmtTime(r.start)}`).addTo(L_routes);
  }
  for (const m of P.marks) {
    L.marker([m.lat, m.lon], { icon: L.divIcon({ className: '', html: `<span class="mk">📍 ${esc(m.name)}</span>`, iconSize: null }) })
      .on('click', () => { if (live.posMode === 'ar' && (live.ar.awaiting || live.ar.cps.length < 2)) arAddControl(m.lat, m.lon); else toast(m.name); })
      .addTo(L_marks);
  }
  if (!P.origin) { drawLegend(); return; }

  if (tab === 'sinal') {
    for (const [i, j] of A.uncovered) {
      L.rectangle(cellBounds(i, j), { color: '#94a3b8', weight: 1, dashArray: '3 3', fillOpacity: 0.08, renderer, interactive: false }).addTo(L_uncov);
    }
    drawPoints(true);
  }
  if (tab === 'analise' || tab === 'dados') {
    for (const c of A.cells.values()) L.rectangle(cellBounds(c.i, c.j), cellStyle(c)).bindPopup(() => cellPopup(c)).addTo(L_cells);
    if (view.points) drawPoints(false);
    if (view.roams) drawEvents();
    if (view.aps) drawAps();
    if (view.zones) drawZones();
  }
  drawLegend();
}

function drawPoints(onlyVisible) {
  let total = 0; P.sessions.forEach(s => { if (!s.hidden && s !== live.session) total += s.samples.length; });
  const step = Math.max(1, Math.ceil(total / 15000));
  let k = 0;
  for (const ses of P.sessions) {
    if (ses.hidden || ses === live.session) continue;
    for (const s of ses.samples) { if (k++ % step) continue; if (s.a <= P.settings.maxAcc) addPointMarker(s, L_points); }
  }
}
function drawEvents() {
  for (const e of A.tot.roams) {
    L.marker([e.la, e.lo], { icon: L.divIcon({ className: '', html: '<div class="ev roam"></div>', iconSize: [12, 12], iconAnchor: [6, 6] }) })
      .bindPopup(`<b>Troca de AP</b><br>${esc(apName(e.from))} (${e.r1} dBm) → ${esc(apName(e.to))} (${e.r2} dBm)<br>${fmtTime(e.t)}`).addTo(L_events);
  }
  for (const e of A.tot.drops) {
    L.marker([e.la, e.lo], { icon: L.divIcon({ className: '', html: '<div class="ev drop"></div>', iconSize: [12, 12], iconAnchor: [6, 6] }) })
      .bindPopup(`<b>Queda de conexão</b><br>último AP: ${esc(apName(e.from))} (${e.r1} dBm)<br>${fmtTime(e.t)}`).addTo(L_events);
  }
}
function drawAps() {
  A.aps.forEach((a, idx) => {
    if (!a.est) return;
    const col = apColor(a.b);
    L.marker(a.est, { icon: L.divIcon({ className: '', html: `<div class="apm" style="background:${col}">${idx + 1}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }), zIndexOffset: 500 })
      .bindPopup(`<b>${esc(apName(a.b))}</b> (posição aproximada)<br>${esc(a.ssid)} · ${band(a.f)}<br>BSSID ${esc(a.b)}<br>melhor leitura: ${a.max} dBm`).addTo(L_aps);
  });
}
function drawZones() {
  A.zones.slice(0, 10).forEach((z, idx) => {
    L.marker(z.ll, { icon: L.divIcon({ className: '', html: `<div class="zn">${idx + 1}</div>`, iconSize: [24, 24], iconAnchor: [12, 12] }), zIndexOffset: 800 })
      .bindPopup(zoneText(z, idx)).addTo(L_zones);
  });
}
function zoneText(z, idx) {
  return `<b>Zona crítica ${idx + 1}</b><br>~${Math.round(z.area)} m² · ${z.cells.length} células<br>` +
    `${z.avg == null ? 'sem conexão' : 'média ' + Math.round(z.avg) + ' dBm, pior ' + z.worst + ' dBm'}<br>` +
    `${Math.round(z.discR * 100)}% do tempo sem conexão` + (z.near ? `<br>perto de ${esc(z.near.name)} (${z.near.d} m)` : '');
}

function drawLegend() {
  const el = $('legend');
  const S = P.settings;
  if (view.tab === 'area') { el.innerHTML = ''; return; }
  let h = '';
  if (view.tab === 'analise' && view.metric === 'ap') {
    h = A.aps.filter(a => a.conn).slice(0, 8).map(a => `<div class="lg"><i style="background:${apColor(a.b)}"></i>${esc(apName(a.b))}</div>`).join('');
  } else if (view.tab === 'analise' && view.metric === 'ping') {
    h = [['< 20 ms', 10], ['20–50 ms', 30], ['50–100 ms', 70], ['100–200 ms', 150], ['> 200 ms', 300]].map(([t, v]) => `<div class="lg"><i style="background:${pingColor(v)}"></i>${t}</div>`).join('') +
      `<div class="lg"><i style="background:#a855f7"></i>sem resposta</div>`;
  } else {
    h = [[`≥ ${S.good} dBm bom`, S.good + 6], [`${S.fair} a ${S.good} aceitável`, (S.good + S.fair) / 2], [`< ${S.fair} ruim`, S.fair - 6], [`< ${S.fair - 10} crítico`, S.fair - 14]]
      .map(([t, v]) => `<div class="lg"><i style="background:${rssiColor(v)}"></i>${t}</div>`).join('') + `<div class="lg"><i style="background:#a855f7"></i>sem conexão</div>`;
  }
  el.innerHTML = h;
}

/* ------------------------------------------------------------------ listas / UI */
function stat(v, label) { return `<div class="stat"><b>${v}</b><span>${label}</span></div>`; }

function renderLists() {
  $('projName').textContent = P.name;
  // Área
  const totLen = P.routes.reduce((a, r) => a + routeLen(r), 0);
  $('areaStats').innerHTML = P.routes.length ? stat(P.routes.length, 'rotas') + stat(totLen + ' m', 'percorridos') + stat(P.marks.length, 'pontos') : '';
  $('routeList').innerHTML = P.routes.length ? P.routes.map(r =>
    `<li><span class="sw" style="background:#38bdf8"></span><div class="grow"><div class="t">${esc(r.name)}</div><div class="s">${routeLen(r)} m · ${r.pts.length} pontos · ${fmtTime(r.start)}</div></div>` +
    `<button data-act="ren-route" data-id="${r.id}">✎</button><button data-act="del-route" data-id="${r.id}">🗑</button></li>`).join('')
    : '<li class="empty">Nenhuma rota ainda. Toque em “Gravar rota” e percorra o pátio.</li>';
  $('markList').innerHTML = P.marks.length ? P.marks.map(m =>
    `<li><span>📍</span><div class="grow"><div class="t">${esc(m.name)}</div></div><button data-act="go-mark" data-id="${m.id}">ver</button><button data-act="del-mark" data-id="${m.id}">🗑</button></li>`).join('')
    : '<li class="empty">Marque portaria, docas, balança… ajuda a localizar os problemas depois.</li>';

  // Sinal
  const cov = A.coverage;
  $('covBar').style.width = cov == null ? '0' : Math.round(cov * 100) + '%';
  $('covBar').style.background = cov == null ? '' : cov > 0.9 ? 'var(--good)' : cov > 0.5 ? 'var(--fair)' : 'var(--acc)';
  $('covPct').textContent = cov == null ? 'sem rotas' : Math.round(cov * 100) + '%';
  $('sessionList').innerHTML = P.sessions.length ? P.sessions.slice().reverse().map(s => {
    const bad = s.samples.filter(x => x.c && x.r < P.settings.fair).length, disc = s.samples.filter(x => !x.c).length;
    return `<li class="${s.hidden ? 'off' : ''}"><div class="grow"><div class="t">${esc(s.name)}${s === live.session ? ' · gravando' : ''}</div>` +
      `<div class="s">${s.samples.length} leituras · ${fmtDur((s.end || s.start) - s.start)} · ${fmtTime(s.start)} · ${esc(s.device || '')}<br>` +
      `${pct(bad, s.samples.length)} ruim · ${pct(disc, s.samples.length)} sem conexão · ${(s.events || []).filter(e => e.k === 'roam').length} trocas de AP</div></div>` +
      `<button data-act="tog-ses" data-id="${s.id}" title="mostrar/ocultar">${s.hidden ? '🙈' : '👁'}</button>` +
      `<button data-act="ren-ses" data-id="${s.id}">✎</button><button data-act="del-ses" data-id="${s.id}">🗑</button></li>`;
  }).join('') : '<li class="empty">Nenhuma medição ainda.</li>';

  // Análise
  const t = A.tot;
  if (t.n) {
    const med = t.pings.length ? t.pings.slice().sort((a, b) => a - b)[Math.floor(t.pings.length / 2)] : null;
    const pingLoss = t.pings.length + t.pingFail ? t.pingFail / (t.pings.length + t.pingFail) : null;
    $('summary').innerHTML =
      stat(pct(t.good, t.n), 'tempo com sinal bom') + stat(pct(t.fair, t.n), 'aceitável') + stat(pct(t.bad, t.n), 'ruim') +
      stat(pct(t.disc, t.n), 'sem conexão') + stat(t.roams.length, 'trocas de AP') + stat(t.drops.length, 'quedas') +
      stat(med == null ? '—' : Math.round(med) + ' ms', 'ping mediano') + stat(pingLoss == null ? '—' : Math.round(pingLoss * 100) + '%', 'perda de ping') +
      stat(A.coverage == null ? '—' : Math.round(A.coverage * 100) + '%', 'das rotas medidas') + stat(t.n, 'leituras válidas');
  } else $('summary').innerHTML = '<div class="empty">Faça uma medição na etapa 2 para ver a análise.</div>';

  $('zoneList').innerHTML = A.zones.length ? A.zones.slice(0, 10).map((z, i) =>
    `<li data-act="go-zone" data-i="${i}"><span class="num">${i + 1}</span><div class="grow"><div class="t">${z.near ? 'Perto de ' + esc(z.near.name) : 'Zona ' + (i + 1)} · ~${Math.round(z.area)} m²</div>` +
    `<div class="s">${z.avg == null ? 'sem conexão' : 'média ' + Math.round(z.avg) + ' dBm · pior ' + z.worst + ' dBm'} · ${Math.round(z.discR * 100)}% sem conexão</div></div></li>`).join('')
    : `<li class="empty">${t.n ? 'Nenhuma zona abaixo de ' + P.settings.fair + ' dBm. 👍' : '—'}</li>`;

  $('apList').innerHTML = A.aps.length ? A.aps.map((a, i) =>
    `<li><span class="sw" style="background:${apColor(a.b)}"></span><div class="grow"><div class="t" data-act="ren-ap" data-id="${esc(a.b)}">${i + 1}. ${esc(apName(a.b))} ✎</div>` +
    `<div class="s">${esc(a.ssid)} · ${band(a.f)} · ${esc(a.b)}<br>` +
    (a.conn ? `${a.n} leituras conectado · média ${Math.round(a.avg)} dBm · melhor ${a.max} · principal em ${a.cellsMain} células` : `só visto na varredura (nunca conectou) · melhor ${a.max} dBm`) +
    `</div></div>${a.est ? `<button data-act="go-ap" data-i="${i}">ver</button>` : ''}</li>`).join('')
    : '<li class="empty">—</li>';
  drawLegend();
}
function pct(a, b) { return b ? Math.round(a / b * 100) + '%' : '—'; }

function updateChips() {
  const l = live.loc, w = live.wifi, p = live.ping;
  const g = $('chipGps');
  const sats = w && w.sats != null ? w.sats : live.sats;
  const satTxt = sats != null ? ` · ${sats} sat` : '';
  if (live.posMode === 'ar') { const ok = l && locFresh(); g.textContent = ok ? `📷 ±${Math.round(l.acc)} m` : '📷 calibrando'; g.className = 'chip ' + (ok ? 'good' : 'fair'); }
  else if (l && locFresh()) { g.textContent = `GPS ±${Math.round(l.acc)} m${satTxt}`; g.className = 'chip ' + (l.acc <= P.settings.maxAcc ? (l.acc <= 10 ? 'good' : 'fair') : 'bad'); }
  else if (w) { g.textContent = `sem GPS${satTxt}`; g.className = 'chip bad'; }
  const c = $('chipWifi');
  if (w) {
    const q = quality(w.rssi, w.connected);
    c.textContent = w.connected ? `${w.rssi} dBm` : (w.wifiOn === false ? 'Wi-Fi desligado' : 'sem Wi-Fi');
    c.className = 'chip ' + q.k;
  }
  const pc = $('chipPing');
  if (p) { pc.textContent = p.ok ? `ping ${Math.round(p.ms)} ms` : 'ping falhou'; pc.className = 'chip ' + (p.ok ? (p.ms < 50 ? 'good' : p.ms < 150 ? 'fair' : 'bad') : 'disc'); }
  else if (!P.settings.pingEnabled) { pc.textContent = 'ping off'; pc.className = 'chip'; }
}
function updateGauge() {
  const w = live.wifi; if (!w) return;
  const q = quality(w.rssi, w.connected);
  $('gDbm').textContent = w.connected ? w.rssi + ' dBm' : '—';
  $('gDbm').style.color = w.connected ? rssiColor(w.rssi) : '#a855f7';
  $('gQual').textContent = q.t;
  const pctv = w.connected ? Math.max(0, Math.min(100, (w.rssi + 95) / 60 * 100)) : 0;
  $('gBar').style.width = pctv + '%';
  $('gBar').style.background = w.connected ? rssiColor(w.rssi) : '#a855f7';
  $('gAp').textContent = w.connected
    ? `${apName(w.bssid)} · ${w.ssid || 'SSID oculto'} · ${band(w.freq)} · ${w.link} Mbps`
    : (w.wifiOn === false ? 'Wi-Fi desligado no aparelho' : 'não conectado a nenhum AP');
}
function setRecUI() {
  const bar = $('recBar'), r = $('btnRoute'), s = $('btnSignal');
  r.textContent = live.mode === 'route' ? '■ Parar rota' : '● Gravar rota';
  r.classList.toggle('rec', live.mode === 'route');
  s.textContent = live.mode === 'signal' ? '■ Parar medição' : '● Medir sinal';
  s.classList.toggle('rec', live.mode === 'signal');
  r.disabled = live.mode === 'signal'; s.disabled = live.mode === 'route';
  if (live.mode === 'idle') { bar.hidden = true; return; }
  bar.hidden = false;
  const wait = !gpsOk() ? (live.posMode === 'ar' ? ' · ⚠ câmera sem rastreio' : ' · ⚠ esperando GPS') : '';
  if (live.mode === 'route') $('recText').textContent = `Gravando rota · ${routeLen(live.route)} m${wait}`;
  else $('recText').textContent = `Medindo · ${live.session.samples.length} leituras` + (A && A.coverage != null ? ` · ${Math.round(A.coverage * 100)}%` : '') + wait;
}
function renderScanList() {
  const s = live.scan, el = $('scanList');
  if (!s || view.tab !== 'sinal') return;
  const own = live.wifi && live.wifi.ssid;
  const aps = s.aps.slice().sort((a, b) => b.rssi - a.rssi).filter(a => !own || a.ssid === own).slice(0, 8);
  el.innerHTML = `<li class="empty">APs da rede ${esc(own || '')} visíveis aqui (${new Date(s.t).toLocaleTimeString('pt-BR')}):</li>` +
    (aps.length ? aps.map(a => `<li><span class="sw" style="background:${rssiColor(a.rssi)}"></span><div class="grow"><div class="t">${esc(apName(a.bssid))}${live.wifi && a.bssid === live.wifi.bssid ? ' · conectado' : ''}</div><div class="s">${a.rssi} dBm · ${band(a.freq)} · ${esc(a.bssid)}</div></div></li>`).join('')
      : '<li class="empty">Nenhum AP encontrado (verifique se a localização está ligada).</li>');
}
function checkWarnings() {
  const w = live.wifi, el = $('warnBanner');
  let msg = '';
  let st = null; try { st = live.status; } catch (e) {}
  const S = P.settings;
  if (st && st.coarseOnly) msg = 'O app está com localização APROXIMADA (erra centenas de metros). Ative “Usar local exato/preciso” nas permissões. <button id="wApp">Abrir permissões</button>';
  else if (w && w.locOn === false) msg = 'A localização do aparelho está desligada: sem GPS e sem BSSID do AP. <button id="wLoc">Ligar</button>';
  else if (w && w.wifiOn === false) msg = 'O Wi-Fi está desligado. <button id="wWifi">Abrir Wi-Fi</button>';
  else if (w && w.connected && w.bssid === '02:00:00:00:00:00') msg = 'Sem permissão de localização: o app não consegue identificar o AP. <button id="wPerm">Permitir</button>';
  else if (w && !gpsOk() && live.posMode !== 'ar') {
    const sats = w.sats != null ? w.sats : 0;
    const acc = live.loc && locFresh() ? `precisão ±${Math.round(live.loc.acc)} m` : 'sem posição de GPS';
    msg = `GPS fraco (${acc}, ${sats} satélites em uso). Dentro de galpão ou debaixo de cobertura o GPS não funciona. Vá para céu aberto e espere 30–60 s.` +
      (live.mode !== 'idle' ? ' Leituras sem GPS bom não são gravadas.' : '');
  }
  if (el.dataset.msg === msg) return;
  el.dataset.msg = msg; el.innerHTML = msg; el.hidden = !msg;
  const b1 = $('wLoc'), b2 = $('wWifi'), b3 = $('wPerm'), b4 = $('wApp');
  if (b4) b4.onclick = () => BR.openAppSettings && BR.openAppSettings();
  if (b1) b1.onclick = () => BR.openLocationSettings();
  if (b2) b2.onclick = () => BR.openWifiSettings();
  if (b3) b3.onclick = () => BR.requestPermissions();
}

/* ------------------------------------------------------------------ modal / toast */
let toastT = null;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2600); }
function ask(title, text, value, isConfirm) {
  return new Promise(res => {
    const m = $('modal'), inp = $('mInput');
    $('mTitle').textContent = title; $('mText').textContent = text || '';
    inp.hidden = !!isConfirm; inp.value = value || '';
    m.hidden = false;
    if (!isConfirm) setTimeout(() => inp.focus(), 50);
    const done = (v) => { m.hidden = true; $('mOk').onclick = $('mCancel').onclick = null; inp.onkeydown = null; res(v); };
    $('mOk').onclick = () => done(isConfirm ? true : inp.value.trim());
    $('mCancel').onclick = () => done(isConfirm ? false : null);
    inp.onkeydown = (e) => { if (e.key === 'Enter') done(inp.value.trim()); };
  });
}
const confirmBox = (title, text) => ask(title, text, '', true);

/* ------------------------------------------------------------------ dados: exportar/importar */
function exportJson() {
  const name = `mapa-wifi_${slug(P.name)}_${new Date().toISOString().slice(0, 10)}.json`;
  BR.exportFile(name, JSON.stringify(P), 'application/json');
}
function exportCsv() {
  const rows = [['medicao', 'data_hora', 'lat', 'lon', 'precisao_gps_m', 'conectado', 'rssi_dbm', 'qualidade', 'bssid', 'nome_ap', 'ssid', 'frequencia_mhz', 'banda', 'velocidade_mbps', 'ping_ms']];
  for (const ses of P.sessions) for (const s of ses.samples) {
    rows.push([ses.name, new Date(s.t).toISOString(), s.la, s.lo, s.a, s.c, s.r ?? '', quality(s.r, s.c).t, s.b, s.b ? apName(s.b) : '', s.s, s.f || '', band(s.f), s.l || '', s.p == null ? '' : s.p < 0 ? 'falhou' : s.p]);
  }
  const csv = '\ufeff' + rows.map(r => r.map(v => { v = String(v); return /[;"\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; }).join(';')).join('\n');
  BR.exportFile(`leituras-wifi_${slug(P.name)}_${new Date().toISOString().slice(0, 10)}.csv`, csv, 'text/csv');
}
function slug(s) { return String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'projeto'; }

async function importFile(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch (e) { return toast('Arquivo inválido'); }
  if (!data || !Array.isArray(data.sessions) || !Array.isArray(data.routes)) return toast('Este .json não é um projeto do Mapa Wi-Fi');
  const empty = !hasData();
  const merge = empty ? true : await confirmBox('Importar projeto', `“${data.name}”: ${data.routes.length} rotas, ${data.sessions.length} medições.\n\nOK = juntar com o projeto atual (ex.: medições de outro coletor)\nCancelar = não importar`);
  if (!merge) return;
  if (empty) { P = Object.assign(newProject(), data); P.settings = Object.assign({ ...DEFAULTS }, data.settings || {}); }
  else {
    const ids = new Set([...P.routes, ...P.sessions, ...P.marks].map(x => x.id));
    data.routes.forEach(r => { if (!ids.has(r.id)) P.routes.push(r); });
    data.sessions.forEach(s => { if (!ids.has(s.id)) P.sessions.push(s); });
    (data.marks || []).forEach(m => { if (!ids.has(m.id)) P.marks.push(m); });
    P.apNames = Object.assign({}, data.apNames || {}, P.apNames);
    if (!P.origin) P.origin = data.origin;
  }
  save(true); fillSettings(); refresh(); fitAll(); toast('Importado ✔');
}

/* ------------------------------------------------------------------ dados de exemplo (PC) */
function generateDemo() {
  const M = window.SimModel; if (!M) return;
  P = newProject(); P.name = 'Pátio (exemplo)';
  const t0 = Date.now() - 3 * 3600e3;
  const g = () => (Math.random() + Math.random() + Math.random() - 1.5) * 2.2;
  const [la0, lo0] = M.toLatLon(0, 0); P.origin = [la0, lo0];
  // rota: uma volta completa, um ponto a cada 2 m
  const route = { id: uid(), name: 'Rota completa do pátio', start: t0, pts: [] };
  for (let s = 0; s <= M.total; s += 2) { const p = M.pos(s); const [la, lo] = M.toLatLon(p.x + g() * 0.6, p.y + g() * 0.6); route.pts.push([+la.toFixed(7), +lo.toFixed(7), 5, t0 + s * 500]); }
  P.routes.push(route);
  const names = [['Portaria', 10, 10], ['Balança', 120, 10], ['Doca 01', 230, 140], ['Doca 12', 10, 140], ['Vagas carretas', 230, 75]];
  names.forEach(([n, x, y]) => { const [la, lo] = M.toLatLon(x + 4, y + 4); P.marks.push({ id: uid(), name: n, lat: la, lon: lo }); });
  // duas medições: uma volta completa e uma parcial (para mostrar cobertura < 100%)
  [[1.0, 'Medição turno noite', 3], [0.55, 'Medição complementar', 5]].forEach(([frac, name, speed], k) => {
    const st = {}; const start = t0 + 3600e3 * (k + 1);
    const ses = { id: uid(), name, start, end: start, device: 'Simulação', samples: [], scans: [], events: [] };
    let prev = null, t = start;
    for (let s = k * 40; s <= k * 40 + M.total * frac; s += speed) {
      t += 1000;
      const p = M.pos(s), w = M.wifiAt(p.x, p.y, st), pg = (s / speed) % 2 < 1 ? M.pingFor(w) : null;
      const [la, lo] = M.toLatLon(p.x + g(), p.y + g());
      const smp = { t, la: +la.toFixed(7), lo: +lo.toFixed(7), a: 4 + Math.round(Math.random() * 5), c: w.connected ? 1 : 0, r: w.connected ? w.rssi : null,
        b: w.connected ? w.ap.b : '', s: w.connected ? w.ap.s : '', f: w.connected ? w.ap.f : 0, l: w.connected ? Math.max(6, Math.round((w.rssi + 95) * 9)) : 0,
        p: pg == null ? null : pg.ok ? pg.ms : -1 };
      if (prev && prev.c && smp.c && prev.b !== smp.b) ses.events.push({ k: 'roam', t, la: smp.la, lo: smp.lo, from: prev.b, to: smp.b, r1: prev.r, r2: smp.r });
      if (prev && prev.c && !smp.c) ses.events.push({ k: 'drop', t, la: smp.la, lo: smp.lo, from: prev.b, r1: prev.r });
      if (Math.round(s / speed) % 30 === 0) ses.scans.push({ t, la: smp.la, lo: smp.lo, a: smp.a, aps: w.readings.map(o => [o.ap.b, o.ap.s, o.r, o.ap.f]) });
      ses.samples.push(smp); prev = smp; ses.end = t;
    }
    P.sessions.push(ses);
  });
  P.apNames = { 'a4:2b:b0:11:00:01': 'AP Portaria', 'a4:2b:b0:11:00:02': 'AP Docas Norte', 'a4:2b:b0:11:00:03': 'AP Lateral Leste' };
  save(true); fillSettings(); refresh(); fitAll();
}

/* ------------------------------------------------------------------ configurações */
function fillSettings() {
  const S = P.settings;
  $('sName').value = P.name; $('sInterval').value = S.intervalMs; $('sAcc').value = S.maxAcc;
  $('sGood').value = S.good; $('sFair').value = S.fair; $('sPing').checked = !!S.pingEnabled;
  $('sPingTarget').value = S.pingTarget || ''; $('sScan').value = S.scanEveryS;
  $('sGpsOnly').checked = !!S.gpsOnly; $('sSmooth').checked = !!S.smooth;
}
function readSettings() {
  const S = P.settings, num = (id, d) => { const v = parseFloat($(id).value); return isFinite(v) ? v : d; };
  P.name = $('sName').value.trim() || 'Pátio';
  S.intervalMs = Math.max(250, num('sInterval', 1000)); S.maxAcc = Math.max(3, num('sAcc', 25));
  S.good = num('sGood', -67); S.fair = num('sFair', -75);
  if (S.fair >= S.good) { S.fair = S.good - 5; toast('“Aceitável” deve ser menor que “bom”: ajustei'); }
  S.gpsOnly = $('sGpsOnly').checked; S.smooth = $('sSmooth').checked;
  S.pingEnabled = $('sPing').checked; S.pingTarget = $('sPingTarget').value.trim(); S.scanEveryS = Math.max(0, num('sScan', 30));
  save(true); restartSensors(); fillSettings(); refresh(); toast('Configurações salvas');
}

/* ------------------------------------------------------------------ eventos de UI */
function setTab(tab) {
  view.tab = tab;
  document.querySelectorAll('#tabs button[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', t.id === 'tab-' + tab));
  $('panel').classList.remove('collapsed'); $('panelToggle').textContent = '▾';
  if (tab === 'sinal' && live.scan) renderScanList();
  refresh();
  setTimeout(() => map.invalidateSize(), 50);
}

document.querySelectorAll('#tabs button[data-tab]').forEach(b => b.onclick = () => setTab(b.dataset.tab));
$('panelToggle').onclick = () => {
  const p = $('panel'); p.classList.toggle('collapsed');
  $('panelToggle').textContent = p.classList.contains('collapsed') ? '▴' : '▾';
  setTimeout(() => map.invalidateSize(), 50);
};
$('btnRoute').onclick = () => live.mode === 'route' ? stopRoute() : startRoute();
$('btnSignal').onclick = () => live.mode === 'signal' ? stopSignal() : startSignal();
$('recStop').onclick = () => live.mode === 'route' ? stopRoute() : stopSignal();
$('btnMark').onclick = addMark;
document.querySelectorAll('.posSeg button').forEach(b => b.onclick = () => setPosMode(b.dataset.pos));
$('arFix').onclick = () => { live.ar.awaiting = true; arHintUpdate(); };
$('arOff').onclick = () => setPosMode('gps');
$('btnScan').onclick = () => { if (BR.requestScan()) toast('Procurando APs…'); else toast('O Android limitou as varreduras; tente em alguns segundos'); };
$('btnCenter').onclick = () => { live.follow = true; $('btnCenter').classList.add('on'); if (live.loc) map.setView([live.loc.lat, live.loc.lon], Math.max(map.getZoom(), 18)); else toast('Aguardando GPS…'); };
$('btnFit').onclick = fitAll;
$('btnBase').onclick = () => setBase((view.base + 1) % BASES.length);
document.querySelectorAll('#metricSeg button').forEach(b => b.onclick = () => {
  view.metric = b.dataset.m;
  document.querySelectorAll('#metricSeg button').forEach(x => x.classList.toggle('on', x === b));
  drawMap();
});
$('cellRange').oninput = (e) => { view.cell = +e.target.value; $('cellVal').textContent = view.cell + ' m'; throttledRefresh(); };
[['tgPoints', 'points'], ['tgRoams', 'roams'], ['tgAps', 'aps'], ['tgZones', 'zones']].forEach(([id, k]) => $(id).onchange = (e) => { view[k] = e.target.checked; drawMap(); });
$('btnExportJson').onclick = exportJson;
$('btnExportCsv').onclick = exportCsv;
$('btnImport').onclick = () => $('fileIn').click();
$('fileIn').onchange = (e) => { const f = e.target.files[0]; if (f) importFile(f); e.target.value = ''; };
$('btnSaveSettings').onclick = readSettings;
$('btnDemo').onclick = async () => { if (!hasData() || await confirmBox('Gerar exemplo', 'Isso substitui o projeto atual por dados simulados.')) generateDemo(); };
$('btnReset').onclick = async () => {
  if (live.mode !== 'idle') return toast('Pare a gravação primeiro');
  if (!await confirmBox('Novo projeto', 'Apaga rotas, pontos e medições deste aparelho. Exporte o .json antes se quiser guardar.')) return;
  if (live.posMode === 'ar') setPosMode('gps');
  P = newProject(); save(true); fillSettings(); refresh(); toast('Projeto novo criado');
};

// ações nas listas (delegação)
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]'); if (!el) return;
  const { act, id } = el.dataset, i = +el.dataset.i;
  if (act === 'del-route' && await confirmBox('Apagar rota?', '')) { P.routes = P.routes.filter(r => r.id !== id); save(); refresh(); }
  if (act === 'ren-route') { const r = P.routes.find(x => x.id === id); const n = await ask('Renomear rota', '', r.name); if (n) { r.name = n; save(); refresh(); } }
  if (act === 'del-mark') { P.marks = P.marks.filter(m => m.id !== id); save(); refresh(); }
  if (act === 'go-mark') { const m = P.marks.find(x => x.id === id); live.follow = false; map.setView([m.lat, m.lon], 19); }
  if (act === 'tog-ses') { const s = P.sessions.find(x => x.id === id); s.hidden = !s.hidden; save(); refresh(); }
  if (act === 'ren-ses') { const s = P.sessions.find(x => x.id === id); const n = await ask('Renomear medição', '', s.name); if (n) { s.name = n; save(); refresh(); } }
  if (act === 'del-ses') {
    const s = P.sessions.find(x => x.id === id);
    if (s === live.session) return toast('Pare a medição primeiro');
    if (await confirmBox('Apagar medição?', `${s.name} — ${s.samples.length} leituras`)) { P.sessions = P.sessions.filter(x => x.id !== id); save(); refresh(); }
  }
  if (act === 'go-zone') { const z = A.zones[i]; live.follow = false; map.setView(z.ll, 19); L.popup().setLatLng(z.ll).setContent(zoneText(z, i)).openOn(map); }
  if (act === 'go-ap') { const a = A.aps[i]; live.follow = false; map.setView(a.est, 19); }
  if (act === 'ren-ap') { const n = await ask('Nome do access point', `BSSID ${id}\nEx.: AP Portaria, AP Doca 5`, P.apNames[id] || ''); if (n != null) { if (n) P.apNames[id] = n; else delete P.apNames[id]; save(); refresh(); } }
});

/* ------------------------------------------------------------------ início */
window.App = {
  toast,
  handleBack() {
    if (!$('modal').hidden) { $('mCancel').click(); return true; }
    if (live.mode !== 'idle') { toast('Pare a gravação antes de sair'); return true; }
    if (live.posMode === 'ar') { setPosMode('gps'); return true; }
    save(true); return false;
  },
};
window.addEventListener('pagehide', () => save(true));
window.addEventListener('resize', () => map.invalidateSize());

load();
fillSettings();
setBase(0, true);
if (SIM) { $('simBanner').hidden = false; $('btnDemo').hidden = false; }
try { const st = JSON.parse(BR.status()); $('devInfo').textContent = `Aparelho: ${st.device} · Android ${st.android}`; } catch (e) {}
refresh();
if (hasData()) fitAll();
restartSensors();
function pollStatus() { try { live.status = JSON.parse(BR.status()); } catch (e) {} checkWarnings(); }
pollStatus(); setInterval(pollStatus, 5000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { pollStatus(); restartSensors(); if (live.ar.pendingInstall) BR.arStart(); }
});
