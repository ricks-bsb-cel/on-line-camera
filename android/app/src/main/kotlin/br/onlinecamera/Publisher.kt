package br.onlinecamera

import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.MediaRecorder
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONArray
import org.webrtc.*
import org.webrtc.audio.JavaAudioDeviceModule
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class LiveStats(val kbps: Int, val width: Int, val height: Int, val fps: Int, val codec: String)

/** WebRTC: prévia local, codificação e envio. */
class Publisher(private val context: Context) {
    val egl: EglBase = EglBase.create()
    val textures: SurfaceTextureHelper
    val videoTrack: VideoTrack
    private val factory: PeerConnectionFactory
    private val videoSource: VideoSource
    private val audioSource: AudioSource
    private val audioTrack: AudioTrack
    private val audioModule: JavaAudioDeviceModule

    val state = MutableStateFlow(PeerConnection.PeerConnectionState.CLOSED)
    private var pc: PeerConnection? = null
    private var lastBytes = 0L
    private var lastBytesAt = 0L

    init {
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions(),
        )
        audioModule = JavaAudioDeviceModule.builder(context)
            // Som ambiente, e não ligação: sem cortes de eco e ruído que abafariam a cena.
            .setAudioSource(MediaRecorder.AudioSource.CAMCORDER)
            .setUseHardwareAcousticEchoCanceler(false)
            .setUseHardwareNoiseSuppressor(false)
            .setAudioRecordErrorCallback(object : JavaAudioDeviceModule.AudioRecordErrorCallback {
                override fun onWebRtcAudioRecordInitError(e: String?) = Journal.add("Áudio: init: $e")
                override fun onWebRtcAudioRecordStartError(c: JavaAudioDeviceModule.AudioRecordStartErrorCode?, e: String?) =
                    Journal.add("Áudio: início: $c $e")
                override fun onWebRtcAudioRecordError(e: String?) = Journal.add("Áudio: $e")
            })
            .createAudioDeviceModule()
        factory = PeerConnectionFactory.builder()
            .setAudioDeviceModule(audioModule)
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, false))
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
            .createPeerConnectionFactory()
        textures = SurfaceTextureHelper.create("camera-textures", egl.eglBaseContext)
        videoSource = factory.createVideoSource(false)
        videoSource.capturerObserver.onCapturerStarted(true)
        videoTrack = factory.createVideoTrack("video", videoSource)
        audioSource = factory.createAudioSource(
            MediaConstraints().apply {
                for (k in listOf("googEchoCancellation", "googNoiseSuppression", "googHighpassFilter")) {
                    mandatory.add(MediaConstraints.KeyValuePair(k, "false"))
                }
            },
        )
        audioTrack = factory.createAudioTrack("audio", audioSource)
    }

    private val snapshot = java.util.concurrent.atomic.AtomicReference<((ByteArray) -> Unit)?>(null)
    private val drawing = java.util.concurrent.Executors.newSingleThreadExecutor()

    fun onFrame(frame: VideoFrame) {
        videoSource.capturerObserver.onFrameCaptured(frame)
        val want = snapshot.getAndSet(null) ?: return
        frame.retain()
        drawing.execute {
            runCatching { Snapshot.jpeg(frame) }.onFailure { Journal.add("Miniatura: ${it.message}") }.getOrNull()?.let(want)
            frame.release()
        }
    }

    /** Entrega o próximo quadro como uma imagem pequena. */
    fun snapshot(done: (ByteArray) -> Unit) = snapshot.set(done)

    fun setQuality(lines: Int) = videoSource.adaptOutputFormat(lines * 16 / 9, lines, 30)

    fun setMuted(muted: Boolean) {
        audioTrack.setEnabled(!muted)
    }

    private fun inputs() = context.getSystemService(AudioManager::class.java)
        .getDevices(AudioManager.GET_DEVICES_INPUTS).toList()

    fun usbMicrophone(): AudioDeviceInfo? =
        inputs().firstOrNull { it.type == AudioDeviceInfo.TYPE_USB_DEVICE || it.type == AudioDeviceInfo.TYPE_USB_HEADSET }

    /** Escolha explícita: com um microfone USB presente, o Android trocaria de entrada sozinho. */
    fun selectMicrophone(fromCamera: Boolean) {
        val phone = inputs().firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }
        val chosen = if (fromCamera) usbMicrophone() ?: phone else phone
        Journal.add("Áudio: usando ${if (chosen?.type == AudioDeviceInfo.TYPE_BUILTIN_MIC) "celular" else chosen?.productName ?: "padrão"}")
        audioModule.setPreferredInputDevice(chosen)
    }

    /** Prepara o envio e devolve a oferta com as faixas (mid e tipo). */
    suspend fun createOffer(iceServers: JSONArray, withAudio: Boolean): Pair<String, List<Pair<String, String>>> {
        close()
        state.value = PeerConnection.PeerConnectionState.NEW
        val config = PeerConnection.RTCConfiguration(parseIce(iceServers)).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }
        val peer = factory.createPeerConnection(config, Observer()) ?: error("O WebRTC não iniciou")
        pc = peer
        val sendOnly = RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY)
        val video = peer.addTransceiver(videoTrack, sendOnly)
        preferH264(video)
        if (withAudio) peer.addTransceiver(audioTrack, sendOnly)

        val offer = suspendCancellableCoroutine { c -> peer.createOffer(SdpResult(c), MediaConstraints()) }!!
        suspendCancellableCoroutine { c -> peer.setLocalDescription(SdpResult(c), offer) }
        return offer.description to peer.transceivers.map { it.mid to (if (it.sender.track()?.kind() == "audio") "audio" else "video") }
    }

    suspend fun acceptAnswer(sdp: String, lines: Int) {
        val peer = pc ?: error("Transmissão encerrada")
        suspendCancellableCoroutine { c ->
            peer.setRemoteDescription(SdpResult(c), SessionDescription(SessionDescription.Type.ANSWER, sdp))
        }
        peer.senders.firstOrNull { it.track()?.kind() == "video" }?.let { sender ->
            sender.parameters = sender.parameters.apply {
                encodings.forEach {
                    it.maxBitrateBps = if (lines >= 1080) 4_500_000 else 2_500_000
                    it.maxFramerate = 30
                }
            }
        }
    }

    /** H.264 toca em todo navegador e usa o codificador do aparelho; VP8 fica de reserva. */
    private fun preferH264(video: RtpTransceiver) {
        val all = factory.getRtpSenderCapabilities(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO).codecs
        fun named(n: String) = all.filter { it.name.equals(n, ignoreCase = true) }
        val h264 = named("H264").filter {
            // Perfil Baseline, em modo 1: o aceito por todos, inclusive iPhone.
            it.parameters["profile-level-id"].orEmpty().startsWith("42", true) && it.parameters["packetization-mode"] != "0"
        }
        if (h264.isEmpty()) Journal.add("Sem H.264 neste aparelho; usando VP8")
        val wanted = h264 + named("VP8") + named("rtx")
        if (wanted.isNotEmpty()) runCatching { video.setCodecPreferences(wanted) }
            .onFailure { Journal.add("Codecs: ${it.message}") }
    }

    suspend fun stats(): LiveStats? {
        val peer = pc ?: return null
        val report = suspendCancellableCoroutine { c -> peer.getStats { if (c.isActive) c.resume(it) } }
        val out = report.statsMap.values.firstOrNull { it.type == "outbound-rtp" && it.members["kind"] == "video" } ?: return null
        val bytes = (out.members["bytesSent"] as? Number)?.toLong() ?: 0
        val now = System.currentTimeMillis()
        val kbps = if (lastBytesAt == 0L || bytes < lastBytes) 0 else ((bytes - lastBytes) * 8 / (now - lastBytesAt).coerceAtLeast(1)).toInt()
        lastBytes = bytes
        lastBytesAt = now
        fun int(k: String) = (out.members[k] as? Number)?.toInt() ?: 0
        val codec = report.statsMap[out.members["codecId"]]?.members?.get("mimeType")?.toString()?.substringAfter('/') ?: "?"
        return LiveStats(kbps, int("frameWidth"), int("frameHeight"), int("framesPerSecond"), "$codec, ${out.members["encoderImplementation"] ?: "?"}")
    }

    fun close() {
        val old = pc ?: return
        pc = null
        lastBytes = 0
        lastBytesAt = 0
        old.dispose()
        state.value = PeerConnection.PeerConnectionState.CLOSED
    }

    private fun parseIce(list: JSONArray) = (0 until list.length()).mapNotNull { i ->
        val o = list.getJSONObject(i)
        val urls = when (val u = o.opt("urls")) {
            is JSONArray -> (0 until u.length()).map(u::getString)
            is String -> listOf(u)
            else -> emptyList()
        }
        if (urls.isEmpty()) return@mapNotNull null
        PeerConnection.IceServer.builder(urls)
            .setUsername(o.optString("username")).setPassword(o.optString("credential")).createIceServer()
    }

    private inner class Observer : PeerConnection.Observer {
        private val mine get() = pc
        override fun onConnectionChange(s: PeerConnection.PeerConnectionState) {
            if (mine == null) return
            Journal.add("WebRTC: $s")
            state.value = s
        }
        override fun onSignalingChange(s: PeerConnection.SignalingState?) = Unit
        override fun onIceConnectionChange(s: PeerConnection.IceConnectionState?) = Unit
        override fun onIceConnectionReceivingChange(b: Boolean) = Unit
        override fun onIceGatheringChange(s: PeerConnection.IceGatheringState?) = Unit
        override fun onIceCandidate(c: IceCandidate?) = Unit
        override fun onIceCandidatesRemoved(c: Array<out IceCandidate>?) = Unit
        override fun onAddStream(s: MediaStream?) = Unit
        override fun onRemoveStream(s: MediaStream?) = Unit
        override fun onDataChannel(d: DataChannel?) = Unit
        override fun onRenegotiationNeeded() = Unit
    }

    private class SdpResult(private val c: CancellableContinuation<SessionDescription?>) : SdpObserver {
        override fun onCreateSuccess(d: SessionDescription) { if (c.isActive) c.resume(d) }
        override fun onSetSuccess() { if (c.isActive) c.resume(null) }
        override fun onCreateFailure(e: String?) = fail(e)
        override fun onSetFailure(e: String?) = fail(e)
        private fun fail(e: String?) { if (c.isActive) c.resumeWithException(IllegalStateException("WebRTC: $e")) }
    }
}
