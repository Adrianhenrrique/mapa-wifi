package br.com.adrian.mapawifi

import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.location.GnssStatus
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.net.wifi.SupplicantState
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Coleta GPS + Wi-Fi + ping e entrega para o JavaScript via callbacks:
 *   Native.onLocation({...})  Native.onWifi({...})  Native.onPing({...})  Native.onScan({...})
 */
class SensorHub(private val act: MainActivity, private val emit: (String) -> Unit) {

    private val wifi = act.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
    private val lm = act.getSystemService(Context.LOCATION_SERVICE) as LocationManager
    private val handler = Handler(Looper.getMainLooper())
    private val pingExec = Executors.newSingleThreadExecutor()

    @Volatile private var running = false
    private var intervalMs = 1000L
    private var pingEnabled = true
    private var pingTarget = ""
    private var pingEveryMs = 2000L
    private val pingInFlight = AtomicBoolean(false)
    private var lastPingAt = 0L
    private var receiverOn = false
    private var gnssCb: GnssStatus.Callback? = null
    @Volatile private var satUsed = 0
    @Volatile private var satSeen = 0
    @Volatile private var lastGpsFix = 0L

    private val locListener = object : LocationListener {
        override fun onLocationChanged(loc: Location) = emitLocation(loc)
        override fun onProviderEnabled(provider: String) {
            emit("Native.onStatus(${JSONObject().put("type", "providerEnabled").put("provider", provider)})")
        }
        override fun onProviderDisabled(provider: String) {
            emit("Native.onStatus(${JSONObject().put("type", "providerDisabled").put("provider", provider)})")
        }
        // Necessário em Android 8/9 (método ainda abstrato nessas versões).
        @Deprecated("Deprecated in Java")
        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
    }

    private val tick = object : Runnable {
        override fun run() {
            if (!running) return
            emitWifi()
            maybePing()
            handler.postDelayed(this, intervalMs)
        }
    }

    private val scanReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            emitScan(i.getBooleanExtra(WifiManager.EXTRA_RESULTS_UPDATED, false))
        }
    }

    @SuppressLint("MissingPermission")
    fun start(interval: Int, ping: Boolean, target: String, pingEvery: Int) {
        stop()
        intervalMs = interval.coerceIn(250, 10000).toLong()
        pingEnabled = ping
        pingTarget = target.trim()
        pingEveryMs = pingEvery.coerceIn(500, 30000).toLong()
        running = true

        if (act.hasLocationPermission()) {
            try {
                if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                    lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000L, 0f, locListener, Looper.getMainLooper())
                }
            } catch (_: Exception) {}
            try {
                if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                    lm.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, 2000L, 0f, locListener, Looper.getMainLooper())
                }
            } catch (_: Exception) {}
            try {
                lm.getLastKnownLocation(LocationManager.GPS_PROVIDER)?.let { emitLocation(it, stale = true) }
            } catch (_: Exception) {}
            try {
                val cb = object : GnssStatus.Callback() {
                    override fun onSatelliteStatusChanged(status: GnssStatus) {
                        var used = 0
                        for (i in 0 until status.satelliteCount) if (status.usedInFix(i)) used++
                        satUsed = used
                        satSeen = status.satelliteCount
                    }
                    override fun onStopped() { satUsed = 0 }
                }
                lm.registerGnssStatusCallback(cb, handler)
                gnssCb = cb
            } catch (_: Exception) {}
        }

        if (!receiverOn) {
            ContextCompat.registerReceiver(
                act, scanReceiver,
                IntentFilter(WifiManager.SCAN_RESULTS_AVAILABLE_ACTION),
                ContextCompat.RECEIVER_EXPORTED
            )
            receiverOn = true
        }
        handler.post(tick)
    }

    fun stop() {
        running = false
        handler.removeCallbacks(tick)
        try { lm.removeUpdates(locListener) } catch (_: Exception) {}
        gnssCb?.let { try { lm.unregisterGnssStatusCallback(it) } catch (_: Exception) {} }
        gnssCb = null
        if (receiverOn) {
            try { act.unregisterReceiver(scanReceiver) } catch (_: Exception) {}
            receiverOn = false
        }
    }

    fun shutdown() {
        pingExec.shutdownNow()
    }

    @Suppress("DEPRECATION")
    fun requestScan(): Boolean = try { wifi.startScan() } catch (_: Exception) { false }

    fun isLocationEnabled(): Boolean = try {
        if (Build.VERSION.SDK_INT >= 28) lm.isLocationEnabled
        else lm.isProviderEnabled(LocationManager.GPS_PROVIDER) || lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)
    } catch (_: Exception) { false }

    fun isWifiEnabled(): Boolean = try { wifi.isWifiEnabled } catch (_: Exception) { false }

    // ---------------------------------------------------------------------

    private fun emitLocation(loc: Location, stale: Boolean = false) {
        if (loc.provider == LocationManager.GPS_PROVIDER && !stale) lastGpsFix = System.currentTimeMillis()
        val o = JSONObject()
            .put("t", System.currentTimeMillis())
            .put("lat", loc.latitude)
            .put("lon", loc.longitude)
            .put("acc", if (loc.hasAccuracy()) loc.accuracy.toDouble() else 999.0)
            .put("speed", if (loc.hasSpeed()) loc.speed.toDouble() else -1.0)
            .put("provider", loc.provider ?: "")
            .put("stale", stale)
            .put("sats", satUsed)
            .put("satsSeen", satSeen)
        emit("Native.onLocation($o)")
    }

    @Suppress("DEPRECATION")
    private fun emitWifi() {
        val o = JSONObject().put("t", System.currentTimeMillis())
        o.put("wifiOn", isWifiEnabled())
        o.put("locOn", isLocationEnabled())
        o.put("sats", satUsed)
        o.put("satsSeen", satSeen)
        o.put("gpsAge", if (lastGpsFix == 0L) -1 else System.currentTimeMillis() - lastGpsFix)
        try {
            val info = wifi.connectionInfo
            if (info != null) {
                val bssid = info.bssid ?: ""
                val connected = info.supplicantState == SupplicantState.COMPLETED &&
                        bssid.isNotEmpty() && bssid != "00:00:00:00:00:00" && info.rssi > -127
                o.put("connected", connected)
                o.put("state", info.supplicantState?.name ?: "")
                o.put("rssi", info.rssi)
                o.put("bssid", bssid)
                o.put("ssid", (info.ssid ?: "").trim('"'))
                o.put("freq", info.frequency)
                o.put("link", info.linkSpeed)
                if (Build.VERSION.SDK_INT >= 29) {
                    o.put("tx", info.txLinkSpeedMbps)
                    o.put("rx", info.rxLinkSpeedMbps)
                }
            } else {
                o.put("connected", false)
            }
            o.put("gateway", gatewayIp() ?: "")
        } catch (e: Exception) {
            o.put("connected", false).put("err", e.message ?: "erro")
        }
        emit("Native.onWifi($o)")
    }

    @Suppress("DEPRECATION")
    private fun gatewayIp(): String? = try {
        val g = wifi.dhcpInfo?.gateway ?: 0
        if (g == 0) null
        else "${g and 0xff}.${(g shr 8) and 0xff}.${(g shr 16) and 0xff}.${(g shr 24) and 0xff}"
    } catch (_: Exception) { null }

    private fun maybePing() {
        if (!pingEnabled) return
        val now = SystemClock.elapsedRealtime()
        if (now - lastPingAt < pingEveryMs) return
        if (!pingInFlight.compareAndSet(false, true)) return
        lastPingAt = now
        val target = pingTarget.ifBlank { gatewayIp() ?: "" }
        if (target.isBlank()) { pingInFlight.set(false); return }
        try {
            pingExec.execute {
                val res = JSONObject().put("t", System.currentTimeMillis()).put("target", target)
                try {
                    val p = ProcessBuilder("ping", "-c", "1", "-W", "1", target)
                        .redirectErrorStream(true).start()
                    val done = p.waitFor(3, TimeUnit.SECONDS)
                    if (!done) {
                        p.destroy()
                        res.put("ok", false).put("err", "timeout")
                    } else {
                        val out = p.inputStream.bufferedReader().readText()
                        val m = Regex("time[=<]\\s*([0-9.]+)").find(out)
                        if (m != null) res.put("ok", true).put("ms", m.groupValues[1].toDouble())
                        else res.put("ok", false).put("err", "sem resposta")
                    }
                } catch (e: Exception) {
                    res.put("ok", false).put("err", e.message ?: "erro")
                } finally {
                    pingInFlight.set(false)
                }
                emit("Native.onPing($res)")
            }
        } catch (_: Exception) {
            pingInFlight.set(false)
        }
    }

    @Suppress("DEPRECATION")
    @SuppressLint("MissingPermission")
    private fun emitScan(updated: Boolean) {
        val arr = JSONArray()
        try {
            for (r in wifi.scanResults) {
                arr.put(
                    JSONObject()
                        .put("bssid", r.BSSID ?: "")
                        .put("ssid", r.SSID ?: "")
                        .put("rssi", r.level)
                        .put("freq", r.frequency)
                )
            }
        } catch (_: SecurityException) {}
        val o = JSONObject().put("t", System.currentTimeMillis()).put("updated", updated).put("aps", arr)
        emit("Native.onScan($o)")
    }
}
