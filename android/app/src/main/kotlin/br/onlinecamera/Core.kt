package br.onlinecamera

import android.app.Application
import android.content.Context
import android.util.Log
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class App : Application() {
    override fun onCreate() {
        super.onCreate()
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        // Guarda a última falha para o relatório; sem isso, o motivo se perderia ao fechar.
        Thread.setDefaultUncaughtExceptionHandler { t, e ->
            runCatching {
                getSharedPreferences("crash", MODE_PRIVATE).edit()
                    .putString("last", Date().toString() + "\n" + Log.getStackTraceString(e).take(6000)).commit()
            }
            previous?.uncaughtException(t, e)
        }
        studio = Studio(this)
    }

    companion object {
        lateinit var studio: Studio
            private set
    }
}

/** Registro curto em memória, usado no relatório. Nunca recebe a chave nem o link. */
object Journal {
    private val lines = ArrayDeque<String>()
    private val clock = SimpleDateFormat("HH:mm:ss.SSS", Locale.US)

    @Synchronized fun add(text: String) {
        Log.i("OnlineCamera", text)
        lines.addLast("${clock.format(Date())} $text")
        while (lines.size > 80) lines.removeFirst()
    }

    @Synchronized fun dump() = lines.joinToString("\n")
}

class Prefs(context: Context) {
    private val p = context.getSharedPreferences("settings", Context.MODE_PRIVATE)

    var server: String
        get() = p.getString("server", "")!!.ifEmpty { normalize(BuildConfig.SERVER_URL) }
        set(v) = p.edit().putString("server", normalize(v)).apply()
    var key: String
        get() = p.getString("key", "")!!
        set(v) = p.edit().putString("key", v.trim()).apply()
    /** Linhas de vídeo enviadas: 720 ou 1080. */
    var lines: Int
        get() = p.getInt("lines", 720)
        set(v) = p.edit().putInt("lines", v).apply()
    /** Modo de captura fixado pelo usuário; nulo = automático. */
    var mode: String?
        get() = p.getString("mode", null)
        set(v) = p.edit().putString("mode", v).apply()
    var cameraAudio: Boolean
        get() = p.getBoolean("cameraAudio", false)
        set(v) = p.edit().putBoolean("cameraAudio", v).apply()

    /** Transmite com a câmera do celular em vez da câmera USB. */
    var phoneCamera: Boolean
        get() = p.getBoolean("phoneCamera", false)
        set(v) = p.edit().putBoolean("phoneCamera", v).apply()
    var frontCamera: Boolean
        get() = p.getBoolean("frontCamera", false)
        set(v) = p.edit().putBoolean("frontCamera", v).apply()

    var muted: Boolean
        get() = p.getBoolean("muted", false)
        set(v) = p.edit().putBoolean("muted", v).apply()

    /** Nome da câmera, que os espectadores veem. */
    var name: String
        get() = p.getString("name", "")!!
        set(v) = p.edit().putString("name", v.trim()).apply()

    /** O dono deste celular autoriza o administrador a ligar a transmissão de longe. */
    /** O som foi cortado pelo administrador, que então também pode devolvê-lo. */
    var mutedByAdmin: Boolean
        get() = p.getBoolean("mutedByAdmin", false)
        set(v) = p.edit().putBoolean("mutedByAdmin", v).apply()
    var remote: Boolean
        get() = p.getBoolean("remote", false)
        set(v) = p.edit().putBoolean("remote", v).apply()

    /** Fecha a câmera quando ninguém assiste. A USB começa desligada: ela pode não voltar sozinha. */
    var restPhone: Boolean
        get() = p.getBoolean("restPhone", true)
        set(v) = p.edit().putBoolean("restPhone", v).apply()
    var restUsb: Boolean
        get() = p.getBoolean("restUsb", false)
        set(v) = p.edit().putBoolean("restUsb", v).apply()

    /** O que o servidor já conhece deste celular; se algo mudar, o app se cadastra de novo. */
    val identity get() = "$server|$key|$name"
    var registered: String
        get() = p.getString("registered", "")!!
        set(v) = p.edit().putString("registered", v).apply()

    val configured get() = server.isNotEmpty() && key.isNotEmpty() && name.isNotEmpty()

    companion object {
        /** Aceita o endereço com ou sem https:// e descarta qualquer caminho colado junto. */
        fun normalize(raw: String): String {
            val host = raw.trim().substringAfter("://").substringBefore('/').substringBefore('?').trim()
            return if (host.isEmpty()) "" else "https://${host.lowercase()}"
        }

        fun newKey(): String {
            val abc = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
            val rnd = SecureRandom()
            return String(CharArray(32) { abc[rnd.nextInt(abc.length)] })
        }
    }
}
