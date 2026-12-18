package br.com.adrian.mapawifi

import android.Manifest
import android.content.pm.PackageManager
import android.opengl.GLES11Ext
import android.opengl.GLES20
import android.opengl.GLSurfaceView
import android.view.View
import com.google.ar.core.ArCoreApk
import com.google.ar.core.Config
import com.google.ar.core.Coordinates2d
import com.google.ar.core.Frame
import com.google.ar.core.Session
import com.google.ar.core.TrackingState
import com.google.ar.core.exceptions.UnavailableDeviceNotCompatibleException
import com.google.ar.core.exceptions.UnavailableUserDeclinedInstallationException
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer
import javax.microedition.khronos.egl.EGLConfig
import javax.microedition.khronos.opengles.GL10

/**
 * Modo interno: usa o ARCore (câmera + sensores) para saber o deslocamento do aparelho
 * sem GPS. Entrega a pose em metros para o JS: Native.onArPose({x, y, z, state}).
 * O JS converte para o mapa usando os pontos de calibração que o usuário toca.
 */
class ArTracker(private val act: MainActivity, private val emit: (String) -> Unit) : GLSurfaceView.Renderer {

    val view: GLSurfaceView = GLSurfaceView(act)
    private var session: Session? = null
    private val bg = CameraBackground()
    private var installRequested = false
    @Volatile private var running = false
    @Volatile private var needGeometry = true
    @Volatile private var textureSet = false
    private var vw = 0
    private var vh = 0
    private var lastEmit = 0L
    private var lastErr = 0L

    init {
        view.preserveEGLContextOnPause = true
        view.setEGLContextClientVersion(2)
        view.setEGLConfigChooser(8, 8, 8, 8, 16, 0)
        view.setRenderer(this)
        view.renderMode = GLSurfaceView.RENDERMODE_CONTINUOUSLY
        view.setZOrderMediaOverlay(true)
        view.visibility = View.GONE
    }

    /** Chamar na thread de UI. Retorna: ok | installing | camera | unsupported | declined | error:... */
    fun start(): String {
        if (running) return "ok"
        try {
            val st = ArCoreApk.getInstance().requestInstall(act, !installRequested)
            if (st == ArCoreApk.InstallStatus.INSTALL_REQUESTED) {
                installRequested = true
                return "installing"
            }
        } catch (e: UnavailableDeviceNotCompatibleException) {
            return "unsupported"
        } catch (e: UnavailableUserDeclinedInstallationException) {
            return "declined"
        } catch (e: Exception) {
            return "error:" + (e.message ?: e.javaClass.simpleName)
        }

        if (act.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            act.requestPermissions(arrayOf(Manifest.permission.CAMERA), MainActivity.REQ_CAM)
            return "camera"
        }

        try {
            if (session == null) {
                val s = Session(act)
                val cfg = Config(s)
                cfg.updateMode = Config.UpdateMode.LATEST_CAMERA_IMAGE
                cfg.focusMode = Config.FocusMode.AUTO
                cfg.planeFindingMode = Config.PlaneFindingMode.DISABLED
                cfg.lightEstimationMode = Config.LightEstimationMode.DISABLED
                s.configure(cfg)
                session = s
                textureSet = false
            }
            session?.resume()
        } catch (e: UnavailableDeviceNotCompatibleException) {
            return "unsupported"
        } catch (e: Exception) {
            return "error:" + (e.message ?: e.javaClass.simpleName)
        }
        needGeometry = true
        running = true
        view.visibility = View.VISIBLE
        view.onResume()
        return "ok"
    }

    fun stop() {
        running = false
        try { view.onPause() } catch (_: Exception) {}
        view.visibility = View.GONE
        try { session?.pause() } catch (_: Exception) {}
    }

    fun onActivityPause() {
        if (!running) return
        try { view.onPause() } catch (_: Exception) {}
        try { session?.pause() } catch (_: Exception) {}
    }

    fun onActivityResume() {
        if (!running) return
        try {
            session?.resume()
            needGeometry = true
            view.onResume()
        } catch (e: Exception) {
            running = false
            view.visibility = View.GONE
            emit("Native.onArStatus(${JSONObject().put("status", "error:" + (e.message ?: "câmera indisponível"))})")
        }
    }

    fun close() {
        running = false
        try { session?.close() } catch (_: Exception) {}
        session = null
    }

    // ------------------------------------------------------------------ GL

    override fun onSurfaceCreated(gl: GL10?, config: EGLConfig?) {
        GLES20.glClearColor(0f, 0f, 0f, 1f)
        bg.create()
        textureSet = false
    }

    override fun onSurfaceChanged(gl: GL10?, width: Int, height: Int) {
        GLES20.glViewport(0, 0, width, height)
        vw = width
        vh = height
        needGeometry = true
    }

    @Suppress("DEPRECATION")
    override fun onDrawFrame(gl: GL10?) {
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT or GLES20.GL_DEPTH_BUFFER_BIT)
        val s = session ?: return
        if (!running) return
        try {
            if (!textureSet) {
                s.setCameraTextureName(bg.textureId)
                textureSet = true
            }
            if (needGeometry && vw > 0) {
                s.setDisplayGeometry(act.windowManager.defaultDisplay.rotation, vw, vh)
                needGeometry = false
            }
            val frame = s.update()
            bg.draw(frame)
            val cam = frame.camera
            val now = System.currentTimeMillis()
            if (now - lastEmit >= 200) {
                lastEmit = now
                val o = JSONObject().put("t", now).put("state", cam.trackingState.name)
                if (cam.trackingState == TrackingState.TRACKING) {
                    val p = cam.pose
                    o.put("x", p.tx().toDouble()).put("y", p.ty().toDouble()).put("z", p.tz().toDouble())
                } else {
                    o.put("reason", cam.trackingFailureReason.name)
                }
                emit("Native.onArPose($o)")
            }
        } catch (e: Throwable) {
            val now = System.currentTimeMillis()
            if (now - lastErr > 3000) {
                lastErr = now
                emit("Native.onArStatus(${JSONObject().put("status", "warn:" + (e.message ?: e.javaClass.simpleName))})")
            }
        }
    }
}

/** Desenha a imagem da câmera do ARCore numa textura externa (OES). */
private class CameraBackground {
    var textureId = -1
        private set
    private var program = 0
    private var aPos = 0
    private var aTex = 0
    private val quad: FloatBuffer = floatBuf(floatArrayOf(-1f, -1f, 1f, -1f, -1f, 1f, 1f, 1f))
    private val uv: FloatBuffer = floatBuf(FloatArray(8))

    fun create() {
        val t = IntArray(1)
        GLES20.glGenTextures(1, t, 0)
        textureId = t[0]
        val target = GLES11Ext.GL_TEXTURE_EXTERNAL_OES
        GLES20.glBindTexture(target, textureId)
        GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE)
        GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE)
        GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR)
        GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR)

        val vs = compile(GLES20.GL_VERTEX_SHADER, VS)
        val fs = compile(GLES20.GL_FRAGMENT_SHADER, FS)
        program = GLES20.glCreateProgram()
        GLES20.glAttachShader(program, vs)
        GLES20.glAttachShader(program, fs)
        GLES20.glLinkProgram(program)
        aPos = GLES20.glGetAttribLocation(program, "a_Position")
        aTex = GLES20.glGetAttribLocation(program, "a_TexCoord")
    }

    fun draw(frame: Frame) {
        if (frame.hasDisplayGeometryChanged()) {
            quad.position(0)
            uv.position(0)
            frame.transformCoordinates2d(
                Coordinates2d.OPENGL_NORMALIZED_DEVICE_COORDINATES, quad,
                Coordinates2d.TEXTURE_NORMALIZED, uv
            )
        }
        if (frame.timestamp == 0L) return
        quad.position(0)
        uv.position(0)
        GLES20.glDisable(GLES20.GL_DEPTH_TEST)
        GLES20.glDepthMask(false)
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textureId)
        GLES20.glUseProgram(program)
        GLES20.glVertexAttribPointer(aPos, 2, GLES20.GL_FLOAT, false, 0, quad)
        GLES20.glVertexAttribPointer(aTex, 2, GLES20.GL_FLOAT, false, 0, uv)
        GLES20.glEnableVertexAttribArray(aPos)
        GLES20.glEnableVertexAttribArray(aTex)
        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
        GLES20.glDisableVertexAttribArray(aPos)
        GLES20.glDisableVertexAttribArray(aTex)
        GLES20.glDepthMask(true)
        GLES20.glEnable(GLES20.GL_DEPTH_TEST)
    }

    private fun compile(type: Int, src: String): Int {
        val sh = GLES20.glCreateShader(type)
        GLES20.glShaderSource(sh, src)
        GLES20.glCompileShader(sh)
        return sh
    }

    companion object {
        private fun floatBuf(a: FloatArray): FloatBuffer =
            ByteBuffer.allocateDirect(a.size * 4).order(ByteOrder.nativeOrder()).asFloatBuffer().apply {
                put(a)
                position(0)
            }

        private const val VS = """
attribute vec4 a_Position;
attribute vec2 a_TexCoord;
varying vec2 v_TexCoord;
void main() {
  gl_Position = a_Position;
  v_TexCoord = a_TexCoord;
}"""

        private const val FS = """#extension GL_OES_EGL_image_external : require
precision mediump float;
varying vec2 v_TexCoord;
uniform samplerExternalOES sTexture;
void main() {
  gl_FragColor = texture2D(sTexture, v_TexCoord);
}"""
    }
}
