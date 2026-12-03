package ai.duplex.app

import android.app.Activity
import android.app.ActivityManager
import android.app.DownloadManager
import android.content.ContentValues
import android.graphics.Bitmap
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import ai.duplex.sd.SdNative
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors

/** Everything the web UI can ask the phone to do. Results come back as window.Duplex._xxx(...) calls. */
class Bridge(private val activity: Activity, private val web: WebView) {
    // One worker for all native inference, so a chat model and an image model never fight for RAM.
    private val worker = Executors.newSingleThreadExecutor()
    private val modelsDir = File(activity.getExternalFilesDir(null), "models").apply { mkdirs() }
    private val dm = activity.getSystemService(DownloadManager::class.java)
    private var loadedLlm: String? = null
    private var loadedCtx = 0
    private var sdLoaded = false

    init {
        worker.execute { LlamaNative.init(activity.applicationInfo.nativeLibraryDir) }
    }

    private fun js(fn: String, vararg args: Any?) {
        val a = args.joinToString(",") {
            when (it) {
                null -> "null"
                is String -> JSONObject.quote(it)
                else -> it.toString()  // numbers and JSONObject literals
            }
        }
        web.post { web.evaluateJavascript("window.Duplex&&Duplex.$fn($a)", null) }
    }

    @JavascriptInterface
    fun deviceInfo(): String {
        val mem = ActivityManager.MemoryInfo().also { activity.getSystemService(ActivityManager::class.java).getMemoryInfo(it) }
        return JSONObject()
            .put("ramGB", mem.totalMem / 1e9)
            .put("cores", Runtime.getRuntime().availableProcessors())
            .put("freeGB", modelsDir.usableSpace / 1e9)
            .toString()
    }

    // ---- model files & downloads -------------------------------------------------------------

    /** Latest DownloadManager row per file name. */
    private fun downloadRows(): Map<String, JSONObject> {
        val rows = HashMap<String, JSONObject>()
        dm.query(DownloadManager.Query()).use { c ->
            while (c.moveToNext()) {
                val title = c.getString(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TITLE)) ?: continue
                val id = c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_ID))
                if ((rows[title]?.getLong("id") ?: -1) > id) continue
                val status = when (c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))) {
                    DownloadManager.STATUS_SUCCESSFUL -> "done"
                    DownloadManager.STATUS_FAILED -> "failed"
                    DownloadManager.STATUS_PAUSED -> "paused"
                    else -> "running"
                }
                rows[title] = JSONObject()
                    .put("id", id)
                    .put("status", status)
                    .put("done", c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR)))
                    .put("total", c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES)))
            }
        }
        return rows
    }

    @JavascriptInterface
    fun localFiles(): String {
        val rows = downloadRows()
        val out = JSONArray()
        modelsDir.listFiles()?.forEach { f ->
            val st = rows[f.name]?.getString("status")
            if (f.isFile && (st == null || st == "done")) out.put(JSONObject().put("file", f.name).put("size", f.length()))
        }
        return out.toString()
    }

    @JavascriptInterface
    fun downloads(): String {
        val out = JSONObject()
        downloadRows().forEach { (k, v) -> if (v.getString("status") != "done") out.put(k, v) }
        return out.toString()
    }

    @JavascriptInterface
    fun download(url: String, file: String): String = try {
        require(!file.contains('/') && file.isNotBlank()) { "Bad file name" }
        cancelDownload(file)
        File(modelsDir, file).delete()
        dm.enqueue(
            DownloadManager.Request(Uri.parse(url))
                .setTitle(file)
                .setDescription("WaveFlow model")
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE)
                .setDestinationInExternalFilesDir(activity, null, "models/$file")
        )
        ""
    } catch (t: Throwable) {
        t.message ?: "Download failed"
    }

    @JavascriptInterface
    fun cancelDownload(file: String) {
        dm.query(DownloadManager.Query()).use { c ->
            while (c.moveToNext()) {
                if (c.getString(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TITLE)) == file)
                    dm.remove(c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_ID)))
            }
        }
    }

    @JavascriptInterface
    fun deleteFile(file: String) {
        worker.execute {
            val path = File(modelsDir, file).absolutePath
            if (loadedLlm == path) { LlamaNative.unload(); loadedLlm = null }
            if (sdLoaded) { SdNative.unload(); sdLoaded = false }
            cancelDownload(file)
            File(modelsDir, file).delete()
            js("_filesChanged")
        }
    }

    // ---- on-device inference -----------------------------------------------------------------

    @JavascriptInterface
    fun chat(reqId: String, json: String) = worker.execute {
        try {
            val o = JSONObject(json)
            val path = File(modelsDir, o.getString("file")).absolutePath
            val ctx = o.optInt("ctx", 4096)
            if (sdLoaded) { SdNative.unload(); sdLoaded = false }
            if (loadedLlm != path || loadedCtx != ctx) {
                js("_status", reqId, "Loading model into memory…")
                loadedLlm = null
                LlamaNative.load(path, ctx)?.let { js("_error", reqId, it); return@execute }
                loadedLlm = path
                loadedCtx = ctx
            }
            js("_status", reqId, "")
            val msgs = o.getJSONArray("messages")
            val roles = Array(msgs.length()) { msgs.getJSONObject(it).getString("role") }
            val contents = Array(msgs.length()) { msgs.getJSONObject(it).getString("content") }
            val res = LlamaNative.generate(
                roles, contents, o.optInt("maxTokens", 2048), o.optDouble("temperature", 0.7).toFloat(),
                o.optBoolean("thinking", false),
            ) { bytes -> js("_token", reqId, String(bytes, Charsets.UTF_8)) }
            if (res.startsWith("error:")) js("_error", reqId, res.removePrefix("error:"))
            else js("_done", reqId, JSONObject(res))
        } catch (t: Throwable) {
            js("_error", reqId, t.message ?: "On-device model failed")
        }
    }

    @JavascriptInterface
    fun stop() {
        LlamaNative.stop()
        SdNative.cancel()
    }

    @JavascriptInterface
    fun image(reqId: String, json: String) = worker.execute {
        try {
            val o = JSONObject(json)
            if (loadedLlm != null) { LlamaNative.unload(); loadedLlm = null }
            js("_status", reqId, "Loading image model…")
            sdLoaded = true
            val threads = Runtime.getRuntime().availableProcessors().coerceIn(2, 8) - 1
            val raw = SdNative.generate(
                File(modelsDir, o.getString("file")).absolutePath,
                o.getString("prompt"), o.optString("negative", ""),
                o.optInt("width", 512), o.optInt("height", 512), o.optInt("steps", 4),
                o.optDouble("cfg", 1.0).toFloat(), o.optLong("seed", System.nanoTime() and 0x7fffffff),
                o.optString("sampler", "euler_a"), threads,
            ) { step, steps -> js("_progress", reqId, step, steps) }
                ?: return@execute js("_error", reqId, SdNative.lastError())
            val bb = ByteBuffer.wrap(raw, 0, 12).order(ByteOrder.LITTLE_ENDIAN)
            val w = bb.int; val h = bb.int; val ch = bb.int
            val px = IntArray(w * h) { i ->
                val p = 12 + i * ch
                (0xff shl 24) or ((raw[p].toInt() and 0xff) shl 16) or ((raw[p + 1].toInt() and 0xff) shl 8) or (raw[p + 2].toInt() and 0xff)
            }
            val png = ByteArrayOutputStream()
            Bitmap.createBitmap(px, w, h, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.PNG, 100, png)
            js("_image", reqId, "data:image/png;base64," + Base64.encodeToString(png.toByteArray(), Base64.NO_WRAP))
        } catch (t: Throwable) {
            js("_error", reqId, t.message ?: "Image generation failed")
        }
    }

    // ---- files the user downloads from chats --------------------------------------------------

    /** Saves to Downloads/WaveFlow. Returns the visible path, or "error:<message>". */
    @JavascriptInterface
    fun saveFile(name: String, mime: String, base64: String): String = try {
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, name)
            put(MediaStore.Downloads.MIME_TYPE, mime.ifBlank { "application/octet-stream" })
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/WaveFlow")
        }
        val uri = activity.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: error("Storage unavailable")
        activity.contentResolver.openOutputStream(uri)!!.use { it.write(Base64.decode(base64, Base64.DEFAULT)) }
        "Download/WaveFlow/$name"
    } catch (t: Throwable) {
        "error:" + (t.message ?: "Could not save file")
    }
}
