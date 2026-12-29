package br.onlinecamera

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

enum class Kind { RECEIVED, SENT, START, END, INFO }

/** Um item do histórico: mensagem ou acontecimento da transmissão. */
data class Entry(val id: String, val at: Long, val kind: Kind, val name: String, val text: String)

/** Conversa e transmissões guardadas só neste celular. */
class History(context: Context) : SQLiteOpenHelper(context, "history.db", null, 1) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE entry (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL)")
    }

    override fun onUpgrade(db: SQLiteDatabase, old: Int, new: Int) = Unit

    fun add(e: Entry) {
        writableDatabase.insertWithOnConflict("entry", null, ContentValues().apply {
            put("id", e.id); put("at", e.at); put("kind", e.kind.name); put("name", e.name); put("text", e.text)
        }, SQLiteDatabase.CONFLICT_IGNORE)
    }

    /** Os mais recentes, em ordem de chegada. */
    fun last(limit: Int): List<Entry> =
        readableDatabase.rawQuery("SELECT id, at, kind, name, text FROM entry ORDER BY n DESC LIMIT $limit", null).use { c ->
            buildList {
                while (c.moveToNext()) add(
                    Entry(c.getString(0), c.getLong(1), runCatching { Kind.valueOf(c.getString(2)) }.getOrDefault(Kind.INFO), c.getString(3), c.getString(4)),
                )
            }.asReversed()
        }

    fun clear() {
        writableDatabase.delete("entry", null, null)
    }
}

sealed interface ChatRow {
    val key: String
    data class Day(val date: LocalDate) : ChatRow { override val key = "dia-$date" }
    /** [first]: abre uma sequência da mesma pessoa, e por isso mostra o nome. */
    data class Item(val entry: Entry, val first: Boolean) : ChatRow { override val key = entry.id }
}

object Timeline {
    private val br = Locale.forLanguageTag("pt-BR")
    private val clock = DateTimeFormatter.ofPattern("HH:mm", br)
    private val day = DateTimeFormatter.ofPattern("d 'de' MMMM", br)
    private val dayYear = DateTimeFormatter.ofPattern("d 'de' MMMM 'de' yyyy", br)

    fun time(at: Long, zone: ZoneId = ZoneId.systemDefault()): String = Instant.ofEpochMilli(at).atZone(zone).format(clock)

    fun rows(list: List<Entry>, zone: ZoneId = ZoneId.systemDefault()): List<ChatRow> = buildList {
        val seen = HashSet<LocalDate>()
        var before: Entry? = null
        for (e in list) {
            // Se o relógio do celular voltar, um dia já mostrado não se repete.
            val date = Instant.ofEpochMilli(e.at).atZone(zone).toLocalDate()
            val newDay = seen.add(date)
            if (newDay) add(ChatRow.Day(date))
            add(ChatRow.Item(e, newDay || before?.kind != e.kind || before?.name != e.name))
            before = e
        }
    }

    fun label(date: LocalDate, today: LocalDate): String = when {
        date == today -> "Hoje"
        date == today.minusDays(1) -> "Ontem"
        date.year == today.year -> date.format(day)
        else -> date.format(dayYear)
    }

    fun duration(ms: Long): String {
        val min = ms / 60_000
        return when {
            min < 1 -> "menos de 1 min"
            min < 60 -> "$min min"
            min % 60 == 0L -> "${min / 60} h"
            else -> "${min / 60} h ${min % 60} min"
        }
    }

    fun summary(ms: Long, names: Collection<String>, hearts: Int = 0): String {
        val people = when (names.size) {
            0 -> "ninguém assistiu"
            1 -> "1 pessoa assistiu"
            else -> "${names.size} pessoas assistiram"
        }
        val who = if (names.isEmpty()) "" else ": " + names.take(6).joinToString() + if (names.size > 6) " e mais ${names.size - 6}" else ""
        val love = when (hearts) { 0 -> ""; 1 -> "\n1 coração recebido"; else -> "\n$hearts corações recebidos" }
        return "Durou ${duration(ms)}, $people$who$love"
    }
}
