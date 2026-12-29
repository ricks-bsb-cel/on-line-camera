package br.onlinecamera

import org.junit.Assert.assertArrayEquals
import org.junit.Test
import java.nio.ByteBuffer

class SnapshotTest {
    @Test fun `junta os planos ignorando a sobra de cada linha`() {
        val y = ByteBuffer.wrap(byteArrayOf(1, 2, 99, 3, 4, 99))
        val out = Snapshot.nv21(2, 2, y, 3, ByteBuffer.wrap(byteArrayOf(5, 99)), 2, ByteBuffer.wrap(byteArrayOf(6, 99)), 2)
        assertArrayEquals(byteArrayOf(1, 2, 3, 4, 6, 5), out)
    }
}
