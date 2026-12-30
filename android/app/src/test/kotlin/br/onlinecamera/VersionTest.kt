package br.onlinecamera

import org.junit.Assert.assertEquals
import org.junit.Test

class VersionTest {
    @Test
    fun comparaNumeroPorNumero() {
        for ((other, mine, newer) in listOf(
            Triple("0.10", "0.9", true), Triple("0.9", "0.10", false), Triple("0.11", "0.11", false),
            Triple("1.0", "0.11", true), Triple("0.11.1", "0.11", true), Triple("0.11", "0.11.0", false), Triple("x", "0.1", false),
        )) assertEquals("$other e $mine", newer, isNewer(other, mine))
    }
}
