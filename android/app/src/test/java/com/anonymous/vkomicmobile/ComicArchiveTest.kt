package com.anonymous.vkomicmobile

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.util.Random
import java.util.zip.CRC32
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/** Archives come from a public forum: whatever they hold, reading them ends in pages or in an IOException. */
class ComicArchiveTest {
    @get:Rule val temp = TemporaryFolder()

    private class BytesSource(private val bytes: ByteArray) : RandomSource {
        var closed = false
        override val size = bytes.size.toLong()
        override fun read(position: Long, buffer: ByteArray, offset: Int, length: Int): Int {
            if (position >= bytes.size) return -1
            val n = minOf(length, (bytes.size - position).toInt())
            System.arraycopy(bytes, position.toInt(), buffer, offset, n)
            return n
        }
        override fun close() { closed = true }
    }

    private fun image(seed: Int, size: Int = 5_000) = ByteArray(size).also { Random(seed.toLong()).nextBytes(it) }

    private fun zip(vararg entries: Pair<String, ByteArray>, stored: Boolean = false): ByteArray {
        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { zip ->
            for ((name, data) in entries) {
                val entry = ZipEntry(name)
                if (stored) {
                    entry.method = ZipEntry.STORED
                    entry.size = data.size.toLong()
                    entry.compressedSize = data.size.toLong()
                    entry.crc = CRC32().apply { update(data) }.value
                }
                zip.putNextEntry(entry)
                zip.write(data)
                zip.closeEntry()
            }
        }
        return out.toByteArray()
    }

    private fun le(value: Long, bytes: Int) = ByteArray(bytes) { (value shr (8 * it)).toByte() }
    private fun crc(data: ByteArray) = CRC32().apply { update(data) }.value
    private fun vint(value: Long): ByteArray = if (value < 128) le(value, 1) else le((value and 127) or 128, 1) + vint(value shr 7)

    /** A RAR4 whose files are stored uncompressed. */
    private fun rar4(solid: Boolean, vararg entries: Pair<String, ByteArray>): ByteArray {
        fun block(type: Int, flags: Int, body: ByteArray): ByteArray {
            val rest = le(type.toLong(), 1) + le(flags.toLong(), 2) + le(7L + body.size, 2) + body
            return le(crc(rest) and 0xFFFF, 2) + rest
        }
        var out = byteArrayOf(0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x00) + block(0x73, if (solid) 8 else 0, ByteArray(6))
        entries.forEachIndexed { i, (name, data) ->
            val size = le(data.size.toLong(), 4)
            val body = size + size + le(3, 1) + le(crc(data), 4) + le(0x5A000000, 4) + le(20, 1) + le(0x30, 1) +
                le(name.length.toLong(), 2) + le(0x81A4, 4) + name.toByteArray()
            out += block(0x74, 0x8000 or (if (solid && i > 0) 0x10 else 0), body) + data
        }
        return out + block(0x7B, 0x4000, ByteArray(0))
    }

    /** The same in RAR5. */
    private fun rar5(solid: Boolean, vararg entries: Pair<String, ByteArray>): ByteArray {
        fun block(body: ByteArray): ByteArray {
            val rest = vint(body.size.toLong()) + body
            return le(crc(rest), 4) + rest
        }
        var out = byteArrayOf(0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x01, 0x00) + block(vint(1) + vint(0) + vint(if (solid) 4 else 0))
        entries.forEachIndexed { i, (name, data) ->
            val size = vint(data.size.toLong())
            val body = vint(2) + vint(2) + size + vint(4) + size + vint(0x81A4) + le(crc(data), 4) +
                vint(if (solid && i > 0) 0x40 else 0) + vint(1) + vint(name.length.toLong()) + name.toByteArray()
            out += block(body) + data
        }
        return out + block(vint(5) + vint(0) + vint(0))
    }

    private fun rars(vararg entries: Pair<String, ByteArray>) =
        listOf(rar4(false, *entries), rar4(true, *entries), rar5(false, *entries), rar5(true, *entries))

    private fun refuses(block: () -> Unit) {
        try {
            block()
        } catch (_: IOException) {
            return
        }
        fail("An IOException was expected")
    }

    /** Opens an archive and reads all its pages, as the reader would. */
    private fun readAll(archive: ComicArchive) = archive.use { a -> a.pageNames.indices.map { i -> a.openPage(i).use { it.readBytes() } } }

    @Test fun readsPagesInNaturalOrder() {
        for (stored in listOf(false, true)) {
            val bytes = zip(
                "Album/page10.jpg" to image(10), "Album/page2.jpg" to image(2), "Album/page1.PNG" to image(1),
                "Album/notes.txt" to image(99), "__MACOSX/Album/._page1.jpg" to image(98), stored = stored,
            )
            ZipComicArchive(BytesSource(bytes)).use { zip ->
                assertEquals(listOf("Album/page1.PNG", "Album/page2.jpg", "Album/page10.jpg"), zip.pageNames)
                assertArrayEquals(image(1), zip.openPage(0).use { it.readBytes() })
                assertArrayEquals(image(10), zip.openPage(2).use { it.readBytes() })
                assertArrayEquals(image(2), zip.openPage(1).use { it.readBytes() })
            }
        }
    }

    @Test fun readsAZipPrecededByOtherData() {
        val bytes = ByteArray(1234) { 7 } + zip("1.jpg" to image(1))
        assertArrayEquals(image(1), readAll(ZipComicArchive(BytesSource(bytes))).single())
    }

    @Test fun readsAFileThroughItsChannel() {
        val file = temp.newFile("a.cbz").apply { writeBytes(zip("1.jpg" to image(1), "2.jpg" to image(2))) }
        val input = FileInputStream(file)
        assertEquals(2, readAll(ZipComicArchive(ChannelSource(input.channel, input))).size)
        assertTrue("the file must be closed, or it could not be deleted", file.delete())
    }

    @Test fun stopsAZipBomb() {
        val limits = ArchiveLimits(maxPageBytes = 1_000_000)
        val bytes = zip("1.jpg" to ByteArray(50_000_000))
        assertTrue(bytes.size < 100_000)
        ZipComicArchive(BytesSource(bytes), limits).use { zip ->
            refuses { zip.openPage(0).use { it.readBytes() } }
        }
    }

    @Test fun refusesTooManyFiles() {
        val bytes = zip(*(1..200).map { "$it.jpg" to ByteArray(1) }.toTypedArray())
        refuses { ZipComicArchive(BytesSource(bytes), ArchiveLimits(maxEntries = 100)) }
    }

    @Test fun refusesAnArchiveWithoutImagesAndClosesIt() {
        val source = BytesSource(zip("readme.txt" to image(1)))
        try {
            ZipComicArchive(source)
            fail()
        } catch (_: NoPagesException) {
        }
        assertTrue(source.closed)
    }

    /** Names are never used as paths: "../" in an archive writes nothing outside the cache. */
    @Test fun ignoresPathsInNames() {
        val bytes = zip("../../../../evil.jpg" to image(1), "/etc/evil2.jpg" to image(2))
        assertEquals(2, readAll(ZipComicArchive(BytesSource(bytes))).size)
        assertFalse(File(temp.root, "../evil.jpg").exists())
    }

    @Test fun readsRar4AndRar5() {
        val entries = arrayOf("A/10.jpg" to image(10), "A/2.jpg" to image(2), "A/info.txt" to image(99), "A/1.jpg" to image(1))
        for (bytes in rars(*entries)) {
            assertTrue(isRarHeader(bytes, 8))
            for (dir in listOf(null, temp.newFolder())) {
                RarComicArchive(BytesSource(bytes), dir).use { rar ->
                    assertEquals(listOf("A/1.jpg", "A/2.jpg", "A/10.jpg"), rar.pageNames)
                    for (i in listOf(0, 2, 1, 0)) {
                        assertArrayEquals(image(listOf(1, 2, 10)[i]), rar.openPage(i).use { it.readBytes() })
                    }
                }
            }
        }
    }

    @Test fun limitsRars() {
        for (bytes in rars("1.jpg" to image(1), "2.jpg" to image(2))) {
            refuses { readAll(RarComicArchive(BytesSource(bytes), temp.newFolder(), ArchiveLimits(maxPageBytes = 1_000))) }
            refuses { RarComicArchive(BytesSource(bytes), null, ArchiveLimits(maxEntries = 1)) }
            refuses { readAll(RarComicArchive(BytesSource(bytes.copyOf(bytes.size - 2_000)), temp.newFolder())) }
        }
        val solid = rar5(true, "1.jpg" to image(1), "2.jpg" to image(2))
        refuses { RarComicArchive(BytesSource(solid), temp.newFolder(), ArchiveLimits(maxUnpackedBytes = 9_000)) }
        refuses { readAll(RarComicArchive(BytesSource(solid), temp.newFolder(), ArchiveLimits(minFreeBytes = Long.MAX_VALUE))) }
    }

    /** Unpacked files are named after the page number, whatever the archive calls them. */
    @Test fun writesOnlyInItsFolder() {
        for (bytes in rars("../../evil.jpg" to image(1), "..\\..\\evil.jpg" to image(2), "/evil.jpg" to image(3))) {
            val root = temp.newFolder()
            val dir = File(root, "open_album")
            runCatching { readAll(RarComicArchive(BytesSource(bytes), dir)) }
            assertTrue(root.walk().filter { it.isFile }.all { it.parentFile == dir && it.name.startsWith("page_") })
        }
    }

    /** One damaged page does not prevent reading the others. */
    @Test fun readsAroundADamagedPage() {
        for (bytes in rars("1.jpg" to image(1), "2.jpg" to image(2), "3.jpg" to image(3))) {
            val at = bytes.size - 7_500 // In the second image.
            bytes[at] = (bytes[at] + 1).toByte()
            RarComicArchive(BytesSource(bytes), temp.newFolder()).use { rar ->
                assertArrayEquals(image(3), rar.openPage(2).use { it.readBytes() })
                assertArrayEquals(image(1), rar.openPage(0).use { it.readBytes() })
                refuses { rar.openPage(1) }
            }
        }
    }

    @Test(timeout = 120_000) fun survivesDamagedRars() {
        for (good in rars(*(1..4).map { "$it.jpg" to image(it, 300) }.toTypedArray())) {
            survives(good, rounds = 2_000) { RarComicArchive(BytesSource(it), temp.newFolder(), ArchiveLimits(maxPageBytes = 2_000_000)) }
        }
    }

    @Test(timeout = 120_000) fun survivesDamagedZips() {
        val good = zip(*(1..5).map { "$it.jpg" to image(it, 600) }.toTypedArray())
        survives(good, rounds = 20_000) { ZipComicArchive(BytesSource(it), ArchiveLimits(maxPageBytes = 2_000_000)) }
    }

    @Test(timeout = 120_000) fun survivesDamagedRarHeaders() {
        val random = Random(5)
        val rar4 = byteArrayOf(0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x00)
        val rar5 = byteArrayOf(0x52, 0x61, 0x72, 0x21, 0x1A, 0x07, 0x01, 0x00)
        repeat(3_000) {
            val bytes = (if (it % 2 == 0) rar4 else rar5) + ByteArray(random.nextInt(400)).also(random::nextBytes)
            refuses { readAll(RarComicArchive(BytesSource(bytes))) }
        }
    }

    /**
     * Compressed and hostile RAR files: reads every .rar of the folder named by
     * VKOMIC_RAR_SAMPLES (junrar's own test resources, for instance), whole then
     * damaged. Passes when the variable is not set.
     */
    @Test(timeout = 1_200_000) fun survivesRealRars() {
        val folder = File(System.getenv("VKOMIC_RAR_SAMPLES") ?: return)
        val limits = ArchiveLimits(maxPageBytes = 20_000_000)
        val everything = { _: String -> true }
        for (sample in folder.walk().filter { it.extension == "rar" }.sorted()) {
            val bytes = sample.readBytes()
            val started = System.currentTimeMillis()
            val direct = try {
                readAll(RarComicArchive(BytesSource(bytes), null, limits, everything))
            } catch (e: IOException) {
                println("RAR ${sample.name}: refused (${e.message})")
                null
            }
            if (direct != null) {
                RarComicArchive(BytesSource(bytes), temp.newFolder(), limits, everything).use { rar ->
                    for (i in rar.pageNames.indices.shuffled(Random(1))) {
                        assertArrayEquals("${sample.name} entry $i", direct[i], rar.openPage(i).use { it.readBytes() })
                    }
                }
                println("RAR ${sample.name}: ${direct.size} files, ${direct.sumOf { it.size }} bytes")
            }
            survives(bytes, rounds = if (bytes.size < 10_000) 300 else 15) {
                RarComicArchive(BytesSource(it), temp.newFolder(), limits, everything)
            }
            println("    ${System.currentTimeMillis() - started} ms")
        }
    }

    /** Changes a few bytes or cuts the file, over and over. */
    private fun survives(good: ByteArray, rounds: Int, open: (ByteArray) -> ComicArchive) {
        val random = Random(42)
        repeat(rounds) {
            var bytes = good.copyOf()
            repeat(1 + random.nextInt(8)) { bytes[random.nextInt(bytes.size)] = random.nextInt(256).toByte() }
            if (random.nextInt(4) == 0) bytes = bytes.copyOf(random.nextInt(bytes.size))
            try {
                readAll(open(bytes))
            } catch (_: IOException) {
            }
        }
    }
}
