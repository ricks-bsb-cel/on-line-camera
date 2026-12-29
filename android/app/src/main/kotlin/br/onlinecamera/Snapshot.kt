package br.onlinecamera

import android.graphics.ImageFormat
import android.graphics.Rect
import android.graphics.YuvImage
import org.webrtc.VideoFrame
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer

/** Miniatura para o painel do administrador, feita de um único quadro quando ele pede. */
object Snapshot {
    private const val LONG_SIDE = 480

    fun jpeg(frame: VideoFrame): ByteArray? {
        val src = frame.buffer
        val scale = minOf(1f, LONG_SIDE.toFloat() / maxOf(src.width, src.height))
        // O formato exige medidas pares.
        val w = (src.width * scale).toInt() / 2 * 2
        val h = (src.height * scale).toInt() / 2 * 2
        val small = src.cropAndScale(0, 0, src.width, src.height, w, h)
        try {
            val yuv = small.toI420() ?: return null
            try {
                val data = nv21(w, h, yuv.dataY, yuv.strideY, yuv.dataU, yuv.strideU, yuv.dataV, yuv.strideV)
                val out = ByteArrayOutputStream()
                YuvImage(data, ImageFormat.NV21, w, h, null).compressToJpeg(Rect(0, 0, w, h), 65, out)
                return out.toByteArray()
            } finally {
                yuv.release()
            }
        } finally {
            small.release()
        }
    }

    fun nv21(w: Int, h: Int, y: ByteBuffer, sy: Int, u: ByteBuffer, su: Int, v: ByteBuffer, sv: Int): ByteArray {
        val out = ByteArray(w * h * 3 / 2)
        for (row in 0 until h) for (x in 0 until w) out[row * w + x] = y.get(y.position() + row * sy + x)
        var i = w * h
        for (row in 0 until h / 2) for (x in 0 until w / 2) {
            out[i++] = v.get(v.position() + row * sv + x)
            out[i++] = u.get(u.position() + row * su + x)
        }
        return out
    }
}
