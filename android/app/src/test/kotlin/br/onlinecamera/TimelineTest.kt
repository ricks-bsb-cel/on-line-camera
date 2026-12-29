package br.onlinecamera

import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime

class TimelineTest {
    private val zone = ZoneId.of("America/Sao_Paulo")
    private fun at(d: Int, h: Int, m: Int) = ZonedDateTime.of(2026, 3, d, h, m, 0, 0, zone).toInstant().toEpochMilli()
    private var n = 0
    private fun msg(at: Long, name: String, kind: Kind = Kind.RECEIVED) = Entry("${n++}", at, kind, name, "oi")

    @Test fun `separa dias e agrupa mensagens da mesma pessoa`() {
        val rows = Timeline.rows(
            listOf(msg(at(1, 23, 59), "Ana"), msg(at(2, 0, 1), "Ana"), msg(at(2, 0, 2), "Ana"), msg(at(2, 0, 3), "", Kind.SENT), msg(at(2, 0, 4), "Ana")),
            zone,
        )
        assertEquals(listOf(LocalDate.of(2026, 3, 1), LocalDate.of(2026, 3, 2)), rows.filterIsInstance<ChatRow.Day>().map { it.date })
        assertEquals(listOf(true, true, false, true, true), rows.filterIsInstance<ChatRow.Item>().map { it.first })
        assertEquals(rows.size, rows.map { it.key }.toSet().size)
    }

    @Test fun `relogio atrasado nao repete o dia`() {
        val rows = Timeline.rows(listOf(msg(at(2, 0, 1), "Ana"), msg(at(1, 23, 0), "Ana"), msg(at(2, 0, 2), "Ana")), zone)
        assertEquals(rows.size, rows.map { it.key }.toSet().size)
    }

    @Test fun `textos`() {
        val today = LocalDate.of(2026, 3, 2)
        assertEquals("Hoje", Timeline.label(today, today))
        assertEquals("Ontem", Timeline.label(LocalDate.of(2026, 3, 1), today))
        assertEquals("28 de fevereiro", Timeline.label(LocalDate.of(2026, 2, 28), today))
        assertEquals("31 de dezembro de 2025", Timeline.label(LocalDate.of(2025, 12, 31), today))
        assertEquals("menos de 1 min", Timeline.duration(59_000))
        assertEquals("1 h 5 min", Timeline.duration(65 * 60_000L))
        assertEquals("Durou 42 min, 2 pessoas assistiram: Ana, Beto", Timeline.summary(42 * 60_000L, listOf("Ana", "Beto")))
        assertEquals("Durou 2 h, ninguém assistiu", Timeline.summary(120 * 60_000L, emptyList()))
    }
}
