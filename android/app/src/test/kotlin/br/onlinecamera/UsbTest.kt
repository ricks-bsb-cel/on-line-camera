package br.onlinecamera

import org.junit.Assert.assertEquals
import org.junit.Test

class UsbTest {
    private fun le(v: Long, n: Int) = ByteArray(n) { (v shr (8 * it)).toByte() }
    private fun desc(vararg parts: ByteArray): ByteArray {
        val body = parts.fold(ByteArray(0)) { a, b -> a + b }
        return byteArrayOf((body.size + 1).toByte()) + body
    }
    private fun b(vararg v: Int) = ByteArray(v.size) { v[it].toByte() }
    private fun iface(cls: Int, sub: Int) = desc(b(4, 1, 0, 1, cls, sub, 0, 0))
    private fun frame(sub: Int, w: Int, h: Int, vararg fps: Int) =
        if (sub == 0x11) desc(b(0x24, sub, 1, 0), le(w.toLong(), 2), le(h.toLong(), 2), ByteArray(12), b(fps.size), ByteArray(4), *fps.map { le(10_000_000L / it, 4) }.toTypedArray())
        else desc(b(0x24, sub, 1, 0), le(w.toLong(), 2), le(h.toLong(), 2), ByteArray(16), b(fps.size), *fps.map { le(10_000_000L / it, 4) }.toTypedArray())

    @Test fun `le MJPEG, H264 e sem compressao`() {
        val raw = iface(14, 1) + desc(b(0x24, 0x06), ByteArray(9)) + // controle: ignorado
            iface(14, 2) +
            desc(b(0x24, 0x06, 1, 1), ByteArray(7)) + frame(0x07, 1920, 1080, 30, 25) +
            desc(b(0x24, 0x10, 2, 1), "H264".toByteArray(), ByteArray(12), ByteArray(7)) + frame(0x11, 3840, 2160, 60) +
            desc(b(0x24, 0x04, 3, 1), "YUY2".toByteArray(), ByteArray(12), ByteArray(6)) + frame(0x05, 640, 480, 30)
        assertEquals(
            listOf("MJPEG 1920x1080 @ 30/25 fps", "H264 3840x2160 @ 60 fps", "YUY2 640x480 @ 30 fps"),
            UsbDescriptors.parse(raw).map { it.toString() },
        )
    }

    @Test fun `descritor truncado nao quebra`() {
        val raw = iface(14, 2) + desc(b(0x24, 0x06, 1, 1), ByteArray(7)) + frame(0x07, 1920, 1080, 30)
        for (n in raw.indices) UsbDescriptors.parse(raw.copyOf(n))
        UsbDescriptors.parse(ByteArray(64))
    }

    @Test fun `escolhe paisagem, MJPEG, perto do alvo e de 30 fps`() {
        val all = listOf(
            CaptureMode(false, 1280, 720, 30), CaptureMode(true, 1728, 3072, 30), CaptureMode(true, 1920, 1080, 60),
            CaptureMode(true, 1920, 1080, 30), CaptureMode(true, 3840, 2160, 30),
        )
        assertEquals("MJPEG 1920x1080 30", Modes.rank(all, 720, null).first().id)
        assertEquals("MJPEG 1728x3072 30", Modes.rank(all, 720, "MJPEG 1728x3072 30").first().id)
        assertEquals(4, Modes.rank(all, 720, null).size)
    }
}
