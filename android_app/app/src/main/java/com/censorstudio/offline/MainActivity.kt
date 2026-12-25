package com.censorstudio.offline

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var lastBackPressMs: Long = 0L

    private data class OpenZip(
        val stream: OutputStream,
        val uri: Uri?,
        val file: File?,
        val displayPath: String,
    )

    private val openZips = ConcurrentHashMap<String, OpenZip>()

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val cb = filePathCallback
            filePathCallback = null
            if (cb == null) return@registerForActivityResult

            if (result.resultCode != Activity.RESULT_OK || result.data == null) {
                cb.onReceiveValue(null)
                return@registerForActivityResult
            }

            val data = result.data!!
            val uris = mutableListOf<Uri>()
            val clip = data.clipData
            if (clip != null) {
                for (i in 0 until clip.itemCount) {
                    clip.getItemAt(i)?.uri?.let { uris.add(it) }
                }
            } else {
                data.data?.let { uris.add(it) }
            }
            cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
        }

    private val legacyStoragePermLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ -> }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        window.statusBarColor = Color.parseColor("#111318")
        window.navigationBarColor = Color.parseColor("#111318")

        val container = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#111318"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            fitsSystemWindows = true
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#111318"))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }
        container.addView(webView)
        setContentView(container)

        ViewCompat.setOnApplyWindowInsetsListener(container) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.P) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                != PackageManager.PERMISSION_GRANTED
            ) {
                legacyStoragePermLauncher.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            }
        }

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            cacheMode = WebSettings.LOAD_NO_CACHE
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
        }

        webView.addJavascriptInterface(AndroidBridge(), "AndroidBridge")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? {
                val url = request.url
                if (url.host == WebViewAssetLoader.DEFAULT_DOMAIN) {
                    return assetLoader.shouldInterceptRequest(url)
                }
                // 纯本地离线模式：拦截一切非内置资源的外部请求
                return WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    403,
                    "Offline Only",
                    emptyMap(),
                    ByteArrayInputStream(ByteArray(0)),
                )
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                return request.url.host != WebViewAssetLoader.DEFAULT_DOMAIN
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams,
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback

                val accepts = fileChooserParams.acceptTypes?.filter { it.isNotBlank() }.orEmpty()
                val pickImages = accepts.any { it.startsWith("image/") }
                val allowMultiple = fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE

                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = if (pickImages) "image/*" else "*/*"
                    if (allowMultiple) {
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                }

                return try {
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    this@MainActivity.filePathCallback = null
                    filePathCallback.onReceiveValue(null)
                    false
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript(
                    "(function(){ return window.__csHandleBack ? window.__csHandleBack() : 'exit'; })()",
                ) { raw ->
                    val cleaned = raw?.trim()?.trim('"') ?: "exit"
                    if (cleaned == "handled") return@evaluateJavascript
                    val now = System.currentTimeMillis()
                    if (now - lastBackPressMs < 2000L) {
                        finish()
                    } else {
                        lastBackPressMs = now
                        Toast.makeText(
                            this@MainActivity,
                            "再按一次返回键退出 Censor Studio",
                            Toast.LENGTH_SHORT,
                        ).show()
                    }
                }
            }
        })

        webView.loadUrl("https://${WebViewAssetLoader.DEFAULT_DOMAIN}/assets/www/index.html")
    }

    override fun onDestroy() {
        for ((_, handle) in openZips) {
            runCatching { handle.stream.close() }
        }
        openZips.clear()
        webView.destroy()
        super.onDestroy()
    }

    private fun sanitizeFilename(raw: String, fallback: String): String {
        val cleaned = raw.replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), "_").trim()
        return if (cleaned.isEmpty()) fallback else cleaned
    }

    private fun sanitizeSubdir(raw: String): String {
        return raw.replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}.]"), "_").trim().trim('_')
    }

    inner class AndroidBridge {

        @JavascriptInterface
        fun isNativeApp(): Boolean = true

        @JavascriptInterface
        fun getAppVersion(): String = "1.0.5"

        @JavascriptInterface
        fun saveImageToGallery(
            base64Data: String,
            filename: String,
            mimeType: String,
            albumSubdir: String,
        ): String {
            return try {
                val bytes = Base64.decode(base64Data, Base64.DEFAULT)
                val safeName = sanitizeFilename(filename, "image_${System.currentTimeMillis()}.jpg")
                val safeSub = sanitizeSubdir(albumSubdir)
                val safeMime = when (mimeType) {
                    "image/png" -> "image/png"
                    "image/webp" -> "image/webp"
                    else -> "image/jpeg"
                }

                val displayPath = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val relDir = if (safeSub.isNotEmpty()) {
                        "${Environment.DIRECTORY_PICTURES}/CensorStudio/$safeSub"
                    } else {
                        "${Environment.DIRECTORY_PICTURES}/CensorStudio"
                    }
                    val values = ContentValues().apply {
                        put(MediaStore.Images.Media.DISPLAY_NAME, safeName)
                        put(MediaStore.Images.Media.MIME_TYPE, safeMime)
                        put(MediaStore.Images.Media.RELATIVE_PATH, relDir)
                        put(MediaStore.Images.Media.IS_PENDING, 1)
                    }
                    val uri = contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
                        ?: throw IllegalStateException("无法写入系统相册")
                    try {
                        contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                            ?: throw IllegalStateException("无法打开相册输出流")
                        values.clear()
                        values.put(MediaStore.Images.Media.IS_PENDING, 0)
                        contentResolver.update(uri, values, null, null)
                    } catch (e: Exception) {
                        contentResolver.delete(uri, null, null)
                        throw e
                    }
                    "$relDir/$safeName"
                } else {
                    @Suppress("DEPRECATION")
                    val rootDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES)
                    val targetDir = if (safeSub.isNotEmpty()) {
                        File(File(rootDir, "CensorStudio"), safeSub)
                    } else {
                        File(rootDir, "CensorStudio")
                    }
                    val finalDir = if (targetDir.exists() || targetDir.mkdirs()) {
                        targetDir
                    } else {
                        File(getExternalFilesDir(Environment.DIRECTORY_PICTURES), "CensorStudio").apply { mkdirs() }
                    }
                    val outFile = File(finalDir, safeName)
                    FileOutputStream(outFile).use { it.write(bytes) }
                    MediaScannerConnection.scanFile(this@MainActivity, arrayOf(outFile.absolutePath), arrayOf(safeMime), null)
                    outFile.absolutePath
                }

                JSONObject().put("ok", true).put("displayPath", displayPath).toString()
            } catch (e: Exception) {
                JSONObject().put("ok", false).put("error", e.message ?: e.javaClass.simpleName).toString()
            }
        }

        @JavascriptInterface
        fun beginZipDownload(filename: String): String {
            return try {
                val safeName = sanitizeFilename(filename, "CensorStudio_${System.currentTimeMillis()}.zip")
                val handleId = UUID.randomUUID().toString()

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val relDir = "${Environment.DIRECTORY_DOWNLOADS}/CensorStudio"
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                        put(MediaStore.Downloads.MIME_TYPE, "application/zip")
                        put(MediaStore.Downloads.RELATIVE_PATH, relDir)
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: throw IllegalStateException("无法创建下载文件")
                    val stream = contentResolver.openOutputStream(uri)
                        ?: run {
                            contentResolver.delete(uri, null, null)
                            throw IllegalStateException("无法打开下载输出流")
                        }
                    openZips[handleId] = OpenZip(stream, uri, null, "$relDir/$safeName")
                    JSONObject()
                        .put("ok", true)
                        .put("handleId", handleId)
                        .put("displayPath", "$relDir/$safeName")
                        .toString()
                } else {
                    @Suppress("DEPRECATION")
                    val rootDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                    val targetDir = File(rootDir, "CensorStudio")
                    val finalDir = if (targetDir.exists() || targetDir.mkdirs()) {
                        targetDir
                    } else {
                        File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "CensorStudio").apply { mkdirs() }
                    }
                    val outFile = File(finalDir, safeName)
                    val stream = FileOutputStream(outFile)
                    openZips[handleId] = OpenZip(stream, null, outFile, outFile.absolutePath)
                    JSONObject()
                        .put("ok", true)
                        .put("handleId", handleId)
                        .put("displayPath", outFile.absolutePath)
                        .toString()
                }
            } catch (e: Exception) {
                JSONObject().put("ok", false).put("error", e.message ?: e.javaClass.simpleName).toString()
            }
        }

        @JavascriptInterface
        fun writeZipChunk(handleId: String, base64Chunk: String): String {
            return try {
                val handle = openZips[handleId] ?: throw IllegalStateException("无效的文件句柄")
                val bytes = Base64.decode(base64Chunk, Base64.DEFAULT)
                handle.stream.write(bytes)
                JSONObject().put("ok", true).toString()
            } catch (e: Exception) {
                JSONObject().put("ok", false).put("error", e.message ?: e.javaClass.simpleName).toString()
            }
        }

        @JavascriptInterface
        fun finishZipDownload(handleId: String): String {
            return try {
                val handle = openZips.remove(handleId) ?: throw IllegalStateException("无效的文件句柄")
                handle.stream.flush()
                handle.stream.close()
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && handle.uri != null) {
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.IS_PENDING, 0)
                    }
                    contentResolver.update(handle.uri, values, null, null)
                } else if (handle.file != null) {
                    MediaScannerConnection.scanFile(
                        this@MainActivity,
                        arrayOf(handle.file.absolutePath),
                        arrayOf("application/zip"),
                        null,
                    )
                }
                JSONObject().put("ok", true).put("displayPath", handle.displayPath).toString()
            } catch (e: Exception) {
                JSONObject().put("ok", false).put("error", e.message ?: e.javaClass.simpleName).toString()
            }
        }

        @JavascriptInterface
        fun abortZipDownload(handleId: String): String {
            val handle = openZips.remove(handleId) ?: return JSONObject().put("ok", true).toString()
            runCatching { handle.stream.close() }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && handle.uri != null) {
                runCatching { contentResolver.delete(handle.uri, null, null) }
            } else {
                runCatching { handle.file?.delete() }
            }
            return JSONObject().put("ok", true).toString()
        }

        @JavascriptInterface
        fun shareImage(base64Data: String, filename: String, mimeType: String): String {
            return try {
                val bytes = Base64.decode(base64Data, Base64.DEFAULT)
                val safeName = sanitizeFilename(filename, "share_${System.currentTimeMillis()}.jpg")
                val safeMime = when (mimeType) {
                    "image/png" -> "image/png"
                    "image/webp" -> "image/webp"
                    else -> "image/jpeg"
                }
                val shareDir = File(cacheDir, "shared").apply { mkdirs() }
                // 清理旧缓存分享文件
                shareDir.listFiles()?.forEach { old ->
                    if (System.currentTimeMillis() - old.lastModified() > 30 * 60 * 1000L) {
                        old.delete()
                    }
                }
                val file = File(shareDir, safeName)
                FileOutputStream(file).use { it.write(bytes) }
                val uri = FileProvider.getUriForFile(
                    this@MainActivity,
                    "${packageName}.fileprovider",
                    file,
                )
                runOnUiThread {
                    val shareIntent = Intent(Intent.ACTION_SEND).apply {
                        type = safeMime
                        putExtra(Intent.EXTRA_STREAM, uri)
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                    startActivity(Intent.createChooser(shareIntent, "分享成图"))
                }
                JSONObject().put("ok", true).toString()
            } catch (e: Exception) {
                JSONObject().put("ok", false).put("error", e.message ?: e.javaClass.simpleName).toString()
            }
        }
    }
}
