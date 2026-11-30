package com.anonymous.vkomicmobile

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.OpenableColumns
import android.util.Log
import android.view.WindowManager
import com.facebook.react.bridge.*
import kotlinx.coroutines.*
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.InputStream
import java.io.RandomAccessFile
import java.util.Locale
import java.util.zip.ZipFile
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.math.max
import kotlin.math.roundToInt

class PdfPageExtractorModule(private val reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    companion object {
        const val TAG = "PdfPageExtractor"
        const val CACHE_SUBDIR = "pdf_pages_cache"
    }

    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private var currentDocId: String? = null
    // The open album: a PDF or a comic book archive (.cbz).
    private var currentSource: PageSource? = null
    private var currentPageCount: Int = 0

    // JAVASCRIPT: Object Pooling pour éviter la surcharge du Garbage Collector
    private val bitmapPool: ConcurrentHashMap<String, ConcurrentLinkedQueue<Bitmap>> = ConcurrentHashMap()
    private val scopeExtract = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private var currentRegionJob: Job? = null
    // Panels found per document page and reading direction.
    private val panelCache = ConcurrentHashMap<String, Pair<Double, List<DoubleArray>>>()

    private fun getBitmapFromPool(width: Int, height: Int): Bitmap {
        val key = "${width}x${height}"
        val queue = bitmapPool.getOrPut(key) { ConcurrentLinkedQueue() }
        
        var bitmap = queue.poll()
        if (bitmap == null || bitmap.isRecycled) {
            // Création si le pool est vide
            Log.d(TAG, "Creating new Bitmap: $width x $height")
            bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        } else {
            Log.d(TAG, "Reusing Bitmap from pool: $width x $height")
        }
        
        // Réinitialiser la couleur (nécessaire surtout pour le WebP/PDF)
        bitmap.eraseColor(Color.WHITE)
        return bitmap
    }

    private fun releaseBitmapToPool(bitmap: Bitmap) {
        if (!bitmap.isRecycled) {
            val key = "${bitmap.width}x${bitmap.height}"
            val queue = bitmapPool.getOrPut(key) { ConcurrentLinkedQueue() }
            // Garder seulement 1 seul bitmap en mémoire par taille pour les gigantesques résolutions x3
            if (queue.size < 1) {
                queue.offer(bitmap)
            } else {
                bitmap.recycle() // On recycle l'excédent immédiat pour sauver la RAM
            }
        }
    }
    
    // Nettoyer tous les bitmaps quand le document se ferme
    private fun clearBitmapPool() {
        Log.i(TAG, "Clearing Bitmap pool")
        for ((_, queue) in bitmapPool) {
            var bitmap = queue.poll()
            while (bitmap != null) {
                if (!bitmap.isRecycled) {
                    bitmap.recycle()
                }
                bitmap = queue.poll()
            }
        }
        bitmapPool.clear()
    }

    override fun getName(): String = "PdfPageExtractor"

    override fun onCatalystInstanceDestroy() {
        super.onCatalystInstanceDestroy()
        closeDocument()
        scope.cancel()
        scopeExtract.cancel()
    }

    private fun getCacheDir(): File {
        val dir = File(reactContext.cacheDir, CACHE_SUBDIR)
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    private fun openRendererFor(pfd: ParcelFileDescriptor): PdfRenderer {
        try {
            return PdfRenderer(pfd)
        } catch (e: Exception) {
            pfd.close()
            throw e
        }
    }

    /**
     * Opens the PDF where it is. Documents from the storage access framework used
     * to be copied whole into the cache before the first page could show (160 MB
     * for a large album); their descriptor is seekable, so PdfRenderer reads them
     * directly. Copying stays as the fallback for providers that only give pipes.
     */
    private fun openPdf(uri: String): Pair<ParcelFileDescriptor, PdfRenderer> {
        if (!uri.startsWith("content://")) {
            val file = if (uri.startsWith("file://")) File(uri.substring(7)) else File(uri)
            if (!file.exists()) throw FileNotFoundException("PDF file not found: $uri")
            val pfd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
            return Pair(pfd, openRendererFor(pfd))
        }

        val contentUri = Uri.parse(uri)
        val copy = File(getCacheDir(), "temp_source_${uri.hashCode()}.pdf")
        try {
            val pfd = reactContext.contentResolver.openFileDescriptor(contentUri, "r")
                ?: throw FileNotFoundException("PDF file not found: $uri")
            val renderer = openRendererFor(pfd)
            copy.delete() // Left over from versions that always copied.
            return Pair(pfd, renderer)
        } catch (e: FileNotFoundException) {
            throw e
        } catch (e: Exception) {
            Log.w(TAG, "Cannot read $uri in place, copying it", e)
        }

        reactContext.contentResolver.openInputStream(contentUri)?.use { input ->
            FileOutputStream(copy).use { output -> input.copyTo(output) }
        } ?: throw FileNotFoundException("PDF file not found: $uri")
        val pfd = ParcelFileDescriptor.open(copy, ParcelFileDescriptor.MODE_READ_ONLY)
        return Pair(pfd, openRendererFor(pfd))
    }

    private fun localFile(uri: String) = if (uri.startsWith("file://")) File(uri.substring(7)) else File(uri)

    private fun openStream(uri: String): InputStream =
        if (uri.startsWith("content://")) {
            reactContext.contentResolver.openInputStream(Uri.parse(uri))
                ?: throw FileNotFoundException("File not found: $uri")
        } else {
            val file = localFile(uri)
            if (!file.exists()) throw FileNotFoundException("File not found: $uri")
            file.inputStream()
        }

    /**
     * Opens the album with the reader its first bytes call for, whatever its
     * extension: zip (.cbz), RAR (.cbr) or PDF.
     */
    private fun openSource(uri: String, docId: String): PageSource {
        val header = ByteArray(8)
        val read = openStream(uri).use { it.read(header) }
        if (isZipHeader(header, read)) return openCbz(uri)
        if (isRarHeader(header, read)) return openCbr(uri, docId)
        val (pfd, renderer) = openPdf(uri)
        return PdfPageSource(pfd, renderer)
    }

    /** Opens a .cbr in place when its descriptor allows, otherwise from a copy in the cache. */
    private fun openCbr(uri: String, docId: String): PageSource {
        val unpackPrefix = File(getCacheDir(), "${docId}_cbr")
        if (!uri.startsWith("content://")) {
            return CbrPageSource(RandomAccessFile(localFile(uri), "r"), null, unpackPrefix)
        }

        val contentUri = Uri.parse(uri)
        val copy = File(getCacheDir(), "temp_source_${uri.hashCode()}.cbr")
        val pfd = reactContext.contentResolver.openFileDescriptor(contentUri, "r")
            ?: throw FileNotFoundException("File not found: $uri")
        try {
            val source = CbrPageSource(RandomAccessFile(descriptorPath(pfd), "r"), pfd, unpackPrefix)
            copy.delete()
            return source
        } catch (e: NoPagesException) {
            throw e
        } catch (e: Exception) {
            pfd.close()
            Log.w(TAG, "Cannot read $uri in place, copying it", e)
        }

        reactContext.contentResolver.openInputStream(contentUri)?.use { input ->
            FileOutputStream(copy).use { output -> input.copyTo(output) }
        } ?: throw FileNotFoundException("File not found: $uri")
        return CbrPageSource(RandomAccessFile(copy, "r"), null, unpackPrefix)
    }

    /**
     * Opens a .cbz where it is, like PDFs; archives from providers that give no
     * seekable descriptor are copied into the cache first.
     */
    private fun openCbz(uri: String): PageSource {
        if (!uri.startsWith("content://")) return CbzPageSource(ZipFile(localFile(uri)), null)

        val contentUri = Uri.parse(uri)
        val copy = File(getCacheDir(), "temp_source_${uri.hashCode()}.cbz")
        val pfd = reactContext.contentResolver.openFileDescriptor(contentUri, "r")
            ?: throw FileNotFoundException("File not found: $uri")
        try {
            val source = CbzPageSource(openZipFromDescriptor(pfd), pfd)
            copy.delete()
            return source
        } catch (e: NoPagesException) {
            throw e
        } catch (e: Exception) {
            pfd.close()
            Log.w(TAG, "Cannot read $uri in place, copying it", e)
        }

        reactContext.contentResolver.openInputStream(contentUri)?.use { input ->
            FileOutputStream(copy).use { output -> input.copyTo(output) }
        } ?: throw FileNotFoundException("File not found: $uri")
        return CbzPageSource(ZipFile(copy), null)
    }

    /**
     * The document's size. The storage access framework reports no size on its
     * descriptors, so the provider is asked.
     */
    private fun documentSize(uri: String): Long {
        if (!uri.startsWith("content://")) return localFile(uri).length()
        return try {
            reactContext.contentResolver
                .query(Uri.parse(uri), arrayOf(OpenableColumns.SIZE), null, null, null)
                ?.use { cursor -> if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getLong(0) else null }
                ?: -1L
        } catch (e: Exception) {
            Log.w(TAG, "Cannot read the size of $uri", e)
            -1L
        }
    }

    @ReactMethod
    fun openDocument(uri: String, promise: Promise) {
        scope.launch {
            try {
                closeDocumentInternal()

                Log.i(TAG, "Opening album: $uri")
                // Rendered pages are cached per document. The size keeps a file
                // downloaded again under the same URI from reusing stale pages.
                val docId = "${uri.hashCode()}_${documentSize(uri)}"
                val source = openSource(uri, docId)

                currentDocId = docId
                currentSource = source
                currentPageCount = source.pageCount

                Log.i(TAG, "${source.javaClass.simpleName} opened: $currentPageCount pages")

                val result = Arguments.createMap().apply {
                    putInt("pageCount", currentPageCount)
                    putString("docId", docId)
                }

                withContext(Dispatchers.Main) {
                    promise.resolve(result)
                }
            } catch (e: Exception) {
                Log.e(TAG, "Failed to open document", e)
                withContext(Dispatchers.Main) {
                    promise.reject("OPEN_ERROR", e.message)
                }
            }
        }
    }

    @ReactMethod
    fun extractPage(pageNum: Int, width: Int, promise: Promise) {
        // Use a standard Dispatchers.IO scope but isolate extract scope
        scopeExtract.launch {
            try {
                val renderer = currentSource
                    ?: throw IllegalStateException("Document not opened")

                if (pageNum < 0 || pageNum >= currentPageCount) {
                    throw IllegalArgumentException("Page index out of bounds: $pageNum")
                }

                // Pages rendered earlier for this document and width are read back
                // from disk: going back a page or reopening an album no longer
                // renders everything again.
                val cached = File(getCacheDir(), "${currentDocId ?: "unknown"}_page_${pageNum}_w${width}.jpg")
                if (cached.length() > 0) {
                    withContext(Dispatchers.Main) { promise.resolve(cached.absolutePath) }
                    return@launch
                }

                // SYNCHRONIZED BLOCK:
                // PdfRenderer is NOT thread-safe. We must ensure only ONE page is rendered at a time per document
                val (absolutePath, success) = synchronized(renderer) {
                    // Check again inside block in case closed while waiting
                    if (currentSource == null) {
                        Pair("", false)
                    } else {
                        val startedAt = SystemClock.elapsedRealtime()
                        val (pageW, pageH) = renderer.pageSize(pageNum)
                        val height = max(1, (width * pageH.toDouble() / pageW).toInt())

                        val bitmap = getBitmapFromPool(width, height)

                        renderer.render(pageNum, bitmap, null)
                        val renderedAt = SystemClock.elapsedRealtime()

                        // JPEG: lossy WebP took several times longer to encode, and the
                        // encode sits between rendering and showing the page. Written
                        // under a temporary name so a killed app never leaves a
                        // truncated page that the disk cache would serve.
                        val partial = File(cached.path + ".part")
                        FileOutputStream(partial).use { output ->
                            bitmap.compress(Bitmap.CompressFormat.JPEG, 90, output)
                        }
                        partial.renameTo(cached)

                        releaseBitmapToPool(bitmap)

                        Log.i(TAG, "Page $pageNum ${width}x$height: render ${renderedAt - startedAt} ms, encode ${SystemClock.elapsedRealtime() - renderedAt} ms")
                        Pair(cached.absolutePath, true)
                    }
                }
                
                if (success) {
                    withContext(Dispatchers.Main) {
                        promise.resolve(absolutePath)
                    }
                } else {
                   withContext(Dispatchers.Main) {
                        promise.reject("RENDER_ERROR", "Document closed before rendering")
                   }
                }
                
            } catch (e: Exception) {
                Log.e(TAG, "Failed to extract page $pageNum", e)
                withContext(Dispatchers.Main) {
                    promise.reject("EXTRACT_ERROR", e.message)
                }
            }
        }
    }

    /**
     * Maps a normalized crop of the page (it may extend past the page, for
     * letterboxing) onto an outputWidth x outputHeight bitmap.
     */
    private fun regionMatrix(
        pageSize: Pair<Int, Int>,
        cropX: Double, cropY: Double,
        cropW: Double, cropH: Double,
        outputWidth: Int, outputHeight: Int,
    ): Matrix {
        val pageW = pageSize.first.toFloat()
        val pageH = pageSize.second.toFloat()
        // Scale: combien de pixels de sortie par unité normalisée de page
        val sx = outputWidth.toFloat() / (cropW.toFloat() * pageW)
        val sy = outputHeight.toFloat() / (cropH.toFloat() * pageH)
        // Translation: le point (cropX*pageW, cropY*pageH) doit arriver en (0,0) du bitmap
        return Matrix().apply {
            setScale(sx, sy)
            postTranslate(-cropX.toFloat() * pageW * sx, -cropY.toFloat() * pageH * sy)
        }
    }

    /**
     * Extrait une REGION spécifique d'une page à haute résolution (pour le zoom par tuiles).
     * cropX, cropY, cropW, cropH sont en coordonnées normalisées [0..1] du PDF (peuvent déborder pour le letterboxing).
     * outputWidth, outputHeight = taille du bitmap de sortie (= taille écran en pixels physiques).
     */
    @ReactMethod
    fun extractPageRegion(
        pageNum: Int,
        cropX: Double, cropY: Double,
        cropW: Double, cropH: Double,
        outputWidth: Int, outputHeight: Int,
        promise: Promise
    ) {
        // Annuler la demande de patch précédente si elle est encore en cours de création.
        // Ça libère instantanément le GPU/CPU pour le patch le plus récent !
        currentRegionJob?.cancel()
        currentRegionJob = scopeExtract.launch {
            try {
                val renderer = currentSource
                    ?: throw IllegalStateException("Document not opened")

                if (pageNum < 0 || pageNum >= currentPageCount) {
                    throw IllegalArgumentException("Page index out of bounds: $pageNum")
                }

                val (absolutePath, success) = synchronized(renderer) {
                    if (currentSource == null) {
                        Pair("", false)
                    } else {
                        val matrix = regionMatrix(renderer.pageSize(pageNum), cropX, cropY, cropW, cropH, outputWidth, outputHeight)

                        // Si on a été annulé en attendant le lock, on arrête les frais avant de calculer
                        if (!isActive) {
                            return@synchronized Pair("", false)
                        }

                        val bitmap = Bitmap.createBitmap(outputWidth, outputHeight, Bitmap.Config.ARGB_8888)
                        bitmap.eraseColor(Color.BLACK)

                        renderer.render(pageNum, bitmap, matrix)

                        // Vérifier encore une fois avant l'écriture de l'image
                        if (!isActive) {
                            releaseBitmapToPool(bitmap)
                            return@synchronized Pair("", false)
                        }

                        val docId = currentDocId ?: "unknown"
                        val cacheFile = File(getCacheDir(), "${docId}_region_${pageNum}.jpg")

                        // JPEG for the same reason as whole pages: much faster to encode.
                        FileOutputStream(cacheFile).use { output ->
                            bitmap.compress(Bitmap.CompressFormat.JPEG, 92, output)
                        }

                        releaseBitmapToPool(bitmap)

                        Log.d(TAG, "Region extracted: page=$pageNum crop=($cropX,$cropY,$cropW,$cropH) -> ${cacheFile.absolutePath}")
                        Pair(cacheFile.absolutePath, true)
                    }
                }

                if (success) {
                    withContext(Dispatchers.Main) { promise.resolve(absolutePath) }
                } else {
                    withContext(Dispatchers.Main) { promise.reject("RENDER_ERROR", "Document closed before rendering") }
                }
            } catch (e: Exception) {
                Log.e(TAG, "extractPageRegion failed page $pageNum", e)
                withContext(Dispatchers.Main) { promise.reject("EXTRACT_REGION_ERROR", e.message) }
            }
        }
    }

    /**
     * Finds the panels of a page for panel-by-panel reading (see PanelDetector).
     * Resolves { aspect: page height / width, panels: [[x, y, w, h], ...] } with
     * normalized rectangles in reading order, or no panels when the page has none.
     */
    @ReactMethod
    fun detectPanels(pageNum: Int, rightToLeft: Boolean, promise: Promise) {
        scopeExtract.launch {
            try {
                val renderer = currentSource
                    ?: throw IllegalStateException("Document not opened")
                if (pageNum < 0 || pageNum >= currentPageCount) {
                    throw IllegalArgumentException("Page index out of bounds: $pageNum")
                }

                val key = "${currentDocId}_${pageNum}_$rightToLeft"
                val (aspect, panels) = panelCache[key] ?: run {
                    val startedAt = SystemClock.elapsedRealtime()
                    val (bitmap, ratio) = synchronized(renderer) {
                        val (pageW, pageH) = renderer.pageSize(pageNum)
                        val pageRatio = pageH.toDouble() / pageW
                        val width = PanelDetector.DETECT_WIDTH
                        val small = Bitmap.createBitmap(width, max(1, (width * pageRatio).roundToInt()), Bitmap.Config.ARGB_8888)
                        small.eraseColor(Color.WHITE)
                        renderer.render(pageNum, small, null)
                        Pair(small, pageRatio)
                    }
                    val pixels = IntArray(bitmap.width * bitmap.height)
                    bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
                    val luminance = IntArray(pixels.size) { i ->
                        val c = pixels[i]
                        (Color.red(c) * 299 + Color.green(c) * 587 + Color.blue(c) * 114) / 1000
                    }
                    val found = PanelDetector.detect(luminance, bitmap.width, bitmap.height, rightToLeft)
                    bitmap.recycle()
                    Log.i(TAG, "Page $pageNum: ${found.size} panels in ${SystemClock.elapsedRealtime() - startedAt} ms")
                    Pair(ratio, found).also { panelCache[key] = it }
                }

                val result = Arguments.createMap().apply {
                    putDouble("aspect", aspect)
                    putArray("panels", Arguments.createArray().apply {
                        panels.forEach { rect ->
                            pushArray(Arguments.createArray().apply { rect.forEach { pushDouble(it) } })
                        }
                    })
                }
                withContext(Dispatchers.Main) { promise.resolve(result) }
            } catch (e: Exception) {
                Log.e(TAG, "detectPanels failed page $pageNum", e)
                withContext(Dispatchers.Main) { promise.reject("DETECT_PANELS_ERROR", e.message) }
            }
        }
    }

    /**
     * Renders one panel view at screen size: a normalized crop that may extend
     * past the page (black there). Unlike extractPageRegion, a new request does
     * not cancel the previous one, so the next panels can be prepared ahead, and
     * renders stay on disk for going back.
     */
    @ReactMethod
    fun extractPanel(
        pageNum: Int,
        cropX: Double, cropY: Double,
        cropW: Double, cropH: Double,
        outputWidth: Int, outputHeight: Int,
        promise: Promise
    ) {
        scopeExtract.launch {
            try {
                val renderer = currentSource
                    ?: throw IllegalStateException("Document not opened")
                if (pageNum < 0 || pageNum >= currentPageCount) {
                    throw IllegalArgumentException("Page index out of bounds: $pageNum")
                }

                val crop = String.format(Locale.ROOT, "%.4f_%.4f_%.4f_%.4f", cropX, cropY, cropW, cropH)
                val file = File(
                    getCacheDir(),
                    "${currentDocId ?: "unknown"}_panel_${pageNum}_${crop.hashCode()}_${outputWidth}x$outputHeight.jpg",
                )
                if (file.length() == 0L) {
                    synchronized(renderer) {
                        val pageSize = renderer.pageSize(pageNum)
                        val matrix = regionMatrix(pageSize, cropX, cropY, cropW, cropH, outputWidth, outputHeight)
                        val bitmap = Bitmap.createBitmap(outputWidth, outputHeight, Bitmap.Config.ARGB_8888)
                        // Black around the page, white under it: PDF pages need not paint
                        // their own background.
                        bitmap.eraseColor(Color.BLACK)
                        val pageArea = RectF(0f, 0f, pageSize.first.toFloat(), pageSize.second.toFloat())
                        matrix.mapRect(pageArea)
                        Canvas(bitmap).drawRect(pageArea, Paint().apply { color = Color.WHITE })
                        renderer.render(pageNum, bitmap, matrix)
                        val partial = File(file.path + ".part")
                        FileOutputStream(partial).use { output ->
                            bitmap.compress(Bitmap.CompressFormat.JPEG, 90, output)
                        }
                        bitmap.recycle()
                        partial.renameTo(file)
                    }
                }
                withContext(Dispatchers.Main) { promise.resolve(file.absolutePath) }
            } catch (e: Exception) {
                Log.e(TAG, "extractPanel failed page $pageNum", e)
                withContext(Dispatchers.Main) { promise.reject("EXTRACT_PANEL_ERROR", e.message) }
            }
        }
    }

    /** Keeps the screen on while the reader is open. */
    @ReactMethod
    fun setKeepScreenOn(enabled: Boolean) {
        val activity = getCurrentActivity() ?: return
        activity.runOnUiThread {
            if (enabled) {
                activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            } else {
                activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }
    }

    @ReactMethod
    fun getPageCount(promise: Promise) {
        promise.resolve(currentPageCount)
    }

    @ReactMethod
    fun closeDocument() {
        scope.launch {
            closeDocumentInternal()
        }
    }

    private suspend fun closeDocumentInternal() {
        withContext(Dispatchers.IO) {
            try {
                clearBitmapPool()
                // Wait/sync before closing to avoid crashing active renders
                currentSource?.let {
                    synchronized(it) {
                        it.close()
                    }
                }
                Log.i(TAG, "Document closed")
            } catch (e: Exception) {
                Log.w(TAG, "Error closing document", e)
            }
            currentSource = null
            currentDocId = null
            currentPageCount = 0
            panelCache.clear()
        }
    }

    @ReactMethod
    fun clearCache(promise: Promise) {
        scope.launch {
            try {
                val cacheDir = getCacheDir()
                if (cacheDir.exists()) {
                    cacheDir.listFiles()?.forEach { it.deleteRecursively() }
                }
                withContext(Dispatchers.Main) {
                    promise.resolve(true)
                }
            } catch (e: Exception) {
                Log.e(TAG, "Failed to clear cache", e)
                withContext(Dispatchers.Main) {
                    promise.reject("CLEAR_ERROR", e.message)
                }
            }
        }
    }

    @ReactMethod
    fun getCacheSize(promise: Promise) {
        scope.launch {
            try {
                val cacheDir = getCacheDir()
                var totalSize = 0L
                if (cacheDir.exists()) {
                    cacheDir.walkTopDown().forEach {
                        if (it.isFile) totalSize += it.length()
                    }
                }
                withContext(Dispatchers.Main) {
                    promise.resolve(totalSize.toDouble())
                }
            } catch (e: Exception) {
                promise.reject("ERROR", e.message)
            }
        }
    }
}
