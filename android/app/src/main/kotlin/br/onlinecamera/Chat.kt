package br.onlinecamera

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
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
import kotlinx.coroutines.launch
import java.time.LocalDate

private val ChatBg = Color(0xFF0B0F13)
private val Received = Color(0xFF1F2A33)
private val Sent = Color(0xFF0B5345)
private val SendGreen = Color(0xFF25C27A)
private val NameColors = listOf(0xFFFFA48C, 0xFF8FD3FF, 0xFFFFD66B, 0xFFB9E27D, 0xFFE3B0FF, 0xFF7FE3CF).map { Color(it) }

/** Conversa e histórico, no formato de um app de mensagens. */
@Composable
fun Chat(chat: List<Entry>, expanded: Boolean, expand: (Boolean) -> Unit, on: Boolean, say: (String) -> Boolean, modifier: Modifier) {
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    // De baixo para cima, como em apps de mensagem: o mais novo é o item 0.
    val rows = remember(chat) { Timeline.rows(chat).asReversed() }
    val newest = chat.lastOrNull()
    LaunchedEffect(newest?.id) {
        // Quem está lendo mensagens antigas não é puxado para baixo, a não ser ao enviar.
        if (rows.isNotEmpty() && (list.firstVisibleItemIndex <= 2 || newest?.kind == Kind.SENT)) list.scrollToItem(0)
    }
    val away by remember { derivedStateOf { list.firstVisibleItemIndex > 2 } }
    var text by rememberSaveable { mutableStateOf("") }
    val send = { if (say(text)) text = "" }
    Column(modifier.fillMaxWidth().background(ChatBg)) {
        Row(Modifier.fillMaxWidth().background(Panel).padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("Conversa e histórico", Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
            TextButton(onClick = { expand(!expanded) }) { Text(if (expanded) "Voltar ao vídeo" else "Ampliar") }
        }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            if (rows.isEmpty()) {
                Text(
                    "As mensagens e as suas transmissões ficam registradas aqui.", Modifier.align(Alignment.Center).padding(24.dp),
                    color = Muted, textAlign = TextAlign.Center,
                )
            }
            LazyColumn(Modifier.fillMaxSize(), list, contentPadding = PaddingValues(horizontal = 10.dp, vertical = 8.dp), reverseLayout = true) {
                items(rows, key = { it.key }, contentType = { it::class }) { row ->
                    when (row) {
                        is ChatRow.Day -> Pill(Timeline.label(row.date, LocalDate.now()))
                        is ChatRow.Item -> when (row.entry.kind) {
                            Kind.RECEIVED, Kind.SENT -> Bubble(row.entry, row.first)
                            Kind.START, Kind.END -> LiveMark(row.entry)
                            Kind.INFO -> Pill("${row.entry.text}, ${Timeline.time(row.entry.at)}")
                        }
                    }
                }
            }
            if (away) {
                FilledIconButton(
                    onClick = { scope.launch { list.scrollToItem(0) } }, Modifier.align(Alignment.BottomEnd).padding(12.dp).size(44.dp),
                    colors = IconButtonDefaults.filledIconButtonColors(Color(0xFF2B343F), Ink),
                ) { Icon(painterResource(R.drawable.ic_down), "Ir para a última mensagem") }
            }
        }
        if (!on) Text(
            "O administrador desligou o chat.", Modifier.fillMaxWidth().padding(20.dp), color = Muted, textAlign = TextAlign.Center,
        ) else Row(Modifier.padding(8.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            OutlinedTextField(
                text, { text = it.take(500) }, Modifier.weight(1f), maxLines = 4, placeholder = { Text("Mensagem") },
                shape = RoundedCornerShape(26.dp),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = Received, unfocusedContainerColor = Received, unfocusedBorderColor = Color.Transparent,
                ),
                keyboardOptions = KeyboardOptions(KeyboardCapitalization.Sentences, imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(onSend = { send() }),
            )
            FilledIconButton(
                onClick = send, Modifier.size(52.dp), enabled = text.isNotBlank(),
                colors = IconButtonDefaults.filledIconButtonColors(SendGreen, Color(0xFF04160F)),
            ) { Icon(painterResource(R.drawable.ic_send), "Enviar") }
        }
    }
}

@Composable
private fun Bubble(e: Entry, first: Boolean) {
    val mine = e.kind == Kind.SENT
    Row(Modifier.fillMaxWidth().padding(top = if (first) 8.dp else 2.dp), if (mine) Arrangement.End else Arrangement.Start) {
        if (mine) Spacer(Modifier.width(56.dp))
        val big = 14.dp
        Column(
            Modifier.weight(1f, fill = false)
                .background(
                    if (mine) Sent else Received,
                    RoundedCornerShape(if (first && !mine) 3.dp else big, if (first && mine) 3.dp else big, big, big),
                )
                .padding(start = 11.dp, end = 10.dp, top = 6.dp, bottom = 5.dp)
                .width(IntrinsicSize.Max),
        ) {
            if (first && !mine) {
                Text(e.name, color = NameColors[Math.floorMod(e.name.hashCode(), NameColors.size)], fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            }
            Text(e.text)
            Text(Timeline.time(e.at), Modifier.align(Alignment.End), color = Color(0xFFB4C2C9), fontSize = 12.sp)
        }
        if (!mine) Spacer(Modifier.width(56.dp))
    }
}

@Composable
private fun Pill(text: String) = Box(Modifier.fillMaxWidth().padding(vertical = 8.dp), Alignment.Center) {
    Text(
        text, Modifier.background(Panel, RoundedCornerShape(10.dp)).padding(horizontal = 12.dp, vertical = 5.dp),
        color = Muted, fontSize = 13.sp, textAlign = TextAlign.Center,
    )
}

@Composable
private fun LiveMark(e: Entry) = Box(Modifier.fillMaxWidth().padding(vertical = 8.dp), Alignment.Center) {
    val start = e.kind == Kind.START
    Column(
        Modifier.widthIn(max = 320.dp).background(if (start) LiveRed else Panel, RoundedCornerShape(12.dp)).padding(horizontal = 16.dp, vertical = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        val time = Timeline.time(e.at)
        Text(
            if (start) "Transmissão iniciada às $time" else "Transmissão encerrada às $time",
            color = if (start) Color(0xFF1D0600) else Ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center,
        )
        if (!start) Text(e.text, color = Muted, fontSize = 13.sp, textAlign = TextAlign.Center)
    }
}
