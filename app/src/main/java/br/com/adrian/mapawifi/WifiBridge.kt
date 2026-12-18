package br.com.adrian.mapawifi

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.provider.Settings
import android.webkit.JavascriptInterface
import android.widget.Toast
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File

/** Métodos expostos ao JavaScript como window.Android.* */
class WifiBridge(private val act: MainActivity) {

    private val dataFile: File get() = File(act.filesDir, "projeto.json")

    @JavascriptInterface
    fun start(intervalMs: Int, pingEnabled: Boolean, pingTarget: String, pingEveryMs: Int) {
        act.runOnUiThread { act.sensors.start(intervalMs, pingEnabled, pingTarget, pingEveryMs) }
    }

    @JavascriptInterface
    fun stop() {
        act.runOnUiThread { act.sensors.stop() }
    }

    /** Liga o modo interno (ARCore). Resposta chega em Native.onArStatus({status}). */
    @JavascriptInterface
    fun arStart() {
        act.runOnUiThread {
            val st = act.ar.start()
            act.sendJs("Native.onArStatus(${JSONObject().put("status", st)})")
        }
    }

    @JavascriptInterface
    fun arStop() {
        act.runOnUiThread { act.ar.stop() }
    }

    @JavascriptInterface
    fun requestScan(): Boolean = act.sensors.requestScan()

    @JavascriptInterface
    fun status(): String = JSONObject()
        .put("location", act.hasLocationPermission())
        .put("coarseOnly", act.hasCoarseOnly())
        .put("locationEnabled", act.sensors.isLocationEnabled())
        .put("wifiEnabled", act.sensors.isWifiEnabled())
        .put("device", "${Build.MANUFACTURER} ${Build.MODEL}")
        .put("android", Build.VERSION.RELEASE)
        .put("sdk", Build.VERSION.SDK_INT)
        .toString()

    @JavascriptInterface
    fun requestPermissions() {
        act.runOnUiThread { act.requestNeededPermissions() }
    }

    @JavascriptInterface
    fun openLocationSettings() {
        act.runOnUiThread {
            try { act.startActivity(Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS)) } catch (_: Exception) {}
        }
    }

    @JavascriptInterface
    fun openAppSettings() {
        act.runOnUiThread {
            try {
                act.startActivity(
                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + act.packageName))
                )
            } catch (_: Exception) {}
        }
    }

    @JavascriptInterface
    fun openWifiSettings() {
        act.runOnUiThread {
            try { act.startActivity(Intent(Settings.ACTION_WIFI_SETTINGS)) } catch (_: Exception) {}
        }
    }

    /** Salva o projeto inteiro (JSON) de forma atômica, mantendo um .bak da versão anterior. */
    @JavascriptInterface
    fun save(json: String): Boolean = try {
        val tmp = File(act.filesDir, "projeto.json.tmp")
        tmp.writeText(json)
        if (dataFile.exists()) dataFile.copyTo(File(act.filesDir, "projeto.json.bak"), overwrite = true)
        tmp.renameTo(dataFile) || run { dataFile.writeText(json); true }
    } catch (_: Exception) {
        false
    }

    @JavascriptInterface
    fun load(): String = try {
        if (dataFile.exists()) dataFile.readText() else ""
    } catch (_: Exception) {
        try { File(act.filesDir, "projeto.json.bak").readText() } catch (_: Exception) { "" }
    }

    /** Grava o conteúdo num arquivo e abre o menu "Compartilhar" (WhatsApp, e-mail, Drive...). */
    @JavascriptInterface
    fun exportFile(name: String, content: String, mime: String) {
        act.runOnUiThread {
            try {
                val dir = File(act.cacheDir, "exports").apply { mkdirs() }
                val safe = name.replace(Regex("[^A-Za-z0-9._-]"), "_")
                val f = File(dir, safe)
                f.writeText(content)
                val uri = FileProvider.getUriForFile(act, "${act.packageName}.fileprovider", f)
                val send = Intent(Intent.ACTION_SEND).apply {
                    type = mime
                    putExtra(Intent.EXTRA_STREAM, uri)
                    putExtra(Intent.EXTRA_SUBJECT, safe)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                act.startActivity(Intent.createChooser(send, "Exportar $safe"))
            } catch (e: Exception) {
                Toast.makeText(act, "Falha ao exportar: ${e.message}", Toast.LENGTH_LONG).show()
            }
        }
    }

    @JavascriptInterface
    fun keepScreenOn(on: Boolean) = act.setKeepScreenOn(on)

    @JavascriptInterface
    fun toast(msg: String) {
        act.runOnUiThread { Toast.makeText(act, msg, Toast.LENGTH_SHORT).show() }
    }

    @Suppress("DEPRECATION")
    @JavascriptInterface
    fun vibrate(ms: Int) {
        try {
            val v = act.getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
            v.vibrate(VibrationEffect.createOneShot(ms.toLong().coerceIn(10, 2000), VibrationEffect.DEFAULT_AMPLITUDE))
        } catch (_: Exception) {}
    }
}
