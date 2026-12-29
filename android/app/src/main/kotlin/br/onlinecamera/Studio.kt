package br.onlinecamera

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.WebSocket
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.PeerConnection.PeerConnectionState

data class Viewer(val id: String, val name: String)
data class ChatLine(val id: String, val name: String, val text: String, val owner: Boolean)

enum class Live { OFF, STARTING, ON, RECOVERING }

data class UiState(
    val configured: Boolean = false,
    val online: Boolean = false,
    val serverError: String? = null,
    val link: String? = null,
    val camera: CameraState = CameraState.None,
    val modes: List<CaptureMode> = emptyList(),
    val live: Live = Live.OFF,
    val muted: Boolean = false,
    val viewers: List<Viewer> = emptyList(),
    val chat: List<ChatLine> = emptyList(),
    val stats: LiveStats? = null,
    val notice: String? = null,
)

/** Coordena câmera, envio e servidor. Existe uma vez só e sobrevive à tela. Roda na thread principal. */
class Studio(private val context: Context) {
    // A chave nasce já salva, para não mudar depois de copiada para o Cloudflare.
    val prefs = Prefs(context).apply { if (key.isEmpty()) key = Prefs.newKey() }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val api = ServerApi(prefs)
    val publisher by lazy { Publisher(context).also { it.setQuality(prefs.lines) } }
    private val camera by lazy {
        UsbCamera(
            context, publisher.textures, prefs,
            onState = { s -> scope.launch { onCamera(s) } },
            onModes = { m -> scope.launch { ui.update { it.copy(modes = m) } } },
            onFrame = { publisher.onFrame(it) },
        )
    }

    private val ui = MutableStateFlow(UiState(configured = prefs.configured))
    val state = ui.asStateFlow()

    private var started = false
    private var socket: WebSocket? = null
    private var socketDelay = 1000L
    private var socketRetry: Job? = null
    private var liveJob: Job? = null
    private var iceServers = JSONArray()
    private var cameraLostAt = 0L
    private var network: Network? = null
    /** Incrementado para forçar uma nova conexão de vídeo. */
    private val restart = MutableStateFlow(0)

    private fun granted(p: String) = context.checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

    // ---------- Ciclo de vida ----------

    fun start() {
        if (started) return
        started = true
        if (granted(Manifest.permission.CAMERA)) camera.start()
        connect()
        context.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networks)
    }

    /** Chamado quando a tela fecha de vez. No ar, tudo continua pelo serviço. */
    fun stopIfIdle() {
        if (!started || ui.value.live != Live.OFF) return
        started = false
        context.getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networks)
        network = null
        camera.stop()
        disconnect()
    }

    private val networks = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(n: Network) {
            scope.launch {
                val changed = network != null && network != n
                network = n
                if (!changed || !started) return@launch
                Journal.add("Rede trocada")
                connect()
                restart.update { it + 1 }
            }
        }
    }

    fun onCameraPermission() {
        if (started) camera.start()
    }

    fun retryCamera() = camera.retry()

    private fun onCamera(s: CameraState) {
        val before = ui.value.camera
        ui.update { it.copy(camera = s) }
        if (before is CameraState.Running && s !is CameraState.Running) cameraLostAt = System.currentTimeMillis()
        // Sem quadros por um tempo, o servidor de vídeo descarta a faixa: é preciso publicar de novo.
        if (s is CameraState.Running && cameraLostAt > 0) {
            if (System.currentTimeMillis() - cameraLostAt > 8000) restart.update { it + 1 }
            cameraLostAt = 0
        }
    }

    fun settingsChanged(server: Boolean, video: Boolean) {
        ui.update { it.copy(configured = prefs.configured) }
        if (server) {
            pause()
            ui.update { it.copy(link = null, viewers = emptyList(), chat = emptyList()) }
            connect()
        }
        if (video) {
            publisher.setQuality(prefs.lines)
            camera.retry()
            if (ui.value.live != Live.OFF) restart.update { it + 1 }
        }
        publisher.selectMicrophone(prefs.cameraAudio)
    }

    // ---------- Servidor ----------

    private fun disconnect() {
        socketRetry?.cancel()
        val old = socket
        socket = null
        old?.close(1000, null)
        ui.update { it.copy(online = false) }
    }

    private fun connect() {
        disconnect()
        if (!prefs.configured) return
        lateinit var mine: WebSocket
        mine = api.open(
            onMessage = { m -> scope.launch { if (socket === mine) onMessage(m) } },
            onClosed = { e ->
                scope.launch {
                    if (socket !== mine) return@launch
                    socket = null
                    ui.update { it.copy(online = false, serverError = e?.message ?: "Sem conexão com o servidor. Tentando de novo.") }
                    socketRetry = launch {
                        // Chave errada ou servidor mal configurado não se resolve insistindo rápido.
                        delay(if (e != null) 20_000 else socketDelay)
                        socketDelay = (socketDelay * 2).coerceAtMost(15_000)
                        connect()
                    }
                }
            },
        )
        socket = mine
    }

    fun reconnect() {
        socketDelay = 1000
        ui.update { it.copy(serverError = null) }
        connect()
    }

    private fun onMessage(m: JSONObject) {
        when (m.optString("type")) {
            "hello" -> {
                socketDelay = 1000
                iceServers = m.optJSONArray("iceServers") ?: JSONArray()
                ui.update { it.copy(online = true, serverError = null, link = m.getString("link")) }
                // O app foi fechado no meio de uma transmissão: encerra a que ficou pendurada.
                if (m.optBoolean("live") && ui.value.live == Live.OFF) scope.launch { runCatching { api.post("pause") } }
            }
            "link" -> ui.update { it.copy(link = m.getString("link")) }
            "presence" -> {
                val list = m.getJSONArray("viewers")
                ui.update { s ->
                    s.copy(viewers = (0 until list.length()).map { i -> list.getJSONObject(i).let { Viewer(it.getString("id"), it.getString("name")) } })
                }
            }
            "chat" -> ui.update {
                it.copy(chat = (it.chat + ChatLine(m.getString("id"), m.getString("name"), m.getString("text"), m.optBoolean("owner"))).takeLast(300))
            }
            "notice" -> notice(m.getString("text"))
        }
    }

    fun say(text: String): Boolean {
        val clean = text.trim()
        if (clean.isEmpty()) return false
        val sent = socket?.takeIf { ui.value.online }?.send(JSONObject().put("type", "chat").put("text", clean).toString()) == true
        if (!sent) notice("Sem conexão. A mensagem não foi enviada.")
        return sent
    }

    fun revoke() = scope.launch {
        attempt("O link não foi revogado") {
            val res = api.post("revoke")
            ui.update { it.copy(link = res.getString("link"), chat = emptyList()) }
            notice("Link antigo cancelado. Todos foram desconectados.")
        }
    }

    fun kick(v: Viewer) = scope.launch {
        attempt("Não consegui remover ${v.name}") { api.post("kick", JSONObject().put("id", v.id)) }
    }

    private suspend fun attempt(failure: String, block: suspend () -> Unit) {
        try {
            block()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            notice("$failure: ${e.message}")
        }
    }

    fun notice(text: String?) = ui.update { it.copy(notice = text) }

    // ---------- Transmissão ----------

    fun goLive() {
        if (liveJob?.isActive == true) return
        ui.update { it.copy(live = Live.STARTING) }
        LiveService.start(context)
        liveJob = scope.launch { keepLive() }
    }

    fun pause() {
        val job = liveJob ?: return
        liveJob = null
        job.cancel()
        publisher.close()
        ui.update { it.copy(live = Live.OFF, stats = null) }
        LiveService.stop(context)
        scope.launch { attempt("Os espectadores podem demorar a ver a pausa") { api.post("pause") } }
    }

    fun setMuted(muted: Boolean) {
        publisher.setMuted(muted)
        ui.update { it.copy(muted = muted) }
    }

    /** Mantém a transmissão no ar até ser cancelada, refazendo a conexão quando ela cai. */
    private suspend fun keepLive() {
        var wait = 1000L
        while (true) {
            val round = restart.value
            try {
                val audio = granted(Manifest.permission.RECORD_AUDIO)
                publisher.selectMicrophone(prefs.cameraAudio)
                val (offer, tracks) = publisher.createOffer(iceServers, audio)
                val (session, answer) = api.publish(offer, tracks)
                publisher.acceptAnswer(answer, prefs.lines)
                withTimeout(20_000) { publisher.state.first { it == PeerConnectionState.CONNECTED } }
                api.post("live", JSONObject().put("sessionId", session))
                Journal.add("No ar")
                wait = 1000
                ui.update { it.copy(live = Live.ON) }
                watchLive(round)
                Journal.add("Refazendo a conexão de vídeo")
            } catch (e: CancellationException) {
                // withTimeout também lança CancellationException; só a nossa parada encerra o laço.
                if (liveJob?.isActive != true || e !is kotlinx.coroutines.TimeoutCancellationException) throw e
                Journal.add("O vídeo não conectou em 20 s")
                notice("O vídeo não conectou. Tentando de novo.")
            } catch (e: Exception) {
                Journal.add("Transmissão: ${e.message}")
                notice(if (e is ServerException) e.message else "Falha na conexão. Tentando de novo.")
            }
            publisher.close()
            ui.update { it.copy(live = if (it.live == Live.STARTING) Live.STARTING else Live.RECOVERING, stats = null) }
            if (restart.value == round) {
                withTimeoutOrNull(wait) { restart.first { it != round } }
                wait = (wait * 2).coerceAtMost(10_000)
            }
        }
    }

    /** Retorna quando a conexão se perde ou alguém pede para refazê-la. */
    private suspend fun watchLive(round: Int) {
        var bad = 0
        while (restart.value == round) {
            delay(1000)
            when (publisher.state.value) {
                PeerConnectionState.CONNECTED -> bad = 0
                PeerConnectionState.FAILED, PeerConnectionState.CLOSED -> return
                else -> if (++bad >= 6) return
            }
            publisher.stats()?.let { s -> ui.update { it.copy(stats = s) } }
        }
    }

    // ---------- Diagnóstico ----------

    fun report(): String = buildString {
        val s = ui.value
        appendLine("On-line Camera ${BuildConfig.VERSION_NAME}")
        appendLine("${Build.MANUFACTURER} ${Build.MODEL}, Android ${Build.VERSION.RELEASE} (${Build.VERSION.SDK_INT}), ${Build.HARDWARE}")
        fun yes(b: Boolean) = if (b) "sim" else "não"
        val policy = context.getSystemService(android.app.admin.DevicePolicyManager::class.java)
        appendLine("Permissões: câmera ${yes(granted(Manifest.permission.CAMERA))}, microfone ${yes(granted(Manifest.permission.RECORD_AUDIO))}")
        appendLine("Câmera desativada por política: ${runCatching { yes(policy.getCameraDisabled(null)) }.getOrDefault("?")}")
        appendLine("Câmera: ${s.camera}")
        appendLine("Transmissão: ${s.live} ${s.stats ?: ""}")
        appendLine("Servidor: ${if (s.online) "conectado" else s.serverError ?: "desconectado"}")
        appendLine("Áudio USB: ${publisher.usbMicrophone()?.productName ?: "não encontrado"}")
        appendLine("\n== USB ==\n${camera.describeUsb()}")
        appendLine("\n== Modos utilizáveis ==\n${s.modes.joinToString("\n") { it.label }.ifEmpty { "nenhum" }}")
        appendLine("\n== Registro ==\n${Journal.dump()}")
        appendLine("\n== Biblioteca USB ==\n${nativeLog()}")
        context.getSharedPreferences("crash", Context.MODE_PRIVATE).getString("last", null)?.let {
            appendLine("\n== Última falha ==\n$it")
        }
    }

    /** Mensagens das bibliotecas nativas deste app (o Android só entrega as do próprio processo). */
    private fun nativeLog(): String = runCatching {
        val p = ProcessBuilder("logcat", "-d", "-t", "1500", "-v", "time").redirectErrorStream(true).start()
        p.inputStream.bufferedReader().useLines { all ->
            all.filter { l -> listOf("libuvc", "UVC", "libusb", "stream.c", "bulk").any { it in l } }.toList().takeLast(50).joinToString("\n")
        }
    }.getOrElse { "indisponível: ${it.message}" }.ifEmpty { "sem mensagens" }
}
