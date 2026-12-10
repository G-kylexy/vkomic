package com.anonymous.vkomicmobile

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import net.sf.sevenzipjbinding.ExtractAskMode
import net.sf.sevenzipjbinding.ExtractOperationResult
import net.sf.sevenzipjbinding.IArchiveExtractCallback
import net.sf.sevenzipjbinding.IInArchive
import net.sf.sevenzipjbinding.IInStream
import net.sf.sevenzipjbinding.ISeekableStream
import net.sf.sevenzipjbinding.ISequentialOutStream
import net.sf.sevenzipjbinding.PropID
import net.sf.sevenzipjbinding.SevenZip
import net.sf.sevenzipjbinding.SevenZipException
import net.sf.sevenzipjbinding.impl.RandomAccessFileInStream
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.util.Locale
import java.util.zip.ZipFile
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.sqrt

/**
 * Pages of an album, whatever its format. A page measures pageSize() units; a
 * matrix maps those units onto the output bitmap (null: the page fills it).
 * Not thread-safe: callers synchronize on the source.
 */
interface PageSource : Closeable {
    val pageCount: Int
    /** Width and height of a page, in the units render() matrices use. */
    fun pageSize(index: Int): Pair<Int, Int>
    fun render(index: Int, bitmap: Bitmap, matrix: Matrix?)
}

class PdfPageSource(
    private val pfd: ParcelFileDescriptor,
    private val renderer: PdfRenderer,
) : PageSource {
    private val sizes = HashMap<Int, Pair<Int, Int>>()

    override val pageCount: Int get() = renderer.pageCount

    override fun pageSize(index: Int): Pair<Int, Int> = sizes.getOrPut(index) {
        val page = renderer.openPage(index)
        try { Pair(page.width, page.height) } finally { page.close() }
    }

    override fun render(index: Int, bitmap: Bitmap, matrix: Matrix?) {
        val page = renderer.openPage(index)
        try {
            page.render(bitmap, null, matrix, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
        } finally {
            page.close()
        }
    }

    override fun close() {
        renderer.close()
        pfd.close()
    }
}

class NoPagesException : IllegalStateException("No image in this archive")

private val IMAGE_EXTENSIONS = setOf("jpg", "jpeg", "png", "webp", "gif", "bmp", "avif", "heic", "heif")

/** An image of the archive, outside macOS metadata and hidden files. */
private fun isPageName(rawName: String): Boolean {
    val name = rawName.replace('\\', '/')
    if (name.startsWith("__MACOSX/")) return false
    val base = name.substringAfterLast('/')
    if (base.startsWith(".")) return false
    return base.substringAfterLast('.', "").lowercase(Locale.ROOT) in IMAGE_EXTENSIONS
}

/** Compares names with their runs of digits read as numbers ("page2" before "page10"). */
private val naturalOrder = Comparator<String> { a, b ->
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

/**
 * A comic book archive: one image per page, in the natural order of their
 * names. Pages measure their image's pixels.
 */
abstract class ImagePageSource : PageSource {
    /** Name of each page's image, for error messages. */
    protected abstract fun pageName(index: Int): String
    protected abstract fun openPage(index: Int): InputStream
    protected abstract fun closeArchive()

    private val sizes = HashMap<Int, Pair<Int, Int>>()
    // The last page decoded, with its sample size: zoom patches and panels of
    // the same page do not decode the image again.
    private var decoded: Bitmap? = null
    private var decodedKey: Pair<Int, Int>? = null

    override fun pageSize(index: Int): Pair<Int, Int> = sizes.getOrPut(index) {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        openPage(index).use { BitmapFactory.decodeStream(it, null, options) }
        if (options.outWidth <= 0 || options.outHeight <= 0) {
            throw IllegalStateException("Unreadable image: ${pageName(index)}")
        }
        Pair(options.outWidth, options.outHeight)
    }

    private fun decode(index: Int, sampleSize: Int): Bitmap {
        val key = Pair(index, sampleSize)
        decoded?.let { if (decodedKey == key && !it.isRecycled) return it }
        decoded?.recycle()
        decoded = null
        val options = BitmapFactory.Options().apply {
            inSampleSize = sampleSize
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        val bitmap = openPage(index).use { BitmapFactory.decodeStream(it, null, options) }
            ?: throw IllegalStateException("Unreadable image: ${pageName(index)}")
        decoded = bitmap
        decodedKey = key
        return bitmap
    }

    override fun render(index: Int, bitmap: Bitmap, matrix: Matrix?) {
        val (pageW, pageH) = pageSize(index)
        val toOutput = matrix ?: Matrix().apply {
            setScale(bitmap.width.toFloat() / pageW, bitmap.height.toFloat() / pageH)
        }
        // Output pixels per image pixel. The image is decoded at the largest
        // power-of-two reduction that still gives at least that many pixels.
        val values = FloatArray(9).also { toOutput.getValues(it) }
        val scale = max(
            sqrt(values[Matrix.MSCALE_X] * values[Matrix.MSCALE_X] + values[Matrix.MSKEW_Y] * values[Matrix.MSKEW_Y]),
            sqrt(values[Matrix.MSKEW_X] * values[Matrix.MSKEW_X] + values[Matrix.MSCALE_Y] * values[Matrix.MSCALE_Y]),
        )
        var sampleSize = 1
        while (scale > 0f && sampleSize * 2 * abs(scale) <= 1f) sampleSize *= 2

        val image = decode(index, sampleSize)
        val drawMatrix = Matrix().apply {
            setScale(pageW.toFloat() / image.width, pageH.toFloat() / image.height)
            postConcat(toOutput)
        }
        Canvas(bitmap).drawBitmap(image, drawMatrix, Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG))
    }

    override fun close() {
        decoded?.recycle()
        decoded = null
        closeArchive()
    }
}

/** A .cbz: a zip of images. */
class CbzPageSource(
    private val zip: ZipFile,
    private val pfd: ParcelFileDescriptor?,
) : ImagePageSource() {

    private val entries = zip.entries().asSequence()
        .filter { !it.isDirectory && isPageName(it.name) }
        .sortedWith(compareBy(naturalOrder) { it.name })
        .toList()

    init {
        if (entries.isEmpty()) {
            close()
            throw NoPagesException()
        }
    }

    override val pageCount: Int get() = entries.size
    override fun pageName(index: Int): String = entries[index].name
    override fun openPage(index: Int): InputStream = zip.getInputStream(entries[index])

    override fun closeArchive() {
        try { zip.close() } finally { pfd?.close() }
    }
}

/**
 * An archive of images read through 7-Zip: RAR (RAR4 or RAR5) or zip, whatever
 * its extension. Pages of a solid archive can only be unpacked from its start,
 * so those are all unpacked to the cache in one pass, the first time a page is
 * asked for.
 */
class ArchivePageSource(
    private val inStream: IInStream,
    private val pfd: ParcelFileDescriptor?,
    /** Prefix of the files a solid archive is unpacked to. */
    private val unpackPrefix: File,
    /** False: pages of a solid archive are unpacked one by one (enough for a cover). */
    private val unpackSolid: Boolean = true,
) : ImagePageSource() {

    private val archive: IInArchive
    /** Archive item index of each page, in reading order. */
    private val items: List<Int>
    private val names: List<String>
    private val solid: Boolean
    // The last page unpacked: its size is read, then the page decoded.
    private var lastBytes: Pair<Int, ByteArray>? = null

    init {
        try {
            archive = SevenZip.openInArchive(null, inStream)
            val pages = (0 until archive.numberOfItems)
                .filter { archive.getProperty(it, PropID.IS_FOLDER) != true }
                .mapNotNull { i -> archive.getStringProperty(i, PropID.PATH)?.let { Pair(i, it) } }
                .filter { isPageName(it.second) }
                .sortedWith(compareBy(naturalOrder) { it.second })
            items = pages.map { it.first }
            names = pages.map { it.second }
            solid = archive.getArchiveProperty(PropID.SOLID) == true
        } catch (e: Exception) {
            closeQuietly()
            throw e
        }
        if (items.isEmpty()) {
            close()
            throw NoPagesException()
        }
    }

    override val pageCount: Int get() = items.size
    override fun pageName(index: Int): String = names[index]

    private fun unpackedFile(index: Int) = File(unpackPrefix.path + "_$index")

    override fun openPage(index: Int): InputStream {
        if (solid && unpackSolid) {
            if (unpackedFile(index).length() == 0L) unpackAll()
            return unpackedFile(index).inputStream()
        }
        lastBytes?.let { (i, bytes) -> if (i == index) return ByteArrayInputStream(bytes) }
        val buffer = ByteArrayOutputStream()
        val result = archive.extractSlow(items[index]) { data -> buffer.write(data); data.size }
        if (result != ExtractOperationResult.OK) throw IllegalStateException("Cannot unpack ${names[index]}: $result")
        val bytes = buffer.toByteArray()
        lastBytes = Pair(index, bytes)
        return ByteArrayInputStream(bytes)
    }

    /** Unpacks every page of a solid archive in one pass, each under a temporary name first. */
    private fun unpackAll() {
        val pageOfItem = items.withIndex().associate { (page, item) -> item to page }
        var output: OutputStream? = null
        var current = -1
        val finish = {
            output?.close()
            output = null
            if (current >= 0) File(unpackedFile(current).path + ".part").renameTo(unpackedFile(current))
            current = -1
        }
        archive.extract(items.sorted().toIntArray(), false, object : IArchiveExtractCallback {
            override fun getStream(index: Int, mode: ExtractAskMode): ISequentialOutStream? {
                if (mode != ExtractAskMode.EXTRACT) return null
                val page = pageOfItem[index] ?: return null
                current = page
                val stream = FileOutputStream(File(unpackedFile(page).path + ".part"))
                output = stream
                return ISequentialOutStream { data -> stream.write(data); data.size }
            }

            override fun prepareOperation(mode: ExtractAskMode) {}

            override fun setOperationResult(result: ExtractOperationResult) {
                if (result == ExtractOperationResult.OK) {
                    finish()
                } else {
                    output?.close()
                    output = null
                    current = -1
                }
            }

            override fun setTotal(total: Long) {}
            override fun setCompleted(complete: Long) {}
        })
        output?.close()
    }

    private fun closeQuietly() {
        try { inStream.close() } catch (_: Exception) { }
        try { pfd?.close() } catch (_: Exception) { }
    }

    override fun closeArchive() {
        try { archive.close() } catch (_: Exception) { }
        closeQuietly()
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

/** The file behind a descriptor, opened again without copying it, when the system allows. */
/**
 * 7-Zip input read straight from an open file descriptor. Opening the
 * descriptor again by its /proc path is refused for shared storage
 * (EACCES), and copying a 300 MB album first is slow.
 */
class ChannelInStream(private val pfd: ParcelFileDescriptor) : IInStream {
    private val input = FileInputStream(pfd.fileDescriptor)
    private val channel: FileChannel = input.channel

    override fun seek(offset: Long, seekOrigin: Int): Long {
        try {
            val base = when (seekOrigin) {
                ISeekableStream.SEEK_SET -> 0L
                ISeekableStream.SEEK_CUR -> channel.position()
                ISeekableStream.SEEK_END -> channel.size()
                else -> throw SevenZipException("Bad seek origin $seekOrigin")
            }
            channel.position(base + offset)
            return channel.position()
        } catch (e: IOException) {
            throw SevenZipException("Seek failed", e)
        }
    }

    override fun read(data: ByteArray): Int {
        try {
            if (data.isEmpty()) return 0
            val n = channel.read(ByteBuffer.wrap(data))
            return if (n < 0) 0 else n
        } catch (e: IOException) {
            throw SevenZipException("Read failed", e)
        }
    }

    override fun close() {
        input.close()
    }
}

/** Opens an archive from a SAF descriptor without copying it; the source owns [pfd]. */
fun openArchiveFromDescriptor(pfd: ParcelFileDescriptor, unpackPrefix: File, unpackSolid: Boolean = true): ArchivePageSource =
    ArchivePageSource(ChannelInStream(pfd), pfd, unpackPrefix, unpackSolid)

/** Opens an archive file through 7-Zip. */
fun openArchiveFile(file: File, unpackPrefix: File): ArchivePageSource =
    ArchivePageSource(RandomAccessFileInStream(RandomAccessFile(file, "r")), null, unpackPrefix)
