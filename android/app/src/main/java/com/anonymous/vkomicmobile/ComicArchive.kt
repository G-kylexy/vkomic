package com.anonymous.vkomicmobile

import com.github.junrar.Archive
import com.github.junrar.ArchiveOptions
import com.github.junrar.io.SeekableReadOnlyByteChannel
import com.github.junrar.rarfile.FileHeader
import com.github.junrar.volume.Volume
import com.github.junrar.volume.VolumeManager
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.EOFException
import java.io.File
import java.io.FileOutputStream
import java.io.FilterOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.charset.CharacterCodingException
import java.util.Locale
import java.util.zip.Inflater
import java.util.zip.InflaterInputStream

/*
 * Comic book archives (.cbz, .cbr) come from a forum where anyone can post, so
 * they are read as hostile files:
 *  - only memory-safe code parses them (Kotlin here for zip, junrar for RAR):
 *    no native unpacker runs inside the app, which holds the VK token;
 *  - everything a file declares is checked and capped before it is used;
 *  - entry names are only sorted and displayed, never used to build a path.
 * This file has no Android dependency, so that it can be tested on a computer.
 */

/** What an archive may cost. Far above a real album, far below what hurts the device. */
data class ArchiveLimits(
    val maxEntries: Int = 20_000,
    /** Size of one unpacked image. */
    val maxPageBytes: Long = 100L * 1024 * 1024,
    /** Size of all the entries of a solid archive, unpacked to the cache. */
    val maxUnpackedBytes: Long = 3L * 1024 * 1024 * 1024,
    /** Space always left free on the device while unpacking. */
    val minFreeBytes: Long = 200L * 1024 * 1024,
    /** Memory a RAR may ask for its dictionary. */
    val maxDictionaryBytes: Long = 128L * 1024 * 1024,
    val maxDirectoryBytes: Long = 16L * 1024 * 1024,
)

class NoPagesException : IOException("No image in this archive")
class ArchiveLimitException(message: String) : IOException(message)

/** The images of an archive, in reading order. Not thread-safe. */
interface ComicArchive : Closeable {
    val pageNames: List<String>
    fun openPage(index: Int): InputStream
}

/** A file read at any position. */
interface RandomSource : Closeable {
    val size: Long
    /** Reads up to [length] bytes at [position]; -1 at the end of the file. */
    fun read(position: Long, buffer: ByteArray, offset: Int, length: Int): Int
}

class ChannelSource(private val channel: FileChannel, private val owner: Closeable) : RandomSource {
    override val size: Long = channel.size()

    override fun read(position: Long, buffer: ByteArray, offset: Int, length: Int): Int =
        if (length == 0) 0 else channel.read(ByteBuffer.wrap(buffer, offset, length), position)

    override fun close() = owner.close()
}

private fun RandomSource.readFully(position: Long, length: Int): ByteArray {
    if (position < 0 || position + length > size) throw EOFException("Truncated archive")
    val bytes = ByteArray(length)
    var done = 0
    while (done < length) {
        val n = read(position + done, bytes, done, length - done)
        if (n <= 0) throw EOFException("Truncated archive")
        done += n
    }
    return bytes
}

private val IMAGE_EXTENSIONS = setOf("jpg", "jpeg", "png", "webp", "gif", "bmp", "avif", "heic", "heif")

/** An image of the archive, outside macOS metadata and hidden files. */
internal fun isPageName(rawName: String): Boolean {
    val name = rawName.replace('\\', '/')
    if (name.startsWith("__MACOSX/")) return false
    val base = name.substringAfterLast('/')
    if (base.startsWith(".")) return false
    return base.substringAfterLast('.', "").lowercase(Locale.ROOT) in IMAGE_EXTENSIONS
}

/** Compares names with their runs of digits read as numbers ("page2" before "page10"). */
internal val naturalOrder = Comparator<String> { a, b ->
    val x = a.replace('\\', '/').lowercase(Locale.ROOT)
    val y = b.replace('\\', '/').lowercase(Locale.ROOT)
    var i = 0
    var j = 0
    while (i < x.length && j < y.length) {
        val cx = x[i]
        val cy = y[j]
        if (cx.isDigit() && cy.isDigit()) {
            val si = i
            val sj = j
            while (i < x.length && x[i].isDigit()) i++
            while (j < y.length && y[j].isDigit()) j++
            val nx = x.substring(si, i).trimStart('0')
            val ny = y.substring(sj, j).trimStart('0')
            if (nx.length != ny.length) return@Comparator nx.length - ny.length
            val cmp = nx.compareTo(ny)
            if (cmp != 0) return@Comparator cmp
        } else {
            if (cx != cy) return@Comparator cx - cy
            i++
            j++
        }
    }
    (x.length - i) - (y.length - j)
}

/** Fails as soon as more than [limit] bytes come out, whatever size the archive declared. */
private class LimitedInputStream(private val input: InputStream, private val limit: Long) : InputStream() {
    private var count = 0L

    private fun counted(n: Int): Int {
        if (n > 0) {
            count += n
            if (count > limit) throw ArchiveLimitException("Image too large")
        }
        return n
    }

    override fun read(): Int = input.read().also { if (it >= 0) counted(1) }
    override fun read(b: ByteArray, off: Int, len: Int): Int = counted(input.read(b, off, len))
    override fun close() = input.close()
}

private class LimitedOutputStream(out: OutputStream, private val limit: Long) : FilterOutputStream(out) {
    var count = 0L
        private set

    private fun add(n: Int) {
        count += n
        if (count > limit) throw ArchiveLimitException("Image too large")
    }

    override fun write(b: Int) {
        add(1)
        out.write(b)
    }

    override fun write(b: ByteArray, off: Int, len: Int) {
        add(len)
        out.write(b, off, len)
    }
}

/**
 * A zip read where it is, through its central directory. java.util.zip.ZipFile
 * only takes a path, which shared storage does not give, and copying a 300 MB
 * album first is slow.
 */
class ZipComicArchive(
    private val source: RandomSource,
    private val limits: ArchiveLimits = ArchiveLimits(),
) : ComicArchive {

    private class Entry(val name: String, val method: Int, val compressedSize: Long, val headerOffset: Long)

    private val pages: List<Entry>

    init {
        try {
            pages = readDirectory().sortedWith(compareBy(naturalOrder) { it.name })
            if (pages.isEmpty()) throw NoPagesException()
        } catch (e: Throwable) {
            runCatching { source.close() }
            throw e
        }
    }

    override val pageNames: List<String> get() = pages.map { it.name }

    private fun u16(b: ByteArray, at: Int) = (b[at].toInt() and 0xFF) or ((b[at + 1].toInt() and 0xFF) shl 8)
    private fun u32(b: ByteArray, at: Int) = u16(b, at).toLong() or (u16(b, at + 2).toLong() shl 16)

    private fun readDirectory(): List<Entry> {
        val tailLength = minOf(source.size, (END_SIZE + 0xFFFF).toLong()).toInt()
        if (tailLength < END_SIZE) throw IOException("Not a zip archive")
        val tailStart = source.size - tailLength
        val tail = source.readFully(tailStart, tailLength)
        val end = (tailLength - END_SIZE downTo 0).firstOrNull {
            u32(tail, it) == END_SIGNATURE && it + END_SIZE + u16(tail, it + 20) <= tailLength
        } ?: throw IOException("Zip directory not found")

        val count = u16(tail, end + 10)
        val directorySize = u32(tail, end + 12)
        val directoryOffset = u32(tail, end + 16)
        if (count == 0xFFFF || directorySize == 0xFFFFFFFFL || directoryOffset == 0xFFFFFFFFL) {
            throw IOException("Zip64 archives are not supported")
        }
        if (count > limits.maxEntries || directorySize > limits.maxDirectoryBytes) {
            throw ArchiveLimitException("Too many files in this archive")
        }
        // Offsets are relative to the zip, which may follow other data in the file.
        val directoryStart = tailStart + end - directorySize
        val shift = directoryStart - directoryOffset
        if (directoryStart < 0 || shift < 0) throw IOException("Damaged zip directory")

        val directory = source.readFully(directoryStart, directorySize.toInt())
        val entries = ArrayList<Entry>()
        var at = 0
        for (i in 0 until count) {
            if (at + ENTRY_SIZE > directory.size || u32(directory, at) != ENTRY_SIGNATURE) {
                throw IOException("Damaged zip directory")
            }
            val flags = u16(directory, at + 8)
            val method = u16(directory, at + 10)
            val nameLength = u16(directory, at + 28)
            val next = at + ENTRY_SIZE + nameLength + u16(directory, at + 30) + u16(directory, at + 32)
            if (next > directory.size) throw IOException("Damaged zip directory")
            val name = decodeName(directory, at + ENTRY_SIZE, nameLength)
            val readable = flags and ENCRYPTED == 0 && (method == STORED || method == DEFLATED)
            if (readable && isPageName(name)) {
                entries.add(Entry(name, method, u32(directory, at + 20), u32(directory, at + 42) + shift))
            }
            at = next
        }
        return entries
    }

    private fun decodeName(bytes: ByteArray, offset: Int, length: Int): String = try {
        Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes, offset, length)).toString()
    } catch (_: CharacterCodingException) {
        String(bytes, offset, length, Charsets.ISO_8859_1)
    }

    override fun openPage(index: Int): InputStream {
        val entry = pages[index]
        val header = source.readFully(entry.headerOffset, LOCAL_SIZE)
        if (u32(header, 0) != LOCAL_SIGNATURE) throw IOException("Damaged zip entry")
        val start = entry.headerOffset + LOCAL_SIZE + u16(header, 26) + u16(header, 28)
        if (start + entry.compressedSize > source.size) throw EOFException("Truncated archive")

        if (entry.method == STORED) {
            return LimitedInputStream(RangeStream(start, entry.compressedSize, 0), limits.maxPageBytes)
        }
        val inflater = Inflater(true)
        // zlib wants one byte after the end of raw deflated data.
        val inflated = object : InflaterInputStream(RangeStream(start, entry.compressedSize, 1), inflater, 64 * 1024) {
            override fun close() {
                super.close()
                inflater.end()
            }
        }
        return LimitedInputStream(inflated, limits.maxPageBytes)
    }

    /** [length] bytes of the file from [start], then [padding] zero bytes. */
    private inner class RangeStream(start: Long, length: Long, private var padding: Int) : InputStream() {
        private var position = start
        private var left = length

        override fun read(): Int {
            val one = ByteArray(1)
            return if (read(one, 0, 1) < 0) -1 else one[0].toInt() and 0xFF
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (len == 0) return 0
            if (left > 0) {
                val n = source.read(position, b, off, minOf(len.toLong(), left).toInt())
                if (n <= 0) throw EOFException("Truncated archive")
                position += n
                left -= n
                return n
            }
            if (padding == 0) return -1
            padding--
            b[off] = 0
            return 1
        }
    }

    override fun close() = source.close()

    private companion object {
        const val END_SIZE = 22
        const val END_SIGNATURE = 0x06054b50L
        const val ENTRY_SIZE = 46
        const val ENTRY_SIGNATURE = 0x02014b50L
        const val LOCAL_SIZE = 30
        const val LOCAL_SIGNATURE = 0x04034b50L
        const val ENCRYPTED = 1
        const val STORED = 0
        const val DEFLATED = 8
    }
}

/**
 * A RAR (RAR4 or RAR5) read by junrar, which is written in Java.
 *
 * In a solid archive an image can only be unpacked after all those before it:
 * the images met on the way are kept in [unpackDir], so that turning the pages
 * unpacks each of them once. Without [unpackDir] (a cover), nothing is kept.
 */
class RarComicArchive internal constructor(
    private val source: RandomSource,
    private val unpackDir: File?,
    private val limits: ArchiveLimits,
    /** The tests also read archives that hold no image. */
    isPage: (String) -> Boolean,
) : ComicArchive {

    constructor(source: RandomSource, unpackDir: File? = null, limits: ArchiveLimits = ArchiveLimits()) :
        this(source, unpackDir, limits, ::isPageName)

    private class Page(val name: String, val header: FileHeader)

    private val archive: Archive
    private val pages: List<Page>
    private val solid: Boolean
    /** Pages of a solid archive in the order of the file, with their reading index. */
    private val fileOrder: List<Int>
    private var nextToUnpack = 0
    private var unpackedBytes = 0L
    /** The last page unpacked: its size is read, then the page decoded. */
    private var last: Pair<Int, ByteArray>? = null

    init {
        try {
            archive = guarded { Archive(SingleVolume(), ArchiveOptions.builder().maxDictionarySize(limits.maxDictionaryBytes).build()) }
            val headers = archive.fileHeaders
            if (headers.size > limits.maxEntries) throw ArchiveLimitException("Too many files in this archive")
            pages = headers
                .filter { !it.isDirectory && !it.isEncrypted && it.redirection == null && isPage(it.fileName) }
                .map { Page(it.fileName, it) }
                .sortedWith(compareBy(naturalOrder) { it.name })
            if (pages.isEmpty()) throw NoPagesException()
            solid = archive.mainHeader?.isSolid == true || headers.any { it.isSolid }
            if (solid) {
                var total = 0L
                for (header in headers) {
                    total += header.fullUnpackSize.coerceAtLeast(0)
                    if (total > limits.maxUnpackedBytes || total < 0) throw ArchiveLimitException("Archive too large")
                }
            }
            val positions = headers.withIndex().associate { (i, header) -> header to i }
            fileOrder = pages.indices.sortedBy { positions[pages[it].header] }
        } catch (e: Throwable) {
            runCatching { source.close() }
            throw e
        }
    }

    override val pageNames: List<String> get() = pages.map { it.name }

    override fun openPage(index: Int): InputStream {
        last?.let { (page, bytes) -> if (page == index) return ByteArrayInputStream(bytes) }
        if (solid && unpackDir != null) {
            val file = unpackedFile(unpackDir, index)
            unpackUpTo(unpackDir, index)
            if (file.length() > 0) return file.inputStream()
        }
        val header = pages[index].header
        val buffer = ByteArrayOutputStream(header.fullUnpackSize.coerceIn(0, limits.maxPageBytes).coerceAtMost(8L * 1024 * 1024).toInt())
        guarded { archive.extractFile(header, LimitedOutputStream(buffer, limits.maxPageBytes)) }
        val bytes = buffer.toByteArray()
        last = Pair(index, bytes)
        return ByteArrayInputStream(bytes)
    }

    private fun unpackedFile(dir: File, index: Int) = File(dir, "page_$index")

    /** Unpacks the solid archive up to a page, going on from where the last call stopped. */
    private fun unpackUpTo(dir: File, index: Int) {
        val target = fileOrder.indexOf(index)
        while (nextToUnpack <= target) {
            val page = fileOrder[nextToUnpack]
            nextToUnpack++
            if (!dir.isDirectory && !dir.mkdirs()) throw IOException("Cannot write to the cache")
            if (dir.usableSpace < limits.minFreeBytes) throw ArchiveLimitException("Not enough free space")
            val partial = File(dir, "page_$page.part")
            try {
                val written = FileOutputStream(partial).use { file ->
                    val output = LimitedOutputStream(file, minOf(limits.maxPageBytes, limits.maxUnpackedBytes - unpackedBytes))
                    guarded { archive.extractFile(pages[page].header, output) }
                    output.count
                }
                unpackedBytes += written
                partial.renameTo(unpackedFile(dir, page))
            } catch (e: IOException) {
                partial.delete()
                // One damaged image does not prevent reading the others.
                if (page == index) throw e
            }
        }
    }

    /** Anything junrar throws on a damaged file, lack of memory included, becomes an IOException. */
    private inline fun <T> guarded(block: () -> T): T = try {
        block()
    } catch (e: IOException) {
        throw e
    } catch (e: OutOfMemoryError) {
        throw ArchiveLimitException("Not enough memory for this archive")
    } catch (e: Throwable) {
        throw IOException("Unreadable RAR archive: ${e.message ?: e.javaClass.simpleName}", e)
    }

    override fun close() {
        last = null
        try { archive.close() } finally { source.close() }
    }

    private inner class SingleVolume : VolumeManager {
        override fun nextVolume(archive: Archive, lastVolume: Volume?): Volume? =
            if (lastVolume != null) null else object : Volume {
                override fun getChannel(): SeekableReadOnlyByteChannel = SourceChannel()
                override fun getLength(): Long = source.size
                override fun getArchive(): Archive = archive
            }
    }

    private inner class SourceChannel : SeekableReadOnlyByteChannel {
        private var position = 0L

        override fun getPosition(): Long = position

        override fun setPosition(pos: Long) {
            if (pos < 0) throw IOException("Bad position in this archive")
            position = pos
        }

        override fun read(): Int {
            val one = ByteArray(1)
            return if (read(one, 0, 1) <= 0) -1 else one[0].toInt() and 0xFF
        }

        override fun read(buffer: ByteArray, off: Int, count: Int): Int {
            val n = source.read(position, buffer, off, count)
            if (n > 0) position += n
            return n
        }

        override fun readFully(buffer: ByteArray, count: Int): Int {
            var done = 0
            while (done < count) {
                val n = read(buffer, done, count - done)
                if (n <= 0) throw EOFException("Truncated archive")
                done += n
            }
            return count
        }

        override fun close() {}
    }
}

/** True for a zip archive ("PK\u0003\u0004"). */
fun isZipHeader(header: ByteArray, length: Int): Boolean =
    length >= 4 && header[0] == 'P'.code.toByte() && header[1] == 'K'.code.toByte() &&
        header[2] == 3.toByte() && header[3] == 4.toByte()

/** True for a RAR archive, RAR4 or RAR5 ("Rar!\u001A\u0007"). */
fun isRarHeader(header: ByteArray, length: Int): Boolean =
    length >= 6 && String(header, 0, 4, Charsets.ISO_8859_1) == "Rar!" &&
        header[4] == 0x1A.toByte() && header[5] == 0x07.toByte()
