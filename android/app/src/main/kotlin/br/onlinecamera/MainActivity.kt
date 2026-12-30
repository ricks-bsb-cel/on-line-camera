package br.onlinecamera

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color as AndroidColor
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.webrtc.RendererCommon
import kotlinx.coroutines.launch
import org.webrtc.SurfaceViewRenderer
import java.time.LocalDate

internal val Bg = Color(0xFF10141A)
internal val Panel = Color(0xFF181E26)
internal val Ink = Color(0xFFEEF1F4)
internal val Muted = Color(0xFFA3AFBC)
internal val LiveRed = Color(0xFFFF5A3C)
internal val Action = Color(0xFFF2C14E)
private val OnAction = Color(0xFF1C1605)

class MainActivity : ComponentActivity() {
    private val studio get() = App.studio

    private var micAllowed by mutableStateOf(false)

    private val permissions = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { r ->
        if (r[Manifest.permission.RECORD_AUDIO] == true && !micAllowed) {
            micAllowed = true
            studio.onMicrophonePermission()
        } else if (r[Manifest.permission.RECORD_AUDIO] == false) {
            studio.notice("Sem a permissão de microfone, a transmissão vai sem som. Libere em Configurações > Apps.")
        }
        if (r[Manifest.permission.CAMERA] == true) studio.onCameraPermission()
        else if (r.containsKey(Manifest.permission.CAMERA)) {
            studio.notice("Sem a permissão de câmera, o Android não deixa usar nenhuma câmera. Libere em Configurações > Apps.")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        val bars = SystemBarStyle.dark(AndroidColor.TRANSPARENT)
        enableEdgeToEdge(bars, bars)
        super.onCreate(savedInstanceState)
        studio.start()
        micAllowed = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        // Na primeira abertura, só depois de dar o nome.
        if (savedInstanceState == null && studio.prefs.configured) askPermissions()
        setContent {
            MaterialTheme(
                darkColorScheme(
                    primary = Action, onPrimary = OnAction, background = Bg, onBackground = Ink, surface = Bg, onSurface = Ink,
                    onSurfaceVariant = Muted, surfaceContainerHigh = Panel, surfaceContainerHighest = Panel,
                    secondaryContainer = Color(0xFF2B343F), onSecondaryContainer = Ink, error = Color(0xFFFF8A73), outline = Color(0xFF5B6877),
                ),
            ) {
                // safeDrawing = barra de status, recortes, barra de navegação (voltar, início, recentes) e teclado.
                // Nenhum controle do app fica embaixo deles.
                Box(Modifier.fillMaxSize().background(Bg).windowInsetsPadding(WindowInsets.safeDrawing)) {
                    CompositionLocalProvider(LocalContentColor provides Ink) { Root() }
                }
            }
        }
    }

    private fun askPermissions() {
        val wanted = mutableListOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= 33) wanted += Manifest.permission.POST_NOTIFICATIONS
        permissions.launch(wanted.toTypedArray())
    }

    override fun onDestroy() {
        super.onDestroy()
        if (isFinishing) studio.stopIfIdle()
    }

    override fun onStart() {
        super.onStart()
        studio.visible(true)
    }

    override fun onStop() {
        super.onStop()
        studio.visible(false)
    }

    private fun share(text: String, title: String) {
        val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
        startActivity(Intent.createChooser(send, title))
    }

    private fun invite(link: String) = share("${studio.prefs.name}: vou transmitir ao vivo. Para assistir, abra: $link", "Convidar")

    private fun copy(text: String) {
        getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("On-line Camera", text))
        studio.notice("Copiado.")
    }

    // ---------- Telas ----------

    @Composable
    private fun Root() {
        val s by studio.state.collectAsStateWithLifecycle()
        var settings by rememberSaveable { mutableStateOf(false) }
        var qr by rememberSaveable { mutableStateOf(false) }

        LaunchedEffect(s.live) {
            if (s.live != Live.OFF && s.live != Live.SLEEPING) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
        val snack = remember { SnackbarHostState() }
        LaunchedEffect(s.notice) {
            s.notice?.let { studio.notice(null); snack.showSnackbar(it) }
        }
        Box(Modifier.fillMaxSize()) {
            val link = s.link
            when {
                !s.configured -> Welcome()
                settings -> Settings(s) { settings = false }
                // Se o link for revogado com a tela aberta, o código muda junto.
                qr && link != null -> QrInvite(link, { invite(link) }) { qr = false }
                else -> Main(s, { qr = true }) { settings = true }
            }
            SnackbarHost(snack, Modifier.align(Alignment.TopCenter))
        }
    }

    /** Primeira abertura: um nome, e o celular já ganha o próprio link. */
    @Composable
    private fun Welcome() {
        val askServer = remember { studio.prefs.server.isEmpty() }
        var name by rememberSaveable { mutableStateOf(studio.prefs.name) }
        var server by rememberSaveable { mutableStateOf("") }
        val ready = name.isNotBlank() && (!askServer || Prefs.normalize(server).isNotEmpty())
        val go = {
            if (ready) {
                studio.setUp(name, if (askServer) server else null)
                askPermissions()
            }
        }
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp),
            Arrangement.spacedBy(14.dp, Alignment.CenterVertically),
        ) {
            Text("Dê um nome para esta câmera", fontSize = 26.sp, fontWeight = FontWeight.Bold)
            Text("Quem abrir seu link vai ver esse nome. Dá para mudar depois.", color = Muted)
            OutlinedTextField(
                name, { name = it.take(40) }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Nome da câmera") },
                placeholder = { Text("Câmera da sala") },
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { go() }),
            )
            if (askServer) OutlinedTextField(
                server, { server = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Endereço do servidor") },
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Uri),
            )
            Button(onClick = go, Modifier.fillMaxWidth().height(50.dp), enabled = ready, shape = RoundedCornerShape(8.dp)) {
                Text("Criar meu link", fontWeight = FontWeight.Bold)
            }
            Text("Quem administra o serviço também pode ver suas transmissões e a bateria deste celular.", color = Muted, fontSize = 13.sp)
        }
    }

    @Composable
    private fun Main(s: UiState, openQr: () -> Unit, openSettings: () -> Unit) {
        var people by rememberSaveable { mutableStateOf(false) }
        val landscape = LocalConfiguration.current.orientation == Configuration.ORIENTATION_LANDSCAPE
        val controls: @Composable () -> Unit = { Controls(s, { people = true }, openQr, openSettings) }
        var expanded by rememberSaveable { mutableStateOf(false) }
        BackHandler(expanded) { expanded = false }
        if (expanded) {
            Chat(s.chat, true, { expanded = it }, s.chatOn, studio::say, Modifier.fillMaxSize())
        } else if (landscape) {
            Row(Modifier.fillMaxSize()) {
                Preview(s, Modifier.weight(1f).fillMaxHeight())
                Column(Modifier.width(320.dp).fillMaxHeight()) { controls(); Chat(s.chat, false, { expanded = it }, s.chatOn, studio::say, Modifier.weight(1f)) }
            }
        } else {
            Column(Modifier.fillMaxSize()) {
                // Com o celular em pé, a imagem dele também fica em pé e pede mais altura.
                Preview(s, if (s.phone) Modifier.fillMaxWidth().weight(1.3f) else Modifier.fillMaxWidth().aspectRatio(16f / 9f))
                controls()
                Chat(s.chat, false, { expanded = it }, s.chatOn, studio::say, Modifier.weight(1f))
            }
        }
        if (people) People(s) { people = false }
    }

    @Composable
    private fun Preview(s: UiState, modifier: Modifier) {
        Box(modifier.background(Color.Black)) {
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { ctx ->
                    SurfaceViewRenderer(ctx).apply {
                        init(studio.publisher.egl.eglBaseContext, null)
                        setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
                        studio.publisher.videoTrack.addSink(this)
                    }
                },
                onRelease = {
                    studio.publisher.videoTrack.removeSink(it)
                    it.release()
                },
            )
            if (s.camera !is CameraState.Running) CameraHelp(s.camera, s.phone, s.live == Live.SLEEPING, Modifier.matchParentSize())
            if (s.phone) {
                Row(Modifier.align(Alignment.TopEnd).padding(6.dp), Arrangement.spacedBy(6.dp)) {
                    SourceButton("Virar câmera", studio::flipCamera)
                    SourceButton("Usar câmera USB") { studio.usePhone(false) }
                }
            } else if (s.camera is CameraState.Running) {
                Box(Modifier.align(Alignment.TopEnd).padding(6.dp)) { SourceButton("Usar a do celular") { studio.usePhone(true) } }
            }
            Row(Modifier.align(Alignment.BottomStart).padding(10.dp), verticalAlignment = Alignment.CenterVertically) {
                val (text, color, ink) = when (s.live) {
                    Live.OFF -> Triple("Fora do ar", Color(0xCC10141A), Ink)
                    Live.STARTING -> Triple("Conectando", Color(0xCC10141A), Ink)
                    Live.ON -> Triple("Ao vivo", LiveRed, Color(0xFF1D0600))
                    Live.RECOVERING -> Triple("Reconectando", Action, OnAction)
                    Live.SLEEPING -> Triple("", Color(0xCC10141A), Ink)
                }
                if (s.live == Live.SLEEPING) Icon(
                    painterResource(R.drawable.ic_moon), "Câmera fechada até alguém entrar", tint = ink,
                    modifier = Modifier.background(color, RoundedCornerShape(6.dp)).padding(5.dp).size(18.dp),
                ) else Tag(text, color, ink)
                if (s.muted || !micAllowed) {
                    Spacer(Modifier.width(8.dp))
                    Tag("Sem som", Action, OnAction)
                }
                if (s.live != Live.OFF && s.hearts > 0) {
                    Spacer(Modifier.width(8.dp))
                    Tag("♥ ${s.hearts}", Color(0xCC10141A), Color(0xFFFFA48C))
                }
                s.stats?.let {
                    Spacer(Modifier.width(8.dp))
                    Tag("${it.width}x${it.height}, ${it.fps} fps, ${"%.1f".format(it.kbps / 1000f)} Mbps", Color(0xCC10141A), Ink)
                }
            }
        }
    }

    /** Mostra o estado atual do som que os espectadores ouvem; tocar inverte. */
    @Composable
    private fun SoundButton(muted: Boolean) {
        val on = micAllowed && !muted
        FilledTonalButton(
            onClick = { if (micAllowed) studio.setMuted(!muted) else askPermissions() },
            Modifier.height(48.dp), shape = RoundedCornerShape(8.dp), contentPadding = PaddingValues(horizontal = 14.dp),
            colors = if (on) ButtonDefaults.filledTonalButtonColors() else ButtonDefaults.filledTonalButtonColors(Action, OnAction),
        ) {
            Icon(painterResource(if (on) R.drawable.ic_mic else R.drawable.ic_mic_off), null, Modifier.size(20.dp))
            Spacer(Modifier.width(8.dp))
            Text(if (!micAllowed) "Liberar som" else if (muted) "Sem som" else "Som ligado")
        }
    }

    /** Página de download do próprio servidor, que pede a senha. */
    private fun openDownload() {
        runCatching { startActivity(Intent(Intent.ACTION_VIEW, android.net.Uri.parse(studio.prefs.server))) }
            .onFailure { android.widget.Toast.makeText(this, "Nenhum navegador encontrado.", android.widget.Toast.LENGTH_LONG).show() }
    }

    @Composable
    private fun Toggle(text: String, on: Boolean, change: (Boolean) -> Unit) = Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(on, role = Role.Switch, onValueChange = change),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text, Modifier.weight(1f).padding(end = 12.dp))
        Switch(on, null)
    }

    @Composable
    private fun SourceButton(text: String, click: () -> Unit) = FilledTonalButton(
        onClick = click, shape = RoundedCornerShape(8.dp), contentPadding = PaddingValues(horizontal = 12.dp),
        colors = ButtonDefaults.filledTonalButtonColors(Color(0xCC10141A), Ink),
    ) { Text(text, fontSize = 13.sp) }

    @Composable
    private fun Tag(text: String, color: Color, ink: Color) = Text(
        text, color = ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
        modifier = Modifier.background(color, RoundedCornerShape(6.dp)).padding(horizontal = 8.dp, vertical = 3.dp),
    )

    @Composable
    private fun CameraHelp(c: CameraState, phone: Boolean, sleeping: Boolean, modifier: Modifier) {
        val (title, text) = if (sleeping) "Pronta para transmitir" to "Ninguém está assistindo. A câmera liga sozinha quando alguém entrar." else when (c) {
            CameraState.None if phone -> "Câmera do celular" to "Permita o uso da câmera para ver a imagem."
            CameraState.None -> "Conecte a câmera" to "Ligue a Osmo Pocket no celular pelo cabo USB-C e escolha Webcam na tela dela."
            CameraState.NeedsPermission -> "Permita o uso da câmera" to "O Android vai perguntar se este app pode acessá-la."
            is CameraState.Opening -> "Abrindo a câmera" to c.detail
            is CameraState.Failed -> "A câmera não abriu" to c.reason
            is CameraState.Running -> return
        }
        Column(
            modifier.background(Color(0xD9080B0F)).padding(horizontal = 24.dp, vertical = 12.dp),
            Arrangement.Center, Alignment.CenterHorizontally,
        ) {
            if (sleeping) Icon(painterResource(R.drawable.ic_moon), null, Modifier.padding(bottom = 8.dp).size(40.dp), tint = Ink)
            Text(title, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            Text(text, color = Muted, fontSize = 14.sp, textAlign = TextAlign.Center)
            if (sleeping) return@Column
            if (!phone && c !is CameraState.Opening) {
                TextButton(onClick = { askPermissions(); studio.usePhone(true) }) { Text("Usar a câmera do celular") }
            }
            if (c is CameraState.Failed || c == CameraState.NeedsPermission || phone && c == CameraState.None) {
                Row {
                    TextButton(onClick = { askPermissions(); studio.retryCamera() }) { Text("Tentar de novo") }
                    if (c is CameraState.Failed) TextButton(onClick = { share(studio.report(), "Enviar relatório") }) { Text("Enviar relatório") }
                }
            }
        }
    }

    @Composable
    private fun Controls(s: UiState, openPeople: () -> Unit, openQr: () -> Unit, openSettings: () -> Unit) {
        Column(Modifier.padding(horizontal = 12.dp, vertical = 10.dp)) {
            s.update?.let { v ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("Há uma versão nova do app: $v", Modifier.weight(1f), fontSize = 14.sp)
                    TextButton(onClick = ::openDownload) { Text("Atualizar") }
                }
            }
            if (!s.online) {
                val text = when {
                    s.serverError != null -> s.serverError
                    else -> "Conectando ao servidor"
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(text, Modifier.weight(1f), color = Muted, fontSize = 14.sp)
                    if (s.serverError != null) TextButton(onClick = studio::reconnect) { Text("Tentar agora") }
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (s.live == Live.OFF) {
                    Button(
                        onClick = studio::goLive, Modifier.weight(1f).height(50.dp), shape = RoundedCornerShape(8.dp), contentPadding = PaddingValues(8.dp),
                        enabled = s.online && s.camera is CameraState.Running,
                    ) { Text("Transmitir", fontWeight = FontWeight.Bold) }
                } else {
                    Button(
                        onClick = studio::pause, Modifier.weight(1f).height(50.dp), shape = RoundedCornerShape(8.dp), contentPadding = PaddingValues(8.dp),
                        colors = ButtonDefaults.buttonColors(LiveRed, Color(0xFF1D0600)),
                    ) { Text("Pausar", fontWeight = FontWeight.Bold) }
                }
                FilledTonalButton(
                    onClick = { s.link?.let(::invite) },
                    Modifier.weight(1f).height(50.dp), enabled = s.link != null, shape = RoundedCornerShape(8.dp), contentPadding = PaddingValues(8.dp),
                ) { Text("Convidar") }
                FilledTonalIconButton(
                    onClick = openQr, Modifier.size(50.dp), enabled = s.link != null, shape = RoundedCornerShape(8.dp),
                ) { Icon(painterResource(R.drawable.ic_qr), "Convidar por QR code") }
            }
            Row(Modifier.fillMaxWidth().padding(top = 6.dp), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                SoundButton(s.muted)
                TextButton(onClick = openPeople, contentPadding = PaddingValues(horizontal = 8.dp)) { Text("Pessoas (${s.viewers.size})") }
                TextButton(onClick = openSettings, contentPadding = PaddingValues(horizontal = 8.dp)) { Text("Ajustes") }
            }
        }
    }

    @Composable
    private fun People(s: UiState, close: () -> Unit) {
        var confirm by remember { mutableStateOf(false) }
        if (confirm) {
            RenewLink({ confirm = false }) { close() }
            return
        }
        AlertDialog(
            onDismissRequest = close,
            title = { Text(if (s.viewers.isEmpty()) "Ninguém assistindo" else "Assistindo agora") },
            text = {
                Column {
                    LazyColumn(Modifier.heightIn(max = 280.dp)) {
                        items(s.viewers, key = { it.id }) { v ->
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(v.name, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                                TextButton(onClick = { studio.kick(v) }) { Text("Remover") }
                            }
                        }
                    }
                    if (s.viewers.isNotEmpty()) {
                        Text("Quem for removido ainda pode voltar pelo link. Para impedir, troque o link.", color = Muted, fontSize = 13.sp)
                    }
                    if (s.alerts > 0) {
                        Text(
                            if (s.alerts == 1) "1 aparelho recebe aviso quando você começa." else "${s.alerts} aparelhos recebem aviso quando você começa.",
                            Modifier.padding(top = 10.dp), color = Muted, fontSize = 13.sp,
                        )
                    }
                    s.link?.let { link ->
                        Text(link, Modifier.padding(top = 14.dp), fontSize = 13.sp)
                        TextButton(onClick = { copy(link) }, contentPadding = PaddingValues(0.dp)) { Text("Copiar link") }
                    }
                }
            },
            confirmButton = { TextButton(onClick = close) { Text("Fechar") } },
            dismissButton = {
                TextButton(onClick = { confirm = true }, enabled = s.online) { Text("Trocar link", color = MaterialTheme.colorScheme.error) }
            },
        )
    }

    @Composable
    private fun RenewLink(close: () -> Unit, done: () -> Unit) = AlertDialog(
        onDismissRequest = close,
        title = { Text("Trocar o link?") },
        text = { Text("Todos serão desconectados na hora e o link atual deixa de funcionar. Um link novo será criado para você enviar a quem quiser. Quem recebia avisos precisa abrir o link novo para voltar a receber.") },
        confirmButton = { TextButton(onClick = { studio.revoke(); close(); done() }) { Text("Trocar") } },
        dismissButton = { TextButton(onClick = close) { Text("Cancelar") } },
    )

    @Composable
    private fun Settings(s: UiState, close: () -> Unit) {
        val prefs = studio.prefs
        var name by rememberSaveable { mutableStateOf(prefs.name) }
        var server by rememberSaveable { mutableStateOf(prefs.server) }
        var key by rememberSaveable { mutableStateOf(prefs.key) }
        var lines by rememberSaveable { mutableIntStateOf(prefs.lines) }
        var mode by rememberSaveable { mutableStateOf(prefs.mode) }
        var cameraAudio by rememberSaveable { mutableStateOf(prefs.cameraAudio) }

        val save = {
            val newServer = Prefs.normalize(server) != prefs.server || key.trim() != prefs.key
            val newVideo = lines != prefs.lines || mode != prefs.mode
            val newName = name.isNotBlank() && name.trim() != prefs.name
            if (newName) prefs.name = name
            if (Prefs.normalize(server).isNotEmpty()) prefs.server = server
            if (key.isNotBlank()) prefs.key = key
            prefs.lines = lines
            prefs.mode = mode
            prefs.cameraAudio = cameraAudio
            studio.settingsChanged(newServer, newVideo, newName)
            close()
        }
        BackHandler(onBack = save)

        Column(Modifier.fillMaxSize()) {
            Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(20.dp), Arrangement.spacedBy(10.dp)) {
                Text("Ajustes", fontSize = 26.sp, fontWeight = FontWeight.Bold)

                OutlinedTextField(
                    name, { name = it.take(40) }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Nome da câmera") },
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                )
                Text("Aparece para quem abre o seu link e nos avisos de início.", color = Muted, fontSize = 13.sp)

                Heading("Qualidade enviada")
                Choice("720p, cerca de 1,1 GB por hora", lines == 720) { lines = 720 }
                Choice("1080p, cerca de 2 GB por hora", lines == 1080) { lines = 1080 }

                Heading("Som")
                Choice("Microfone do celular", !cameraAudio) { cameraAudio = false }
                Choice("Microfone da câmera, se o Android o reconhecer", cameraAudio) { cameraAudio = true }

                Heading("Imagem da câmera")
                Choice("Automática", mode == null) { mode = null }
                s.modes.forEach { m -> Choice(m.label, mode == m.id) { mode = m.id } }
                if (s.modes.isEmpty()) Text("Conecte a câmera para ver os modos dela.", color = Muted, fontSize = 13.sp)

                Heading("Poupar bateria sem ninguém assistindo")
                Toggle("Com a câmera do celular", s.restPhone) { studio.setRest(true, it) }
                Toggle("Com a câmera USB (Osmo)", s.restUsb) { studio.setRest(false, it) }
                Text(
                    "Depois de 1 minuto sem ninguém, a câmera fecha para poupar bateria e internet. Quando alguém entra pelo link, ela liga sozinha em alguns segundos, com um aviso neste celular. Para que ninguém possa ligá-la, toque em Pausar. A Osmo pode desligar enquanto espera: teste antes de confiar.",
                    color = Muted, fontSize = 13.sp,
                )

                Heading("Controle de longe")
                Toggle("Deixar o administrador ligar a transmissão e o som", s.remote, studio::setRemote)
                Text(
                    "O administrador poderá ligar a câmera e o som deste celular quando quiser, mesmo com a tela apagada. Uma notificação fica visível enquanto isso for possível, e outra avisa quando ele ligar. Gasta mais bateria: prefira deixar na tomada.",
                    color = Muted, fontSize = 13.sp,
                )
                Text(
                    "Com ou sem esta opção, o administrador pode desligar o som e o chat e, enquanto você transmite, assistir e ver miniaturas da imagem. Ele e quem assiste veem a bateria deste celular.",
                    color = Muted, fontSize = 13.sp,
                )

                Heading("Conversa e histórico")
                Text("Ficam guardados só neste celular, inclusive depois de fechar o app.", color = Muted, fontSize = 13.sp)
                var confirm by remember { mutableStateOf(false) }
                FilledTonalButton(onClick = { confirm = true }, enabled = s.chat.isNotEmpty(), shape = RoundedCornerShape(8.dp)) { Text("Apagar histórico") }
                if (confirm) AlertDialog(
                    onDismissRequest = { confirm = false },
                    title = { Text("Apagar o histórico?") },
                    text = { Text("As mensagens e os registros de transmissão somem deste celular. Não dá para desfazer.") },
                    confirmButton = { TextButton(onClick = { studio.clearHistory(); confirm = false }) { Text("Apagar") } },
                    dismissButton = { TextButton(onClick = { confirm = false }) { Text("Cancelar") } },
                )

                Heading("Link da câmera")
                var renew by rememberSaveable { mutableStateOf(false) }
                Text("Troque o link quando não quiser mais que as pessoas que o receberam assistam. A câmera continua a mesma.", color = Muted, fontSize = 13.sp)
                FilledTonalButton(onClick = { renew = true }, enabled = s.online, shape = RoundedCornerShape(8.dp)) { Text("Trocar link") }
                if (renew) RenewLink({ renew = false }) {}

                Heading("Aplicativo")
                Text("Versão instalada: ${BuildConfig.VERSION_NAME}")
                if (s.update != null) {
                    Text("A versão ${s.update} já está disponível. Instale por cima desta, sem desinstalar: o link e os ajustes continuam os mesmos.", color = Muted, fontSize = 13.sp)
                    FilledTonalButton(onClick = ::openDownload, shape = RoundedCornerShape(8.dp)) { Text("Atualizar para a ${s.update}") }
                }

                Heading("Diagnóstico")
                Text("Lista os formatos da câmera e os últimos erros. Não inclui a chave nem o link.", color = Muted, fontSize = 13.sp)
                FilledTonalButton(onClick = { share(studio.report(), "Enviar relatório") }, shape = RoundedCornerShape(8.dp)) { Text("Enviar relatório") }

                var advanced by rememberSaveable { mutableStateOf(false) }
                TextButton(onClick = { advanced = !advanced }, contentPadding = PaddingValues(0.dp)) { Text(if (advanced) "Esconder avançado" else "Avançado") }
                if (advanced) {
                    Text("Não precisa mexer aqui. Trocar a chave troca o link deste celular.", color = Muted, fontSize = 13.sp)
                    OutlinedTextField(
                        server, { server = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Endereço do servidor") },
                        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Uri),
                    )
                    OutlinedTextField(
                        key, { key = it }, Modifier.fillMaxWidth(), label = { Text("Chave deste celular") },
                        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Password),
                    )
                    FilledTonalButton(onClick = { copy(key) }, shape = RoundedCornerShape(8.dp)) { Text("Copiar chave") }
                }
            }
            Button(onClick = save, Modifier.fillMaxWidth().padding(16.dp).height(50.dp), shape = RoundedCornerShape(8.dp)) {
                Text("Salvar", fontWeight = FontWeight.Bold)
            }
        }
    }

    @Composable
    private fun Heading(text: String) = Text(text, Modifier.padding(top = 14.dp), fontSize = 17.sp, fontWeight = FontWeight.SemiBold)

    @Composable
    private fun Choice(text: String, selected: Boolean, pick: () -> Unit) = Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).selectable(selected, role = Role.RadioButton, onClick = pick),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected, null)
        Text(text, Modifier.padding(start = 12.dp))
    }
}
