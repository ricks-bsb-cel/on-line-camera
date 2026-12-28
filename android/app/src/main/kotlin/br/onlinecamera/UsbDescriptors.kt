package br.onlinecamera

/** Um modo de vídeo anunciado pela câmera, lido direto dos descritores USB (UVC). */
data class UvcMode(val format: String, val width: Int, val height: Int, val fps: List<Int>) {
    override fun toString() = "$format ${width}x$height @ ${fps.joinToString("/").ifEmpty { "?" }} fps"
}

/**
 * Lê os descritores por conta própria para o relatório mostrar também formatos
 * que a biblioteca de captura ignora (H.264 e H.265).
 */
object UsbDescriptors {
    private const val CS_INTERFACE = 0x24
    private const val INTERFACE = 0x04

    fun parse(raw: ByteArray): List<UvcMode> {
        val modes = mutableListOf<UvcMode>()
        var streaming = false
        var format = "?"
        var i = 0
        while (i + 2 <= raw.size) {
            val len = raw.u8(i)
            if (len < 2 || i + len > raw.size) break
            when (raw.u8(i + 1)) {
                INTERFACE -> if (len >= 9) streaming = raw.u8(i + 5) == 14 && raw.u8(i + 6) == 2
                CS_INTERFACE -> if (streaming && len >= 3) when (raw.u8(i + 2)) {
                    0x04 -> format = if (len >= 21) fourcc(raw, i + 5) else "?"
                    0x06 -> format = "MJPEG"
                    0x10 -> format = if (len >= 21) fourcc(raw, i + 5) else "?"
                    0x13 -> format = "H264"
                    // Sem compressão e MJPEG: intervalos a partir do byte 25, tipo no 25.
                    0x05, 0x07 -> frame(raw, i, len, format, typeAt = 25, listAt = 26)?.let(modes::add)
                    // Baseado em quadros (H.264/H.265): tipo no byte 21.
                    0x11 -> frame(raw, i, len, format, typeAt = 21, listAt = 26)?.let(modes::add)
                }
            }
            i += len
        }
        return modes
    }

    private fun frame(raw: ByteArray, at: Int, len: Int, format: String, typeAt: Int, listAt: Int): UvcMode? {
        if (len < listAt) return null
        val count = raw.u8(at + typeAt)
        // count 0 = faixa contínua: mínimo, máximo e passo.
        val listed = if (count == 0) 2 else count
        val fps = (0 until listed).mapNotNull { n ->
            val p = at + listAt + n * 4
            if (p + 4 > at + len) return@mapNotNull null
            val interval = raw.u32(p)
            if (interval == 0L) null else Math.round(10_000_000.0 / interval).toInt()
        }
        return UvcMode(format, raw.u16(at + 5), raw.u16(at + 7), fps.distinct())
    }

    private fun fourcc(raw: ByteArray, at: Int): String {
        val text = String(raw, at, 4, Charsets.ISO_8859_1)
        return if (text.all { it.isLetterOrDigit() && it.code < 128 }) text else "GUID"
    }

    private fun ByteArray.u8(i: Int) = this[i].toInt() and 0xff
    private fun ByteArray.u16(i: Int) = u8(i) or (u8(i + 1) shl 8)
    private fun ByteArray.u32(i: Int) = u16(i).toLong() or (u16(i + 2).toLong() shl 16)
}
