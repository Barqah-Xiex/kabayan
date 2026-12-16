package com.brainxiex.kabayan

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.Settings
import android.webkit.JavascriptInterface
import android.widget.Toast
import androidx.core.content.FileProvider
import java.io.File

/**
 * JS bridge exposed to the WebView as window.KabayanAndroid.
 * Lets the web UI trigger native actions (open paths in the default app).
 */
class AndroidBridge(private val activity: Activity) {

    @JavascriptInterface
    fun platform(): String = "android"

    @JavascriptInterface
    fun showServerLog() {
        activity.runOnUiThread {
            (activity as? MainActivity)?.showServerLog()
        }
    }

    @JavascriptInterface
    fun checkUpdate() {
        activity.runOnUiThread {
            (activity as? MainActivity)?.checkForUpdate(true)
        }
    }

    @JavascriptInterface
    fun openPath(path: String) {
        activity.runOnUiThread {
            try {
                val f = File(path)
                if (!f.exists()) {
                    Toast.makeText(activity, "Path tidak ditemukan: $path", Toast.LENGTH_LONG).show()
                    return@runOnUiThread
                }
                // broad storage access needed for paths outside the app sandbox
                if (!canRead(f) && Build.VERSION.SDK_INT >= 30 && !Environment.isExternalStorageManager()) {
                    activity.startActivity(
                        Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                            Uri.parse("package:${activity.packageName}"))
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    )
                    Toast.makeText(activity, "Izinkan akses semua file dulu, lalu coba lagi", Toast.LENGTH_LONG).show()
                    return@runOnUiThread
                }
                val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", f)
                // directories: no mime type - "resource/folder" matches no app
                // and the system answers "format tidak valid". Let the resolver
                // pick any handler for the content URI instead.
                val intent = if (f.isDirectory) {
                    Intent(Intent.ACTION_VIEW, uri)
                } else {
                    Intent(Intent.ACTION_VIEW).apply {
                        setDataAndType(uri, guessMime(f))
                    }
                }.apply {
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                    clipData = ClipData.newRawUri(null, uri)
                }
                try {
                    activity.startActivity(intent)
                } catch (e: android.content.ActivityNotFoundException) {
                    // fallback: let the user pick an app
                    activity.startActivity(Intent.createChooser(intent, "Buka dengan").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }
            } catch (e: Exception) {
                Toast.makeText(activity, "Gagal membuka: ${e.message}", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun canRead(f: File): Boolean {
        val appDir = activity.filesDir.absolutePath
        return f.absolutePath.startsWith(appDir) ||
            f.absolutePath.startsWith(activity.getExternalFilesDir(null)?.absolutePath ?: "\u0000")
    }

    private fun guessMime(f: File): String {
        val ext = f.extension.lowercase()
        return when (ext) {
            "jpg", "jpeg" -> "image/jpeg"
            "png" -> "image/png"
            "gif" -> "image/gif"
            "webp" -> "image/webp"
            "mp4" -> "video/mp4"
            "mp3" -> "audio/mpeg"
            "pdf" -> "application/pdf"
            "txt", "log", "md" -> "text/plain"
            "json" -> "application/json"
            "html", "htm" -> "text/html"
            "zip" -> "application/zip"
            "apk" -> "application/vnd.android.package-archive"
            else -> "*/*"
        }
    }
}
