package com.anonymous.vkomicmobile

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import java.io.Closeable
import java.io.IOException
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
 * A comic book archive: one image per page, in the natural order of their
 * names. Pages measure their image's pixels.
 */
class ImagePageSource(private val archive: ComicArchive) : PageSource {
    private val names = archive.pageNames

    override val pageCount: Int get() = names.size

    private val sizes = HashMap<Int, Pair<Int, Int>>()
    // The last page decoded, with its sample size: zoom patches and panels of
    // the same page do not decode the image again.
    private var decoded: Bitmap? = null
    private var decodedKey: Pair<Int, Int>? = null

    override fun pageSize(index: Int): Pair<Int, Int> = sizes.getOrPut(index) {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        archive.openPage(index).use { BitmapFactory.decodeStream(it, null, options) }
        if (options.outWidth <= 0 || options.outHeight <= 0) {
            throw IllegalStateException("Unreadable image: ${names[index]}")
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
        val bitmap = try {
            archive.openPage(index).use { BitmapFactory.decodeStream(it, null, options) }
        } catch (e: OutOfMemoryError) {
            throw IOException("Not enough memory for ${names[index]}", e)
        } ?: throw IllegalStateException("Unreadable image: ${names[index]}")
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
        // However far the reader zooms, an image never takes more memory than this.
        while ((pageW.toLong() / sampleSize) * (pageH / sampleSize) > MAX_DECODED_PIXELS) sampleSize *= 2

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
        archive.close()
    }

    private companion object {
        /** 96 MB of memory: a 4000 x 6000 scan still shows at full resolution. */
        const val MAX_DECODED_PIXELS = 24_000_000L
    }
}
