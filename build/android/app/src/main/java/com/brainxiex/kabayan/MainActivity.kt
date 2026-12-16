package com.brainxiex.kabayan

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowInsets
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ProgressBar
import android.widget.TextView
import java.net.HttpURLConnection
import java.net.URL

class MainActivity : Activity() {

    private lateinit var webView: WebView
    private lateinit var splashBox: android.widget.LinearLayout
    private lateinit var logView: TextView
    private val deviceServer by lazy { DeviceServer(applicationContext) }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = FrameLayout(this)
        webView = WebView(this)

        // splash: logo + spinner, same look as the web loading screen
        splashBox = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            gravity = android.view.Gravity.CENTER
            setBackgroundColor(0xFF050B1C.toInt())
        }
        val logo = android.widget.ImageView(this).apply {
            setImageResource(R.drawable.ic_launcher)
            val size = (96 * resources.displayMetrics.density).toInt()
            layoutParams = android.widget.LinearLayout.LayoutParams(size, size)
        }
        val spinner = ProgressBar(this).apply {
            isIndeterminate = true
            indeterminateTintList = android.content.res.ColorStateList.valueOf(0xFF6B9BFF.toInt())
            val lp = android.widget.LinearLayout.LayoutParams(48, 48)
            lp.topMargin = (24 * resources.displayMetrics.density).toInt()
            layoutParams = lp
        }
        splashBox.addView(logo)
        splashBox.addView(spinner)

        // live log under the spinner so startup problems are visible in-app
        logView = TextView(this).apply {
            typeface = android.graphics.Typeface.MONOSPACE
            textSize = 10f
            setTextColor(0xFF8FA3C8.toInt())
            setPadding(32, 24, 32, 0)
            maxLines = 10
            ellipsize = android.text.TextUtils.TruncateAt.START
        }
        splashBox.addView(logView)
        val splashLp = FrameLayout.LayoutParams(-1, -1)
        root.addView(webView, FrameLayout.LayoutParams(-1, -1))
        root.addView(splashBox, splashLp)

        setContentView(root)

        fun hideSplash() { splashBox.visibility = View.GONE }

        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false)
            root.setOnApplyWindowInsetsListener { v, insets ->
                val bars = insets.getInsets(WindowInsets.Type.systemBars())
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                insets
            }
        }

        NodeService.start(this)
        deviceServer.start()
        checkForUpdate()
        // legacy storage perms (API <= 29); API 30+ uses MANAGE_EXTERNAL_STORAGE
        if (Build.VERSION.SDK_INT in 23..29) {
            androidx.core.app.ActivityCompat.requestPermissions(
                this,
                arrayOf(android.Manifest.permission.READ_EXTERNAL_STORAGE,
                        android.Manifest.permission.WRITE_EXTERNAL_STORAGE), 1
            )
        }
        waitForServer()

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            // required for window.open -> WebChromeClient.onCreateWindow
            setSupportMultipleWindows(true)
            userAgentString = "$userAgentString KABAYAN-Android"
        }
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val host = request.url.host ?: return false
                return host != "127.0.0.1" && host != "localhost"
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                hideSplash()
            }
        }
        webView.addJavascriptInterface(AndroidBridge(this), "KabayanAndroid")
        webView.webChromeClient = object : WebChromeClient() {
            // window.open (OAuth verification page) - hand the URL to the
            // system browser; WebView can't show _blank windows itself.
            override fun onCreateWindow(
                view: WebView, isDialog: Boolean, isUserGesture: Boolean,
                resultMsg: android.os.Message
            ): Boolean {
                val transport = resultMsg.obj as WebView.WebViewTransport
                val probe = WebView(view.context)
                probe.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(v: WebView, request: WebResourceRequest): Boolean {
                        startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, request.url))
                        return true
                    }
                    override fun onPageStarted(v: WebView, url: String, favicon: Bitmap?) {
                        startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url)))
                        v.stopLoading()
                    }
                }
                transport.webView = probe
                resultMsg.sendToTarget()
                return true
            }
        }
        // page loads once waitForServer() sees /api/health respond
    }

    private fun waitForServer() {
        Thread {
            val deadline = System.currentTimeMillis() + 60_000
            val logFile = java.io.File(filesDir, "node.log")
            while (System.currentTimeMillis() < deadline) {
                // show the tail of the node log so users can see what it's doing
                try {
                    if (logFile.exists()) {
                        val tail = logFile.readLines().takeLast(10).joinToString("\n")
                        runOnUiThread { logView.text = tail }
                    }
                } catch (_: Exception) { }
                try {
                    val c = URL("http://127.0.0.1:8787/api/health")
                        .openConnection() as HttpURLConnection
                    c.connectTimeout = 1000
                    c.readTimeout = 1000
                    if (c.responseCode == 200) {
                        runOnUiThread { webView.loadUrl("http://127.0.0.1:8787") }
                        return@Thread
                    }
                } catch (_: Exception) { }
                try { Thread.sleep(500) } catch (_: InterruptedException) { }
            }
            runOnUiThread {
                val tv = TextView(this@MainActivity).apply {
                    text = "Server failed to start. Check logcat (tag: KABAYAN)."
                    setTextColor(0xFF6B9BFF.toInt())
                }
                splashBox.addView(tv)
            }
        }.start()
    }

    fun showServerLog() {
        val scroll = android.widget.ScrollView(this)
        val tv = TextView(this).apply {
            typeface = android.graphics.Typeface.MONOSPACE
            textSize = 10f
            setTextColor(0xFFE6ECF5.toInt())
            setPadding(24, 16, 24, 16)
            text = NodeService.instance?.logTail() ?: "(server not running)"
        }
        scroll.addView(tv)
        val ver = packageManager.getPackageInfo(packageName, 0).let {
            if (Build.VERSION.SDK_INT >= 28) it.longVersionCode else @Suppress("DEPRECATION") it.versionCode.toLong()
        }
        val dialog = android.app.AlertDialog.Builder(this)
            .setTitle("KABAYAN server log (v$ver)")
            .setView(scroll)
            .setItems(arrayOf("Refresh", "Copy log", "Restart server", "Test connection", "Check update", "Close")) { _, which ->
                when (which) {
                    0 -> showServerLog()
                    1 -> copyServerLog()
                    2 -> NodeService.instance?.restartNode()
                    3 -> runDiag()
                    4 -> checkForUpdate(true)
                }
            }
            .create()
        dialog.show()
        // keep dialog usable on small screens
        dialog.window?.setLayout(
            (resources.displayMetrics.widthPixels * 0.9).toInt(),
            (resources.displayMetrics.heightPixels * 0.7).toInt()
        )
    }

    private fun runDiag() {
        Thread {
            var result = "no response"
            try {
                val c = URL("http://127.0.0.1:8787/api/diag")
                    .openConnection() as HttpURLConnection
                c.connectTimeout = 12000
                c.readTimeout = 25000
                val body = c.inputStream.bufferedReader().readText()
                result = body.take(1500)
            } catch (e: Exception) {
                result = "FAILED: ${e.javaClass.simpleName}: ${e.message}"
            }
            val msg = result
            runOnUiThread {
                android.app.AlertDialog.Builder(this)
                    .setTitle("Connection test")
                    .setMessage(msg)
                    .setPositiveButton("OK", null)
                    .show()
            }
        }.start()
    }

    private var updateCheckStarted = false

    private fun checkForUpdate(manual: Boolean = false) {
        if (updateCheckStarted) return
        updateCheckStarted = true
        Thread {
            val info = AppUpdater.check(this)
            runOnUiThread {
                updateCheckStarted = false
                if (info != null) {
                    android.app.AlertDialog.Builder(this)
                        .setTitle("Update tersedia: v${info.versionName}")
                        .setMessage((if (info.notes.isNotBlank()) info.notes + "\n\n" else "") +
                            "Terinstall: versionCode ${info.localCode} → baru: ${info.versionCode}\n\n" +
                            "Download dan install sekarang?")
                        .setPositiveButton("Update") { _, _ -> downloadAndInstall(info) }
                        .setNegativeButton("Nanti", null)
                        .show()
                } else if (manual) {
                    val vc = AppUpdater.installedVersionCode(this)
                    android.widget.Toast.makeText(this, "KABAYAN versionCode $vc sudah versi terbaru", android.widget.Toast.LENGTH_SHORT).show()
                }
            }
        }.start()
    }

    private fun downloadAndInstall(info: AppUpdater.UpdateInfo) {
        // Progress dialog: determinate bar while downloading, indeterminate
        // while the package installer takes over.
        val pad = (16 * resources.displayMetrics.density).toInt()
        val box = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            setPadding(pad, pad / 2, pad, 0)
        }
        val progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            isIndeterminate = true
        }
        val status = TextView(this).apply {
            textSize = 12f
            setTextColor(0xFF8FA3C8.toInt())
            setPadding(0, pad / 2, 0, 0)
        }
        box.addView(progress)
        box.addView(status)
        val dialog = android.app.AlertDialog.Builder(this)
            .setTitle("Update ke v${info.versionName}")
            .setView(box)
            .setCancelable(false)
            .create()
        dialog.show()

        Thread {
            try {
                val apk = AppUpdater.download(this, info.apkUrl) { done, total ->
                    runOnUiThread {
                        if (total > 0) {
                            val pct = (done * 100 / total).toInt()
                            progress.isIndeterminate = false
                            progress.progress = pct
                            status.text = "Downloading… $pct% (${done / 1048576} / ${total / 1048576} MB)"
                        } else {
                            status.text = "Downloading… ${done / 1048576} MB"
                        }
                    }
                }
                runOnUiThread {
                    progress.isIndeterminate = true
                    status.text = "Installing…"
                    installApk(apk)
                    dialog.dismiss()
                }
            } catch (e: Exception) {
                runOnUiThread {
                    dialog.dismiss()
                    android.widget.Toast.makeText(this, "Download gagal: ${e.message}", android.widget.Toast.LENGTH_LONG).show()
                }
            }
        }.start()
    }

    // APK downloaded but waiting for the "install unknown apps" grant -
    // retried automatically when the user comes back from Settings.
    private var pendingApk: java.io.File? = null

    private fun installApk(apk: java.io.File) {
        if (apk.length() < 1_000_000) {
            android.widget.Toast.makeText(this, "File update tidak lengkap, coba lagi", android.widget.Toast.LENGTH_LONG).show()
            return
        }
        // Android 8+ needs the "install unknown apps" permission first
        if (Build.VERSION.SDK_INT >= 26 && !packageManager.canRequestPackageInstalls()) {
            pendingApk = apk
            startActivity(Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                android.net.Uri.parse("package:$packageName")))
            android.widget.Toast.makeText(this, "Izinkan install dari sumber tidak dikenal untuk KABAYAN, lalu kembali ke app - update lanjut otomatis", android.widget.Toast.LENGTH_LONG).show()
            return
        }
        pendingApk = null
        val uri = androidx.core.content.FileProvider.getUriForFile(this, "$packageName.fileprovider", apk)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            clipData = android.content.ClipData.newRawUri(null, uri)
        }
        try {
            startActivity(intent)
        } catch (e: android.content.ActivityNotFoundException) {
            android.widget.Toast.makeText(this, "Tidak ada installer", android.widget.Toast.LENGTH_SHORT).show()
        }
    }

    private fun copyServerLog() {
        val cm = getSystemService(android.content.Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
        cm.setPrimaryClip(android.content.ClipData.newPlainText("kabayan-server-log", NodeService.instance?.logTail(60000) ?: ""))
        android.widget.Toast.makeText(this, "Server log disalin", android.widget.Toast.LENGTH_SHORT).show()
    }

    override fun onResume() {
        super.onResume()
        val apk = pendingApk ?: return
        val granted = Build.VERSION.SDK_INT < 26 || packageManager.canRequestPackageInstalls()
        if (granted) {
            pendingApk = null
            // slight delay so the Settings screen finishes closing
            android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(
                { if (!isFinishing && !isDestroyed) installApk(apk) }, 400)
        }
    }

    override fun onBackPressed() {
        if (webView.canGoBack()) webView.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        webView.destroy()
        super.onDestroy()
    }
}
