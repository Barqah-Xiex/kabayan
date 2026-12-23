package com.brainxiex.kabayan

import android.content.Context
import android.os.Build
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * Self-update from the Brainxiex server.
 * https://brainxiex.com/kabayan/app/android/release/version.json must
 * contain {"versionCode":N,"versionName":"x.y.z","apk":"KABAYAN-N.apk?v=N","notes":"..."}.
 * The per-version "apk" filename keeps CDN caches from serving a stale binary;
 * builds that predate it fall back to KABAYAN.apk next to version.json.
 */
object AppUpdater {

    private const val BASE = "https://brainxiex.com/kabayan/app/android/release"
    private const val VERSION_URL = "$BASE/version.json"
    private const val APK_URL = "$BASE/KABAYAN.apk"

    data class UpdateInfo(val versionCode: Long, val versionName: String, val notes: String,
                          val apkUrl: String, val localCode: Long)

    fun installedVersionCode(context: Context): Long {
        return try {
            val info = context.packageManager.getPackageInfo(context.packageName, 0)
            if (Build.VERSION.SDK_INT >= 28) info.longVersionCode
            else @Suppress("DEPRECATION") info.versionCode.toLong()
        } catch (_: Exception) { 0 }
    }

    fun check(context: Context): UpdateInfo? {
        return try {
            val c = URL(VERSION_URL).openConnection() as HttpURLConnection
            c.connectTimeout = 10000
            c.readTimeout = 15000
            c.setRequestProperty("User-Agent", "KABAYAN-Android")
            val info = try { JSONObject(c.inputStream.bufferedReader().readText()) } finally { c.disconnect() }
            val remoteCode = info.optLong("versionCode", 0)
            val localCode = installedVersionCode(context)
            if (remoteCode <= localCode) return null
            // version.json may name a per-version APK (KABAYAN-<code>.apk) so
            // CDN edge caches keyed on the URL can never serve a stale binary.
            val apkName = info.optString("apk", "")
            val apkUrl = if (apkName.isNotEmpty()) "$BASE/$apkName" else APK_URL
            UpdateInfo(remoteCode, info.optString("versionName", "?"), info.optString("notes", ""),
                apkUrl, localCode)
        } catch (_: Exception) { null }
    }

    fun download(context: Context, url: String, onProgress: ((downloaded: Long, total: Long) -> Unit)? = null): File {
        val out = File(context.cacheDir, "KABAYAN-update.apk")
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 15000
        c.readTimeout = 120000
        c.instanceFollowRedirects = true
        c.setRequestProperty("User-Agent", "KABAYAN-Android")
        try {
            c.inputStream.use { input ->
                out.outputStream().use { o ->
                    val buf = ByteArray(128 * 1024)
                    val total = c.contentLengthLong
                    var downloaded = 0L
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        o.write(buf, 0, n)
                        downloaded += n
                        onProgress?.invoke(downloaded, total)
                    }
                    // A truncated APK fails package parsing later with a
                    // confusing error - fail here instead so the user can retry.
                    if (total > 0 && downloaded != total) {
                        throw java.io.IOException("download terputus ($downloaded/$total byte)")
                    }
                }
            }
        } finally { c.disconnect() }
        return out
    }
}
