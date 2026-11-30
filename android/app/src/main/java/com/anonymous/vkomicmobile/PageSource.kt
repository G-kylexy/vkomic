package com.anonymous.vkomicmobile

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import java.io.Closeable
import java.io.File
import java.util.Locale
import java.util.zip.ZipEntry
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

/**
 * A comic book archive (.cbz): a zip of images, one per page, in the natural
 * order of their names ("page2" before "page10"). Pages measure their image's
 * pixels.
 */
class CbzPageSource(
    private val zip: ZipFile,
    private val pfd: ParcelFileDescriptor?,
) : PageSource {

    companion object {
        private val IMAGE_EXTENSIONS = setOf("jpg", "jpeg", "png", "webp", "gif", "bmp", "avif", "heic", "heif")

        private fun isPage(entry: ZipEntry): Boolean {
            if (entry.isDirectory) return false
            val name = entry.name.replace('\\', '/')
            if (name.startsWith("__MACOSX/")) return false
            val base = name.substringAfterLast('/')
            if (base.startsWith(".")) return false
            return base.substringAfterLast('.', "").lowercase(Locale.ROOT) in IMAGE_EXTENSIONS
        }

        /** Compares names with their runs of digits read as numbers. */
        val naturalOrder = Comparator<String> { a, b ->
            val x = a.lowercase(Locale.ROOT)
            val y = b.lowercase(Locale.ROOT)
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
    }

    private val entries: List<ZipEntry> = zip.entries().asSequence()
        .filter(::isPage)
        .sortedWith(compareBy(naturalOrder) { it.name.replace('\\', '/') })
        .toList()

    init {
        if (entries.isEmpty()) {
            close()
            throw NoPagesException()
        }
    }

    private val sizes = HashMap<Int, Pair<Int, Int>>()
    // The last page decoded, with its sample size: zoom patches and panels of
    // the same page do not decode the image again.
    private var decoded: Bitmap? = null
    private var decodedKey: Pair<Int, Int>? = null

    override val pageCount: Int get() = entries.size

    override fun pageSize(index: Int): Pair<Int, Int> = sizes.getOrPut(index) {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        zip.getInputStream(entries[index]).use { BitmapFactory.decodeStream(it, null, options) }
        if (options.outWidth <= 0 || options.outHeight <= 0) {
            throw IllegalStateException("Unreadable image: ${entries[index].name}")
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
        val bitmap = zip.getInputStream(entries[index]).use { BitmapFactory.decodeStream(it, null, options) }
            ?: throw IllegalStateException("Unreadable image: ${entries[index].name}")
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
        try { zip.close() } finally { pfd?.close() }
    }
}

class NoPagesException : IllegalStateException("No image in this archive")

/** Reads the first bytes of a file: true for a zip archive ("PK\u0003\u0004"). */
fun isZipHeader(header: ByteArray, length: Int): Boolean =
    length >= 4 && header[0] == 'P'.code.toByte() && header[1] == 'K'.code.toByte() &&
        header[2] == 3.toByte() && header[3] == 4.toByte()

/** Opens a zip through a file descriptor without copying it, when the system allows. */
fun openZipFromDescriptor(pfd: ParcelFileDescriptor): ZipFile = ZipFile(File("/proc/self/fd/${pfd.fd}"))
