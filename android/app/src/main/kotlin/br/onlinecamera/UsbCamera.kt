package br.onlinecamera

import android.content.Context
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.os.Handler
import android.os.HandlerThread
import android.view.Surface
import com.serenegiant.usb.Size
import com.serenegiant.usb.USBMonitor
import com.serenegiant.usb.UVCCamera
import com.serenegiant.usb.UVCParam
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoFrame

sealed interface CameraState {
    data object None : CameraState
    data object NeedsPermission : CameraState
    data class Opening(val detail: String) : CameraState
    data class Running(val mode: CaptureMode) : CameraState
    data class Failed(val reason: String) : CameraState
}

/**
 * Câmera UVC. Entrega os quadros numa superfície do WebRTC, então a imagem vai da
 * câmera ao codificador sem cópias intermediárias em Kotlin.
 *
 * Tudo aqui roda na thread [handler]; os retornos também.
 */
class UsbCamera(
    private val context: Context,
    private val textures: SurfaceTextureHelper,
    private val prefs: Prefs,
    private val onState: (CameraState) -> Unit,
    private val onModes: (List<CaptureMode>) -> Unit,
    private val onFrame: (VideoFrame) -> Unit,
) {
    private val handler = Handler(HandlerThread("usb-camera").apply { start() }.looper)
    private val usb = context.getSystemService(Context.USB_SERVICE) as UsbManager
    private var monitor: USBMonitor? = null
    private var camera: UVCCamera? = null
    private var surface: Surface? = null
    private var block: USBMonitor.UsbControlBlock? = null
    private var asked: String? = null

    private class Attempt(val mode: CaptureMode, val quirks: Int)
    private var attempts = ArrayDeque<Attempt>()
    private var openQuirks = -1

    @Volatile private var frames = 0
    @Volatile private var accepting = false
    @Volatile private var lastFrameAt = 0L
    @Volatile var modes: List<CaptureMode> = emptyList()
        private set

    fun start() = handler.post {
        if (monitor != null) return@post
        textures.startListening { frame ->
            if (accepting) {
                frames++
                lastFrameAt = System.currentTimeMillis()
                onFrame(frame)
            }
        }
        monitor = USBMonitor(context, listener, handler).also { it.register() }
        if (videoDevices().isEmpty()) onState(CameraState.None)
    }

    fun stop() = handler.post {
        closeCamera()
        textures.stopListening()
        monitor?.unregister()
        monitor?.destroy()
        monitor = null
        block?.close(true)
        block = null
        asked = null
        onState(CameraState.None)
    }

    /** Pede permissão de novo ou recomeça a abertura com as preferências atuais. */
    fun retry() = handler.post {
        val m = monitor ?: return@post
        val current = block
        if (current != null && videoDevices().any { it.deviceName == current.deviceName }) {
            closeCamera()
            open(current)
        } else {
            closeCamera()
            val device = videoDevices().firstOrNull()
            if (device == null) onState(CameraState.None) else m.requestPermission(device)
        }
    }

    fun videoDevices(): List<UsbDevice> = usb.deviceList.values.filter { it.hasVideo() }

    private fun UsbDevice.hasVideo() =
        (0 until interfaceCount).any { getInterface(it).interfaceClass == UsbConstants.USB_CLASS_VIDEO }

    private val listener = object : USBMonitor.OnDeviceConnectListener {
        override fun onAttach(device: UsbDevice) {
            // Os avisos chegam repetidos; pedir permissão uma vez por conexão evita insistência.
            if (!device.hasVideo() || camera != null || asked == device.deviceName) return
            asked = device.deviceName
            Journal.add("USB: câmera conectada (${device.vendorId.toString(16)}:${device.productId.toString(16)})")
            onState(CameraState.NeedsPermission)
            monitor?.requestPermission(device)
        }

        override fun onDeviceOpen(device: UsbDevice, ctrlBlock: USBMonitor.UsbControlBlock, createNew: Boolean) {
            if (camera != null) return
            Journal.add("USB: permissão concedida")
            open(ctrlBlock)
        }

        override fun onCancel(device: UsbDevice?) {
            Journal.add("USB: permissão negada")
            onState(CameraState.NeedsPermission)
        }

        override fun onDeviceClose(device: UsbDevice?, ctrlBlock: USBMonitor.UsbControlBlock?) = Unit

        override fun onDetach(device: UsbDevice) {
            if (asked == device.deviceName) asked = null
            if (block != null && block?.deviceName != device.deviceName) return
            if (!device.hasVideo()) return
            Journal.add("USB: câmera desconectada")
            closeCamera()
            block?.close(true)
            block = null
            onState(CameraState.None)
        }

        override fun onError(device: UsbDevice?, e: USBMonitor.USBException) {
            Journal.add("USB: erro ao abrir: ${e.message}")
            asked = null
            // Só chegamos aqui com a permissão aceita. Se ainda assim o Android a nega, o que resta é o
            // bloqueio geral de câmera ou microfone (UsbUserPermissionManager.hasPermission).
            val blocked = device != null && !usb.hasPermission(device)
            Journal.add("USB: acesso após a permissão: ${if (blocked) "negado" else "liberado"}")
            onState(
                CameraState.Failed(
                    if (blocked) "O Android está bloqueando o acesso. Nas configurações rápidas, libere Acesso à câmera e Acesso ao microfone."
                    else "O Android não abriu a câmera. Desconecte o cabo e conecte de novo.",
                ),
            )
        }
    }

    private fun open(ctrl: USBMonitor.UsbControlBlock) {
        block = ctrl
        onState(CameraState.Opening("Lendo os modos de vídeo"))
        val quirks = UVCCamera.getRecommendedPlatformQuirks()
        val cam = connect(ctrl, quirks) ?: return
        modes = cam.supportedSizeList.flatMap { s ->
            (s.fpsList.orEmpty() + s.fps).filter { it > 0 }.distinct()
                .map { CaptureMode(s.type == UVCCamera.UVC_VS_FRAME_MJPEG, s.width, s.height, it) }
        }.distinct()
        onModes(modes)
        Journal.add("Modos utilizáveis: ${modes.joinToString { it.id }.ifEmpty { "nenhum" }}")
        if (modes.isEmpty()) {
            closeCamera()
            onState(CameraState.Failed("A câmera não oferece um formato que este app saiba ler. Envie o relatório."))
            return
        }
        val ranked = Modes.rank(modes, prefs.lines, prefs.mode).take(4)
        // Sem compressão, alguns celulares exigem recalcular a banda USB; em MJPEG isso não tem efeito.
        val other = if (quirks == 0) UVCCamera.UVC_QUIRK_FIX_BANDWIDTH else 0
        attempts = ArrayDeque(ranked.map { Attempt(it, quirks) } + ranked.filter { !it.mjpeg }.map { Attempt(it, other) })
        tryNext()
    }

    private fun connect(ctrl: USBMonitor.UsbControlBlock, quirks: Int): UVCCamera? {
        val cam = UVCCamera(UVCParam(null, quirks))
        val result = cam.open(ctrl)
        if (result != 0) {
            Journal.add("UVC: open falhou ($result)")
            runCatching { cam.destroy(true) }
            onState(
                CameraState.Failed(
                    if (result == UVCCamera.UVC_ERROR_BUSY) "Outro app está usando a câmera. Feche-o e tente de novo."
                    else "Não consegui abrir a câmera (código $result). Confira se ela está no modo Webcam.",
                ),
            )
            return null
        }
        openQuirks = quirks
        camera = cam
        return cam
    }

    private fun tryNext() {
        val next = attempts.removeFirstOrNull()
        if (next == null) {
            closeCamera()
            onState(CameraState.Failed("A câmera conectou, mas não enviou imagem. Envie o relatório."))
            return
        }
        onState(CameraState.Opening(next.mode.label))
        var cam = camera
        if (cam == null || openQuirks != next.quirks) {
            cam?.let { runCatching { it.destroy(true) } }
            camera = null
            cam = connect(block ?: return, next.quirks) ?: return
        }
        val m = next.mode
        try {
            val type = if (m.mjpeg) UVCCamera.UVC_VS_FRAME_MJPEG else UVCCamera.UVC_VS_FRAME_UNCOMPRESSED
            cam.setPreviewSize(Size(type, m.width, m.height, m.fps, listOf(m.fps)))
            textures.setTextureSize(m.width, m.height)
            surface = Surface(textures.surfaceTexture)
            cam.setPreviewDisplay(surface)
            frames = 0
            accepting = true
            cam.startPreview()
        } catch (e: Exception) {
            Journal.add("Modo ${m.id} recusado: ${e.message}")
            stopPreview()
            handler.postDelayed({ if (camera === cam) tryNext() }, 100)
            return
        }
        Journal.add("Tentando ${m.id} (ajuste ${next.quirks})")
        val started = System.currentTimeMillis()
        handler.postDelayed(object : Runnable {
            override fun run() {
                if (camera !== cam) return
                when {
                    frames >= 3 -> {
                        Journal.add("Imagem recebida em ${m.id}")
                        onState(CameraState.Running(m))
                        watch(cam, m)
                    }
                    System.currentTimeMillis() - started > START_TIMEOUT_MS -> {
                        Journal.add("Sem imagem em ${m.id} (quadros: $frames)")
                        stopPreview()
                        // A biblioteca pinta um quadro preto ao parar; a pausa evita contá-lo.
                        handler.postDelayed({ if (camera === cam) tryNext() }, 250)
                    }
                    else -> handler.postDelayed(this, 150)
                }
            }
        }, 150)
    }

    /** Reabre se a imagem parar com o cabo ainda conectado. */
    private fun watch(cam: UVCCamera, mode: CaptureMode) {
        handler.postDelayed({
            if (camera !== cam) return@postDelayed
            if (System.currentTimeMillis() - lastFrameAt > 6000) {
                Journal.add("A imagem parou em ${mode.id}; reabrindo")
                retry()
            } else {
                watch(cam, mode)
            }
        }, 2000)
    }

    private fun stopPreview() {
        accepting = false
        runCatching { camera?.stopPreview() }
        surface?.release()
        surface = null
    }

    private fun closeCamera() {
        attempts.clear()
        stopPreview()
        camera?.let { runCatching { it.destroy(true) } }
        camera = null
        openQuirks = -1
    }

    /** Descrição de tudo que está na porta USB, para diagnóstico. */
    fun describeUsb(): String = buildString {
        if (usb.deviceList.isEmpty()) return "Nenhum dispositivo USB conectado."
        for (d in usb.deviceList.values) {
            appendLine("- ${d.manufacturerName ?: "?"} ${d.productName ?: "?"} (${"%04x:%04x".format(d.vendorId, d.productId)}, classe ${d.deviceClass}/${d.deviceSubclass})")
            for (n in 0 until d.interfaceCount) d.getInterface(n).let { f ->
                appendLine("    interface ${f.id}.${f.alternateSetting}: classe ${f.interfaceClass}/${f.interfaceSubclass}, ${f.endpointCount} endpoints")
            }
            if (!usb.hasPermission(d)) {
                appendLine("    sem permissão para ler os formatos")
                continue
            }
            val raw = runCatching {
                usb.openDevice(d)?.let { c -> try { c.rawDescriptors } finally { c.close() } }
            }.getOrNull()
            val found = raw?.let(UsbDescriptors::parse).orEmpty()
            appendLine("    formatos anunciados: ${if (found.isEmpty()) "nenhum" else ""}")
            found.forEach { appendLine("      $it") }
        }
    }

    private companion object {
        /** A câmera leva alguns segundos para se reconfigurar a cada troca de modo. */
        const val START_TIMEOUT_MS = 10_000L
    }
}
