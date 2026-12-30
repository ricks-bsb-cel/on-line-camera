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
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.WebSocket
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.PeerConnection.PeerConnectionState
import java.util.UUID

data class Viewer(val id: String, val name: String)

/** SLEEPING: iniciada, mas com a câmera fechada até alguém entrar. */
enum class Live { OFF, STARTING, ON, RECOVERING, SLEEPING }

data class UiState(
    val configured: Boolean = false,
    val online: Boolean = false,
    val serverError: String? = null,
    val link: String? = null,
    val camera: CameraState = CameraState.None,
    val phone: Boolean = false,
    val modes: List<CaptureMode> = emptyList(),
    val live: Live = Live.OFF,
    val muted: Boolean = false,
    val viewers: List<Viewer> = emptyList(),
    /** Quantos navegadores recebem o aviso de início. */
    val alerts: Int = 0,
    val hearts: Int = 0,
    /** Falso quando o administrador desliga o chat. */
    val chatOn: Boolean = true,
    val remote: Boolean = false,
    val restPhone: Boolean = true,
    val restUsb: Boolean = false,
    /** Versão mais nova que a instalada, quando existe. */
    val update: String? = null,
    val chat: List<Entry> = emptyList(),
    val stats: LiveStats? = null,
    val notice: String? = null,
) {
    val mayRest get() = if (phone) restPhone else restUsb
}

/** Coordena câmera, envio e servidor. Existe uma vez só e sobrevive à tela. Roda na thread principal. */
class Studio(private val context: Context) {
    // A chave nasce com a instalação e identifica este celular no servidor.
    val prefs = Prefs(context).apply { if (key.isEmpty()) key = Prefs.newKey() }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val api = ServerApi(prefs)
    val publisher by lazy { Publisher(context).also { it.setQuality(prefs.lines); it.setMuted(prefs.muted) } }
    private val camera by lazy {
        UsbCamera(
            context, publisher.textures, prefs,
            onState = { s -> scope.launch { if (!prefs.phoneCamera) onCamera(s) } },
            onModes = { m -> scope.launch { ui.update { it.copy(modes = m) } } },
            onFrame = { publisher.onFrame(it) },
        )
    }

    private val phone by lazy {
        PhoneCamera(
            context, publisher.egl.eglBaseContext, prefs,
            onState = { s -> scope.launch { if (prefs.phoneCamera) onCamera(s) } },
            onFrame = { publisher.onFrame(it) },
        )
    }

    private val ui = MutableStateFlow(UiState(configured = prefs.configured, phone = prefs.phoneCamera, muted = prefs.muted, remote = prefs.remote, restPhone = prefs.restPhone, restUsb = prefs.restUsb))
    val state = ui.asStateFlow()

    // Fila única: grava na ordem dos acontecimentos, sem travar a tela.
    private val disk = Dispatchers.IO.limitedParallelism(1)
    private val history = History(context)
    private var onAirSince = 0L
    private val audience = LinkedHashSet<String>()

    init {
        scope.launch {
            val old = withContext(disk) { runCatching { history.last(MAX_ENTRIES) }.onFailure { Journal.add("Histórico: ${it.message}") }.getOrDefault(emptyList()) }
            ui.update { it.copy(chat = old + it.chat) }
            // O app foi encerrado no meio de uma transmissão: o fim exato não é conhecido.
            val lastLive = old.lastOrNull { it.kind == Kind.START || it.kind == Kind.END }
            if (lastLive?.kind == Kind.START && onAirSince == 0L) {
                record(Kind.INFO, "A transmissão anterior foi interrompida: o app fechou.")
            }
        }
    }

    private fun record(kind: Kind, text: String, name: String = "", id: String = UUID.randomUUID().toString(), at: Long = System.currentTimeMillis()) {
        val e = Entry(id, at, kind, name, text)
        ui.update { s -> if (s.chat.any { it.id == id }) s else s.copy(chat = (s.chat + e).takeLast(MAX_ENTRIES)) }
        scope.launch(disk) { runCatching { history.add(e) }.onFailure { Journal.add("Histórico: ${it.message}") } }
    }

    fun clearHistory() {
        ui.update { it.copy(chat = emptyList()) }
        scope.launch(disk) { runCatching { history.clear() } }
        notice("Histórico apagado.")
    }

    private fun markStart() {
        if (onAirSince > 0) return
        onAirSince = System.currentTimeMillis()
        audience.clear()
        ui.update { it.copy(hearts = 0) }
        audience += ui.value.viewers.map { it.name }
        record(Kind.START, "Transmissão iniciada")
    }

    private fun markEnd() {
        if (onAirSince == 0L) return
        record(Kind.END, Timeline.summary(System.currentTimeMillis() - onAirSince, audience, ui.value.hearts))
        onAirSince = 0
    }

    private var started = false
    private var socket: WebSocket? = null
    private var socketDelay = 1000L
    private var socketRetry: Job? = null
    private var registering: Job? = null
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
        startCamera()
        connect()
        context.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networks)
        context.registerReceiver(power, android.content.IntentFilter(android.content.Intent.ACTION_BATTERY_CHANGED))
    }

    /** Chamado quando a tela fecha de vez. No ar, tudo continua pelo serviço. */
    fun stopIfIdle() {
        if (!started || ui.value.live != Live.OFF || prefs.remote) return
        started = false
        context.getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networks)
        context.unregisterReceiver(power)
        network = null
        if (prefs.phoneCamera) phone.stop() else camera.stop()
        disconnect()
    }

    private fun startCamera() {
        if (!started || !granted(Manifest.permission.CAMERA) || ui.value.live == Live.SLEEPING) return
        if (prefs.phoneCamera) phone.start() else camera.start()
    }

    /** Fora do ar, a câmera do celular só fica aberta com o app na tela. */
    fun visible(yes: Boolean) {
        onScreen = yes
        if (yes) checkUpdate()
        // Só com o app na tela o Android deixa entrar em espera.
        if (yes && prefs.remote) LiveService.start(context)
        tellRemote()
        if (!prefs.phoneCamera) return
        if (yes) startCamera() else if (ui.value.live == Live.OFF) phone.stop()
    }

    /** Troca entre a câmera USB e a do celular, inclusive no ar. */
    fun usePhone(yes: Boolean) {
        if (yes == prefs.phoneCamera) return
        if (yes) camera.stop() else phone.stop()
        prefs.phoneCamera = yes
        Journal.add("Fonte: ${if (yes) "celular" else "USB"}")
        onCamera(CameraState.None)
        ui.update { it.copy(phone = yes) }
        startCamera()
        chooseMicrophone()
        // O serviço precisa declarar o uso da câmera do celular enquanto a tela está aberta.
        if (ui.value.live != Live.OFF) LiveService.start(context)
    }

    // ---------- Controle de longe ----------

    private var onScreen = false
    private var remoteStart: Job? = null

    fun setRemote(yes: Boolean) {
        if (yes == prefs.remote) return
        prefs.remote = yes
        if (!yes) remoteStart?.cancel()
        refreshService()
        tellRemote()
        ui.update { it.copy(remote = yes) }
    }

    fun serviceChanged() = tellRemote()

    private fun refreshService() {
        if (ui.value.live != Live.OFF || prefs.remote) LiveService.start(context) else LiveService.stop(context)
    }

    /** Conta ao servidor se o administrador pode ligar a transmissão agora. */
    private fun tellRemote() {
        val ready = prefs.remote && granted(Manifest.permission.CAMERA) && (onScreen || LiveService.active)
        val mic = granted(Manifest.permission.RECORD_AUDIO)
        if (ui.value.online) socket?.send(
            JSONObject().put("type", "remote").put("start", ready).put("thumb", true)
                .put("sound", mic && !prefs.muted).put("canSound", mic && maySound()).toString(),
        )
    }

    /** Cortar o som é sempre permitido; abrir, só com a autorização do dono ou para desfazer o próprio corte. */
    private fun maySound() = !prefs.muted || prefs.remote || prefs.mutedByAdmin

    private fun onSound(on: Boolean) {
        if (on == !prefs.muted || (on && !maySound())) return tellRemote()
        setMuted(!on, byAdmin = true)
        record(Kind.INFO, "O administrador ${if (on) "ligou" else "desligou"} o som")
        if (on && !onScreen && ui.value.live != Live.OFF && ui.value.live != Live.SLEEPING) LiveService.warnLive(context, "O administrador ligou o som.")
    }

    private var checkedAt = 0L

    private fun checkUpdate() {
        val now = android.os.SystemClock.elapsedRealtime()
        if (!prefs.configured || (checkedAt > 0 && now - checkedAt < UPDATE_EVERY_MS)) return
        checkedAt = now
        scope.launch {
            runCatching { api.latest() }
                .onSuccess { v -> ui.update { it.copy(update = v?.takeIf { isNewer(it, BuildConfig.VERSION_NAME) }) } }
                // Sem rede: tenta de novo na próxima conexão.
                .onFailure { checkedAt = 0 }
        }
    }

    private var battery: Pair<Int, Boolean>? = null

    private val power = object : android.content.BroadcastReceiver() {
        override fun onReceive(c: Context, i: android.content.Intent) {
            val level = i.getIntExtra(android.os.BatteryManager.EXTRA_LEVEL, -1)
            val max = i.getIntExtra(android.os.BatteryManager.EXTRA_SCALE, 100)
            if (level < 0 || max <= 0) return
            val now = (level * 100 / max) to (i.getIntExtra(android.os.BatteryManager.EXTRA_PLUGGED, 0) != 0)
            if (now == battery) return
            battery = now
            tellBattery()
        }
    }

    private fun tellBattery() {
        val (level, plugged) = battery ?: return
        if (ui.value.online) socket?.send(JSONObject().put("type", "battery").put("level", level).put("charging", plugged).toString())
    }

    /** Miniatura pedida pelo painel. Só existe imagem enquanto este celular transmite. */
    private fun onSnap() {
        if (ui.value.live != Live.ON) return
        publisher.snapshot { jpeg ->
            val data = android.util.Base64.encodeToString(jpeg, android.util.Base64.NO_WRAP)
            scope.launch { socket?.send(JSONObject().put("type", "thumb").put("jpeg", data).toString()) }
        }
    }

    fun setRest(phone: Boolean, yes: Boolean) {
        if (phone) prefs.restPhone = yes else prefs.restUsb = yes
        ui.update { if (phone) it.copy(restPhone = yes) else it.copy(restUsb = yes) }
    }

    private fun onCommand(on: Boolean) {
        remoteStart?.cancel()
        if (!on) {
            if (ui.value.live == Live.OFF) return
            record(Kind.INFO, "O administrador parou a transmissão")
            return pause()
        }
        if (!prefs.remote || ui.value.live != Live.OFF) return
        remoteStart = scope.launch {
            startCamera()
            val ready = withTimeoutOrNull(20_000) { ui.first { it.camera is CameraState.Running } }
            if (ready == null) {
                record(Kind.INFO, "O administrador tentou ligar a transmissão, mas a câmera não abriu")
                return@launch restCamera()
            }
            record(Kind.INFO, "O administrador ligou a transmissão")
            LiveService.warnLive(context, "O administrador ligou a transmissão.")
            goLive()
        }
    }

    /** Fora do ar e fora da tela, a câmera do celular fica fechada. */
    private fun restCamera() {
        if (prefs.phoneCamera && !onScreen && ui.value.live == Live.OFF) phone.stop()
    }

    fun flipCamera() {
        prefs.frontCamera = !prefs.frontCamera
        phone.restart()
    }

    private fun chooseMicrophone() = publisher.selectMicrophone(prefs.cameraAudio && !prefs.phoneCamera)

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
        startCamera()
        tellRemote()
    }

    /** Liberado no meio da transmissão, o microfone só entra refazendo a conexão. */
    fun onMicrophonePermission() {
        tellRemote()
        if (ui.value.live != Live.OFF) restart.update { it + 1 }
    }

    fun retryCamera() {
        if (prefs.phoneCamera) phone.restart() else camera.retry()
    }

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

    /** Primeira abertura: com o nome dado, o celular se cadastra e recebe o link. */
    fun setUp(name: String, server: String?) {
        if (server != null) prefs.server = server
        prefs.name = name
        ui.update { it.copy(configured = prefs.configured) }
        reconnect()
    }

    fun settingsChanged(server: Boolean, video: Boolean, name: Boolean) {
        ui.update { it.copy(configured = prefs.configured) }
        if (name && !server) connect()
        if (server) {
            pause()
            ui.update { it.copy(link = null, viewers = emptyList()) }
            connect()
        }
        if (video) {
            publisher.setQuality(prefs.lines)
            retryCamera()
            if (ui.value.live != Live.OFF) restart.update { it + 1 }
        }
        chooseMicrophone()
    }

    // ---------- Servidor ----------

    private fun disconnect() {
        socketRetry?.cancel()
        registering?.cancel()
        val old = socket
        socket = null
        old?.close(1000, null)
        ui.update { it.copy(online = false) }
    }

    private fun connect() {
        disconnect()
        if (!prefs.configured) return
        if (prefs.registered != prefs.identity) return register()
        lateinit var mine: WebSocket
        mine = api.open(
            battery,
            onMessage = { m -> scope.launch { if (socket === mine) onMessage(m) } },
            onClosed = { e ->
                scope.launch {
                    if (socket !== mine) return@launch
                    socket = null
                    // O servidor não conhece este celular: refaz o cadastro na próxima tentativa.
                    if (e?.status == 401) prefs.registered = ""
                    retryLater(e)
                }
            },
        )
        socket = mine
    }

    private fun retryLater(e: ServerException?) {
        // Desativada pelo administrador: não adianta continuar no ar.
        if (e?.status == 403 && ui.value.live != Live.OFF) pause()
        ui.update { it.copy(online = false, serverError = e?.message ?: "Sem conexão com o servidor. Tentando de novo.") }
        socketRetry = scope.launch {
            // Recusa do servidor não se resolve insistindo rápido.
            delay(if (e != null) 20_000 else socketDelay)
            socketDelay = (socketDelay * 2).coerceAtMost(15_000)
            connect()
        }
    }

    private fun register() {
        val identity = prefs.identity
        registering = scope.launch {
            try {
                api.post("register", JSONObject().put("name", prefs.name).put("code", BuildConfig.INSTALL_CODE))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Journal.add("Cadastro: ${e.message}")
                return@launch retryLater(e as? ServerException)
            }
            Journal.add("Celular cadastrado")
            prefs.registered = identity
            registering = null
            connect()
        }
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
                ui.update { it.copy(online = true, serverError = null, link = m.getString("link"), chatOn = m.optBoolean("chat", true)) }
                tellRemote()
                tellBattery()
                checkUpdate()
                // O app foi fechado no meio de uma transmissão: encerra a que ficou pendurada.
                val known = m.optBoolean("live") || m.optBoolean("sleeping")
                // Ficou sem rede enquanto hibernava e o servidor deu a transmissão por encerrada.
                if (ui.value.live == Live.SLEEPING && !known) scope.launch { runCatching { api.post("sleep") } }
                if (known && ui.value.live == Live.OFF) scope.launch { runCatching { api.post("pause") } }
            }
            "link" -> {
                ui.update { it.copy(link = m.getString("link")) }
                if (m.optBoolean("byAdmin")) record(Kind.INFO, "O administrador trocou o link")
            }
            "presence" -> {
                val list = m.getJSONArray("viewers")
                ui.update { s ->
                    s.copy(viewers = (0 until list.length()).map { i -> list.getJSONObject(i).let { Viewer(it.getString("id"), it.getString("name")) } }, alerts = m.optInt("alerts"))
                }
                if (onAirSince > 0) audience += ui.value.viewers.map { it.name }
            }
            "chat" -> {
                val mine = m.optBoolean("owner")
                record(if (mine) Kind.SENT else Kind.RECEIVED, m.getString("text"), if (mine) "" else m.getString("name"), m.getString("id"))
            }
            "heart" -> if (onAirSince > 0) ui.update { it.copy(hearts = it.hearts + 1) }
            "snap" -> onSnap()
            "sound" -> onSound(m.optBoolean("on"))
            "chat_on" -> ui.update { it.copy(chatOn = m.optBoolean("on", true)) }
            "command" -> onCommand(m.optBoolean("live"))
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
            ui.update { it.copy(link = res.getString("link")) }
            record(Kind.INFO, "Link cancelado e trocado por um novo")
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
        markEnd()
        val slept = ui.value.live == Live.SLEEPING
        ui.update { it.copy(live = Live.OFF, stats = null) }
        LiveService.clearWarning(context)
        refreshService()
        restCamera()
        if (slept && (onScreen || !prefs.phoneCamera)) startCamera()
        scope.launch { attempt("Os espectadores podem demorar a ver a pausa") { api.post("pause") } }
    }

    /** Vale antes e durante a transmissão, e fica lembrado para a próxima. */
    fun setMuted(muted: Boolean, byAdmin: Boolean = false) {
        prefs.muted = muted
        prefs.mutedByAdmin = muted && byAdmin
        publisher.setMuted(muted)
        ui.update { it.copy(muted = muted) }
        tellRemote()
    }

    /** Mantém a transmissão no ar até ser cancelada, refazendo a conexão quando ela cai. */
    private suspend fun keepLive() {
        var wait = 1000L
        while (true) {
            val round = restart.value
            try {
                val audio = granted(Manifest.permission.RECORD_AUDIO)
                chooseMicrophone()
                val (offer, tracks) = publisher.createOffer(iceServers, audio)
                val (session, answer) = api.publish(offer, tracks)
                publisher.acceptAnswer(answer, prefs.lines)
                withTimeout(20_000) { publisher.state.first { it == PeerConnectionState.CONNECTED } }
                api.post("live", JSONObject().put("sessionId", session))
                Journal.add("No ar")
                wait = 1000
                markStart()
                ui.update { it.copy(live = Live.ON) }
                if (watchLive(round)) {
                    rest()
                    continue
                }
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

    /** Retorna quando a conexão se perde ou alguém pede para refazê-la (falso), ou quando é hora de hibernar (verdadeiro). */
    private suspend fun watchLive(round: Int): Boolean {
        var bad = 0
        var alone = 0
        while (restart.value == round) {
            delay(1000)
            when (publisher.state.value) {
                PeerConnectionState.CONNECTED -> bad = 0
                PeerConnectionState.FAILED, PeerConnectionState.CLOSED -> return false
                else -> if (++bad >= 6) return false
            }
            // Sem conexão com o servidor não dá para saber se há alguém.
            alone = if (ui.value.run { online && mayRest && viewers.isEmpty() }) alone + 1 else 0
            if (alone >= REST_AFTER_S) {
                // O servidor recusa se alguém entrou neste instante.
                if (runCatching { api.post("sleep") }.onFailure { if (it is CancellationException) throw it }.isSuccess) return true
                alone = 0
            }
            publisher.stats()?.let { s -> ui.update { it.copy(stats = s) } }
        }
        return false
    }

    /** Fecha a câmera e o envio até alguém entrar; retorna com a câmera aberta. */
    private suspend fun rest() {
        var told = false
        while (true) {
            Journal.add("Câmera fechada: ninguém assistindo")
            publisher.close()
            ui.update { it.copy(live = Live.SLEEPING, stats = null) }
            if (prefs.phoneCamera) phone.stop() else camera.stop()
            onCamera(CameraState.None)
            cameraLostAt = 0
            LiveService.clearWarning(context)
            LiveService.start(context)

            ui.first { it.viewers.isNotEmpty() || !it.mayRest }
            Journal.add("Acordando")
            ui.update { it.copy(live = Live.STARTING) }
            LiveService.start(context)
            startCamera()
            val done = withTimeoutOrNull(30_000) { ui.first { it.camera is CameraState.Running } }
                ?: run {
                    if (!told) record(Kind.INFO, "Alguém entrou, mas a câmera não abriu")
                    told = true
                    ui.first { it.camera is CameraState.Running || (it.viewers.isEmpty() && it.mayRest) }
                }
            if (done.camera !is CameraState.Running) continue
            if (!onScreen) LiveService.warnLive(context, "Alguém entrou para assistir.")
            return
        }
    }

    private companion object {
        const val MAX_ENTRIES = 2000
        const val REST_AFTER_S = 60
        const val UPDATE_EVERY_MS = 3_600_000L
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
        appendLine("Câmera (${if (s.phone) "celular" else "USB"}): ${s.camera}")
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
