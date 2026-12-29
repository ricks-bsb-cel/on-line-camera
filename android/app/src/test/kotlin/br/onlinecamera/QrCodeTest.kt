package br.onlinecamera

import com.google.zxing.BinaryBitmap
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import org.junit.Assert.assertEquals
import org.junit.Test

class QrCodeTest {
    @Test fun `o codigo lido devolve o link`() {
        val link = "https://on-line-camera.exemplo.workers.dev/v/abcdefghijklmnopqrst-_"
        val code = QrCode.of(link)
        val k = 6
        val side = code.width * k
        val px = IntArray(side * side) { i -> if (code[i % side / k, i / side / k]) 0xFF000000.toInt() else -1 }
        assertEquals(link, QRCodeReader().decode(BinaryBitmap(HybridBinarizer(RGBLuminanceSource(side, side, px)))).text)
    }
}
