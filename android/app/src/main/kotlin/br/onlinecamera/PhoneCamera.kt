package br.onlinecamera

import android.content.Context
import android.graphics.Matrix
import android.os.Handler
import android.os.HandlerThread
import org.webrtc.Camera2Capturer
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraVideoCapturer
import org.webrtc.CapturerObserver
import org.webrtc.EglBase
import org.webrtc.SurfaceTextureHelper
import org.webrtc.TextureBufferImpl
import org.webrtc.VideoFrame

/** Câmera do próprio celular, para transmitir sem a Osmo. Tudo roda na thread [handler]. */
class PhoneCamera(
    private val context: Context,
    private val egl: EglBase.Context,
    private val prefs: Prefs,
    private val onState: (CameraState) -> Unit,
    private val onFrame: (VideoFrame) -> Unit,
) {
    private val handler = Handler(HandlerThread("phone-camera").apply { start() }.looper)
    private val textures by lazy { SurfaceTextureHelper.create("phone-textures", egl) }
    private var capturer: CameraVideoCapturer? = null
    private var wanted = false

    fun start() = handler.post {
        wanted = true
        if (capturer == null) open()
    }

    fun stop() = handler.post {
        wanted = false
        close()
        onState(CameraState.None)
    }

    /** Reabre com as preferências atuais (câmera frontal ou traseira, qualidade). */
    fun restart() = handler.post {
        if (!wanted) return@post
        close()
        open()
    }

    private fun open() {
        onState(CameraState.Opening("Câmera do celular"))
        val list = Camera2Enumerator(context)
        val names = list.deviceNames
        val name = names.firstOrNull { if (prefs.frontCamera) list.isFrontFacing(it) else list.isBackFacing(it) }
            ?: names.firstOrNull()
        if (name == null) return onState(CameraState.Failed("Este aparelho não informou nenhuma câmera."))
        val (w, h) = if (prefs.lines >= 1080) 1920 to 1080 else 1280 to 720
        val events = Events(CaptureMode(false, w, h, 30))
        val cam = Camera2Capturer(context, name, events)
        events.cam = cam
        capturer = cam
        try {
            cam.initialize(textures, context, observer)
            cam.startCapture(w, h, 30)
        } catch (e: Exception) {
            events.failed("${e.message}", "O Android não abriu a câmera do celular.")
        }
    }

    private fun close() {
        val old = capturer ?: return
        capturer = null
        runCatching { old.stopCapture() }
        old.dispose()
    }

    private val observer = object : CapturerObserver {
        override fun onCapturerStarted(ok: Boolean) = Unit
        override fun onCapturerStopped() = Unit

        /**
         * Gira a imagem aqui. O giro que o WebRTC enviaria à parte depende de o servidor de
         * vídeo repassá-lo; sem isso, o espectador veria a cena deitada.
         */
        override fun onFrameCaptured(frame: VideoFrame) {
            val buffer = frame.buffer
            if (frame.rotation == 0 || buffer !is TextureBufferImpl) return onFrame(frame)
            val turn = Matrix().apply {
                preTranslate(0.5f, 0.5f)
                preRotate(frame.rotation.toFloat())
                preTranslate(-0.5f, -0.5f)
            }
            val upright = VideoFrame(
                buffer.applyTransformMatrix(turn, frame.rotatedWidth, frame.rotatedHeight), 0, frame.timestampNs,
            )
            onFrame(upright)
            upright.release()
        }
    }

    private inner class Events(private val mode: CaptureMode) : CameraVideoCapturer.CameraEventsHandler {
        var cam: CameraVideoCapturer? = null

        private fun ifCurrent(block: () -> Unit) = handler.post { if (cam != null && cam === capturer) block() }

        fun failed(log: String, text: String) {
            ifCurrent {
                Journal.add("Câmera do celular: $log")
                close()
                onState(CameraState.Failed(text))
                handler.postDelayed({ if (wanted && capturer == null) open() }, 4000)
            }
        }

        override fun onFirstFrameAvailable() {
            ifCurrent {
                Journal.add("Câmera do celular: imagem recebida")
                onState(CameraState.Running(mode))
            }
        }
        override fun onCameraError(e: String?) = failed("erro: $e", "O Android não abriu a câmera do celular. Tentando de novo.")
        override fun onCameraDisconnected() = failed("desconectada", "Outro app está usando a câmera. Tentando de novo.")
        override fun onCameraFreezed(e: String?) = failed("parou: $e", "A imagem da câmera parou. Reabrindo.")
        override fun onCameraOpening(name: String?) = Unit
        override fun onCameraClosed() = Unit
    }
}
