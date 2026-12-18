package br.com.adrian.mapawifi

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.WindowManager
import android.widget.FrameLayout
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONObject

/**
 * Tela única: um WebView com a interface (assets/www) + ponte nativa (WifiBridge)
 * que entrega GPS, RSSI/BSSID do Wi-Fi conectado, varredura de APs e ping.
 */
class MainActivity : Activity() {

    lateinit var webView: WebView
        private set
    lateinit var sensors: SensorHub
        private set
    lateinit var ar: ArTracker
        private set

    private var fileCallback: ValueCallback<Array<Uri>>? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WebView.setWebContentsDebuggingEnabled(true)
        webView = WebView(this)
        val root = FrameLayout(this)
        root.addView(webView, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        setContentView(root)

        sensors = SensorHub(this) { js -> sendJs(js) }
        ar = ArTracker(this) { js -> sendJs(js) }
        // prévia pequena da câmera no canto do mapa (só aparece no modo interno)
        root.addView(ar.view, FrameLayout.LayoutParams(dp(105), dp(140), Gravity.TOP or Gravity.START).apply {
            leftMargin = dp(10)
            topMargin = dp(185)
        })

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
        }
        webView.webViewClient = WebViewClient()
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                params: WebChromeClient.FileChooserParams?
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                }
                return try {
                    startActivityForResult(Intent.createChooser(intent, "Importar arquivo"), REQ_FILE)
                    true
                } catch (e: Exception) {
                    fileCallback = null
                    false
                }
            }
        }
        webView.addJavascriptInterface(WifiBridge(this), "Android")

        requestNeededPermissions()
        webView.loadUrl("file:///android_asset/www/index.html")
    }

    fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    fun sendJs(js: String) {
        runOnUiThread {
            if (!isFinishing) webView.evaluateJavascript("try{$js}catch(e){console.error(e)}", null)
        }
    }

    fun hasLocationPermission(): Boolean =
        checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun hasCoarseOnly(): Boolean =
        !hasLocationPermission() &&
            checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun requestNeededPermissions() {
        val perms = mutableListOf(
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION
        )
        if (Build.VERSION.SDK_INT >= 33) perms.add(Manifest.permission.NEARBY_WIFI_DEVICES)
        val missing = perms.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isNotEmpty()) requestPermissions(missing.toTypedArray(), REQ_PERMS)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_CAM) {
            val ok = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
            sendJs("window.Native && Native.onArStatus(${JSONObject().put("status", if (ok) "camera_ok" else "camera_denied")})")
        }
        if (requestCode == REQ_PERMS) {
            val o = JSONObject().put("location", hasLocationPermission())
            sendJs("window.Native && Native.onPermissions($o)")
        }
    }

    @Deprecated("Usado pelo seletor de arquivos do WebView")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_FILE) {
            val result = WebChromeClient.FileChooserParams.parseResult(resultCode, data)
            fileCallback?.onReceiveValue(result)
            fileCallback = null
        }
    }

    fun setKeepScreenOn(on: Boolean) {
        runOnUiThread {
            if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    @Deprecated("Botão voltar: pergunta para a interface antes de sair")
    override fun onBackPressed() {
        webView.evaluateJavascript("(window.App && App.handleBack) ? App.handleBack() : false") { r ->
            if (r != "true") finish()
        }
    }

    override fun onResume() {
        super.onResume()
        ar.onActivityResume()
    }

    override fun onPause() {
        ar.onActivityPause()
        super.onPause()
    }

    override fun onDestroy() {
        ar.close()
        sensors.stop()
        sensors.shutdown()
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        const val REQ_PERMS = 10
        const val REQ_FILE = 11
        const val REQ_CAM = 12
    }
}
