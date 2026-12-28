package br.onlinecamera

import kotlin.math.abs

/** Modo que a biblioteca consegue capturar. */
data class CaptureMode(val mjpeg: Boolean, val width: Int, val height: Int, val fps: Int) {
    val id get() = "${if (mjpeg) "MJPEG" else "YUV"} ${width}x$height $fps"
    val label get() = "${width}x$height, $fps fps (${if (mjpeg) "MJPEG" else "sem compressão"})"
}

object Modes {
    /** Ordem de tentativa: o modo escolhido pelo usuário e, depois, os mais adequados à qualidade pedida. */
    fun rank(all: List<CaptureMode>, targetLines: Int, preferredId: String?): List<CaptureMode> {
        val best = all.distinct().sortedWith(
            compareBy<CaptureMode> { it.width < it.height }
                .thenBy { !it.mjpeg }
                .thenBy { abs(minOf(it.width, it.height) - targetLines) }
                .thenBy { abs(it.fps - 30) }
                .thenBy { it.width },
        )
        // Uma tentativa por resolução e formato, para chegar logo a alternativas diferentes.
        val varied = best.distinctBy { Triple(it.mjpeg, it.width, it.height) }
        return (all.filter { it.id == preferredId } + varied).distinct()
    }
}
