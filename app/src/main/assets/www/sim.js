/* Simulador: só é usado quando a página roda fora do app Android (ex.: no PC).
   Gera um pátio fictício com 4 APs, uma área com obstáculos (contêineres) e
   um cliente "grudento" (sticky client) que demora a trocar de AP — igual ao mundo real. */
(function () {
  const LAT0 = -23.3960, LON0 = -46.3210;
  const KX = 111320 * Math.cos(LAT0 * Math.PI / 180), KY = 110540;

  // Caminho do "manobrista" em metros (x = leste, y = norte)
  const PATH = [[10, 10], [230, 10], [230, 140], [10, 140], [10, 10], [10, 75], [230, 75], [230, 140], [120, 140], [120, 10], [10, 10]];
  const APS = [
    { b: 'a4:2b:b0:11:00:01', s: 'REDE-PATIO', x: 35, y: 30, p: -30, f: 5180 },
    { b: 'a4:2b:b0:11:00:02', s: 'REDE-PATIO', x: 125, y: 118, p: -30, f: 5220 },
    { b: 'a4:2b:b0:11:00:03', s: 'REDE-PATIO', x: 218, y: 95, p: -31, f: 5260 },
    { b: 'a4:2b:b0:11:00:04', s: 'REDE-PATIO', x: 205, y: 145, p: -38, f: 2437 },
    { b: 'f0:9f:c2:aa:bb:01', s: 'VIZINHO-NET', x: -60, y: 70, p: -28, f: 2412 },
  ];

  const segs = [];
  let total = 0;
  for (let i = 1; i < PATH.length; i++) {
    const [x1, y1] = PATH[i - 1], [x2, y2] = PATH[i];
    const len = Math.hypot(x2 - x1, y2 - y1);
    segs.push({ x1, y1, x2, y2, len, start: total });
    total += len;
  }

  function gauss() { return (Math.random() + Math.random() + Math.random() - 1.5) * 1.15; }

  function pos(s) {
    s = ((s % total) + total) % total;
    for (const g of segs) {
      if (s <= g.start + g.len) {
        const k = (s - g.start) / g.len;
        return { x: g.x1 + (g.x2 - g.x1) * k, y: g.y1 + (g.y2 - g.y1) * k };
      }
    }
    return { x: PATH[0][0], y: PATH[0][1] };
  }

  function toLatLon(x, y) { return [LAT0 + y / KY, LON0 + x / KX]; }

  function apRssi(ap, x, y) {
    const d = Math.max(1, Math.hypot(ap.x - x, ap.y - y));
    let r = ap.p - 24 * Math.log10(d);
    if (x > 95 && x < 175 && y < 45) r -= 14;          // pilha de contêineres
    if (ap.f < 3000) r += 4;                             // 2,4 GHz vai mais longe
    return Math.round(r + gauss() * 3);
  }

  // estado do cliente para simular roaming tardio
  function wifiAt(x, y, st) {
    const readings = APS.map(ap => ({ ap, r: apRssi(ap, x, y) }));
    const own = readings.filter(o => o.ap.s === 'REDE-PATIO').sort((a, b) => b.r - a.r);
    let cur = st.cur ? own.find(o => o.ap.b === st.cur) : null;
    if (!cur || cur.r < -79) {
      const best = own[0];
      if (best.r < -87) { st.cur = null; return { connected: false, rssi: -127, readings }; }
      st.cur = best.ap.b; cur = best;
    }
    return { connected: true, rssi: cur.r, ap: cur.ap, readings };
  }

  function pingFor(w) {
    if (!w.connected) return { ok: false };
    if (w.rssi < -80 && Math.random() < (-(w.rssi + 80)) / 10) return { ok: false };
    return { ok: true, ms: Math.round((4 + Math.max(0, -66 - w.rssi) * 4 + Math.random() * 6) * 10) / 10 };
  }

  window.SimModel = { pos, toLatLon, wifiAt, pingFor, APS, total };

  if (window.Android) return; // no app real, não cria o bridge simulado

  const LS_KEY = 'mapawifi_projeto';
  const sim = { s: 0, speed: 4, timer: null, st: {}, lastPing: 0, interval: 1000, ping: true, pingEvery: 2000 };

  window.SimBridge = {
    simulated: true,
    start(interval, ping, target, pingEvery) {
      this.stop();
      Object.assign(sim, { interval, ping, pingEvery });
      sim.timer = setInterval(() => {
        sim.s += sim.speed * sim.interval / 1000;
        const p = pos(sim.s);
        const x = p.x + gauss() * 2, y = p.y + gauss() * 2;
        const [lat, lon] = toLatLon(x, y);
        const now = Date.now();
        Native.onLocation({ t: now, lat, lon, acc: 4 + Math.round(Math.random() * 5), speed: sim.speed, provider: 'gps', sats: 11 });
        const w = wifiAt(p.x, p.y, sim.st);
        sim.last = w;
        Native.onWifi({
          t: now, wifiOn: true, locOn: true, sats: 11, gpsAge: 0, connected: w.connected, rssi: w.rssi,
          bssid: w.connected ? w.ap.b : '', ssid: w.connected ? w.ap.s : '',
          freq: w.connected ? w.ap.f : 0, link: w.connected ? Math.max(6, Math.round((w.rssi + 95) * 9)) : 0,
          gateway: '10.0.0.1'
        });
        if (sim.ping && now - sim.lastPing >= sim.pingEvery) {
          sim.lastPing = now;
          const r = pingFor(w);
          setTimeout(() => Native.onPing(Object.assign({ t: Date.now(), target: target || '10.0.0.1' }, r)), 150);
        }
      }, interval);
    },
    stop() { if (sim.timer) clearInterval(sim.timer); sim.timer = null; },
    // modo câmera simulado: pose em um sistema girado 37° e deslocado, com 2% de deriva
    arStart() {
      setTimeout(() => Native.onArStatus({ status: 'ok' }), 300);
      if (sim.arTimer) return;
      const th = 37 * Math.PI / 180, c = Math.cos(th), s = Math.sin(th);
      sim.arTimer = setInterval(() => {
        const p = pos(sim.s);
        const u = (p.x - 10) * 1.02, v = (p.y - 10) * 1.02;
        const x = c * u - s * v + 3, z = -(s * u + c * v) + 5;
        Native.onArPose({ t: Date.now(), state: 'TRACKING', x, y: 1.4, z });
      }, 200);
    },
    arStop() { clearInterval(sim.arTimer); sim.arTimer = null; },
    _truth() { const p = pos(sim.s); return toLatLon(p.x, p.y); },
    requestScan() {
      setTimeout(() => {
        const w = sim.last;
        if (!w) return;
        Native.onScan({ t: Date.now(), updated: true, aps: w.readings.map(o => ({ bssid: o.ap.b, ssid: o.ap.s, rssi: o.r, freq: o.ap.f })) });
      }, 800);
      return true;
    },
    status() { return JSON.stringify({ coarseOnly: false, location: true, locationEnabled: true, wifiEnabled: true, device: 'Navegador (simulação)', android: '-', sdk: 0 }); },
    requestPermissions() {}, openLocationSettings() {}, openAppSettings() {}, openWifiSettings() {},
    save(json) { try { localStorage.setItem(LS_KEY, json); return true; } catch (e) { return false; } },
    load() { try { return localStorage.getItem(LS_KEY) || ''; } catch (e) { return ''; } },
    exportFile(name, content, mime) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([content], { type: mime }));
      a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    },
    keepScreenOn() {}, vibrate() {},
    toast(msg) { window.App && App.toast(msg); },
  };
})();
