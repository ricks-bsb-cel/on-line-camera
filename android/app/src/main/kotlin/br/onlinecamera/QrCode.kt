package br.onlinecamera

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.zxing.EncodeHintType
import com.google.zxing.common.BitMatrix
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import com.google.zxing.BarcodeFormat
import kotlin.math.floor

object QrCode {
    /** Um ponto por módulo, já com a margem branca que os leitores exigem. Feito no aparelho: o link não sai dele. */
    fun of(text: String): BitMatrix = QRCodeWriter().encode(
        text, BarcodeFormat.QR_CODE, 0, 0,
        mapOf(EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M, EncodeHintType.MARGIN to 4),
    )
}

/** Convite para quem está por perto ler com a câmera. */
@Composable
fun QrInvite(link: String, share: () -> Unit, close: () -> Unit) {
    BackHandler(onBack = close)
    val code = remember(link) { QrCode.of(link) }
    BoxWithConstraints(Modifier.fillMaxSize().background(Bg)) {
        val side = minOf(maxWidth - 40.dp, maxHeight - 190.dp, 420.dp).coerceAtLeast(200.dp)
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).heightIn(min = maxHeight).padding(20.dp),
            Arrangement.spacedBy(16.dp, Alignment.CenterVertically), Alignment.CenterHorizontally,
        ) {
            Text("Aponte a câmera do outro celular", fontSize = 20.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
            Canvas(
                Modifier.size(side).background(Color.White, RoundedCornerShape(16.dp)).semantics { contentDescription = "QR code do convite" },
            ) {
                // Módulos de tamanho inteiro, para não surgirem frestas entre eles.
                val cell = floor(size.width / code.width)
                val start = (size.width - cell * code.width) / 2
                for (y in 0 until code.height) for (x in 0 until code.width) {
                    if (code[x, y]) drawRect(Color.Black, Offset(start + x * cell, start + y * cell), Size(cell, cell))
                }
            }
            Text("Quem ler este código entra na sua transmissão. Ele deixa de valer se você revogar o link.", color = Muted, fontSize = 14.sp, textAlign = TextAlign.Center)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilledTonalButton(onClick = share, Modifier.height(48.dp), shape = RoundedCornerShape(8.dp)) { Text("Enviar link") }
                Button(onClick = close, Modifier.height(48.dp), shape = RoundedCornerShape(8.dp)) { Text("Fechar") }
            }
        }
    }
}
