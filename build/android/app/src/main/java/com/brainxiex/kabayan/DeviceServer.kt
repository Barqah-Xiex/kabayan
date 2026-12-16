package com.brainxiex.kabayan

import android.content.Context
import android.content.Intent
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.widget.Toast
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors

/**
 * Tiny HTTP JSON API on 127.0.0.1:8790 so the KABAYAN agent can control
 * the device. The agent reaches it via run_command curl or fetch_url.
 *
 *   GET  /device/info
 *   GET  /device/battery
 *   POST /device/vibrate      {"ms":200}
 *   POST /device/toast        {"text":"hello"}
 *   POST /device/notify       {"title":"T","text":"body"}
 *   POST /device/flashlight   {"on":true}
 *   POST /device/volume       {"level":50}   0-100
 *   POST /device/clipboard    {"text":"..."}
 *   POST /device/open         {"url":"https://..."}
 */
class DeviceServer(private val app: Context) {

    private var server: ServerSocket? = null
    private val pool = Executors.newCachedThreadPool()
    @Volatile private var torchOn = false

    fun start() {
        if (server != null) return
        Thread {
            try {
                server = ServerSocket(8790, 50, java.net.InetAddress.getByName("127.0.0.1"))
                while (!server!!.isClosed) {
                    val s = server!!.accept()
                    pool.execute { handle(s) }
                }
            } catch (_: Exception) { }
        }.start()
    }

    private fun handle(socket: Socket) {
        socket.use { s ->
            try {
                s.soTimeout = 5000
                val reader = BufferedReader(InputStreamReader(s.getInputStream()))
                val writer = OutputStreamWriter(s.getOutputStream())
                val requestLine = reader.readLine() ?: return
                val parts = requestLine.split(" ")
                if (parts.size < 2) return
                val method = parts[0]
                val path = parts[1].substringBefore('?')

                // read headers + body
                var contentLength = 0
                var line: String?
                while (reader.readLine().also { line = it } != null && line!!.isNotEmpty()) {
                    if (line!!.lowercase().startsWith("content-length:")) {
                        contentLength = line!!.substringAfter(':').trim().toIntOrNull() ?: 0
                    }
                }
                val bodyChars = CharArray(contentLength)
                var read = 0
                while (read < contentLength) {
                    val n = reader.read(bodyChars, read, contentLength - read)
                    if (n < 0) break
                    read += n
                }
                val body = String(bodyChars, 0, read)
                val json = try { JSONObject(body) } catch (_: Exception) { JSONObject() }

                val (code, out) = route(method, path, json)
                val resp = out.toString()
                val respBytes = resp.toByteArray(Charsets.UTF_8)
                writer.write("HTTP/1.1 $code OK\r\nContent-Type: application/json\r\nContent-Length: ${respBytes.size}\r\nConnection: close\r\n\r\n")
                writer.flush()
                s.getOutputStream().write(respBytes)
            } catch (_: Exception) { }
        }
    }

    private fun route(method: String, path: String, json: JSONObject): Pair<Int, JSONObject> {
        return try {
            when {
                path == "/device/info" -> 200 to info()
                path == "/device/battery" -> 200 to battery()
                path == "/device/log" -> 200 to JSONObject().put("log", NodeService.instance?.logTail() ?: "")
                method == "POST" && path == "/device/restart" -> {
                    NodeService.instance?.restartNode()
                    200 to JSONObject().put("ok", true)
                }
                method == "POST" && path == "/device/vibrate" -> {
                    vibrate(json.optLong("ms", 200))
                    200 to JSONObject().put("ok", true)
                }
                method == "POST" && path == "/device/toast" -> {
                    toast(json.optString("text", ""))
                    200 to JSONObject().put("ok", true)
                }
                method == "POST" && path == "/device/notify" -> {
                    notify(json.optString("title", "KABAYAN"), json.optString("text", ""))
                    200 to JSONObject().put("ok", true)
                }
                method == "POST" && path == "/device/flashlight" -> {
                    flashlight(json.optBoolean("on", !torchOn))
                    200 to JSONObject().put("ok", true).put("on", torchOn)
                }
                method == "POST" && path == "/device/volume" -> {
                    setVolume(json.optInt("level", 50))
                    200 to JSONObject().put("ok", true)
                }
                method == "POST" && path == "/device/clipboard" -> {
                    clipboard(json.optString("text", ""))
                    200 to JSONObject().put("ok", true)
                }
                method == "POST" && path == "/device/open" -> {
                    openUrl(json.optString("url", ""))
                    200 to JSONObject().put("ok", true)
                }
                else -> 404 to JSONObject().put("error", "unknown endpoint: $method $path")
            }
        } catch (e: Exception) {
            500 to JSONObject().put("error", e.message)
        }
    }

    private fun info() = JSONObject()
        .put("model", "${Build.MANUFACTURER} ${Build.MODEL}")
        .put("android", Build.VERSION.RELEASE)
        .put("sdk", Build.VERSION.SDK_INT)
        .put("device", Build.DEVICE)
        .put("brand", Build.BRAND)

    private fun battery(): JSONObject {
        val i = app.registerReceiver(null, android.content.IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = i?.getIntExtra(android.os.BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = i?.getIntExtra(android.os.BatteryManager.EXTRA_SCALE, -1) ?: -1
        val status = i?.getIntExtra(android.os.BatteryManager.EXTRA_STATUS, -1) ?: -1
        val pct = if (level >= 0 && scale > 0) level * 100 / scale else -1
        val state = when (status) {
            android.os.BatteryManager.BATTERY_STATUS_CHARGING -> "charging"
            android.os.BatteryManager.BATTERY_STATUS_FULL -> "full"
            android.os.BatteryManager.BATTERY_STATUS_DISCHARGING -> "discharging"
            else -> "unknown"
        }
        return JSONObject().put("percent", pct).put("state", state)
    }

    private fun vibrate(ms: Long) {
        val vib = if (Build.VERSION.SDK_INT >= 31)
            (app.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager).defaultVibrator
        else @Suppress("DEPRECATION") app.getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
        if (Build.VERSION.SDK_INT >= 26) vib.vibrate(VibrationEffect.createOneShot(ms.coerceIn(1, 5000), VibrationEffect.DEFAULT_AMPLITUDE))
        else @Suppress("DEPRECATION") vib.vibrate(ms)
    }

    private fun toast(text: String) {
        app.mainExecutor?.execute { Toast.makeText(app, text.take(200), Toast.LENGTH_LONG).show() }
            ?: Toast.makeText(app, text.take(200), Toast.LENGTH_LONG).show()
    }

    private fun notify(title: String, text: String) {
        val nm = app.getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager
        if (Build.VERSION.SDK_INT >= 33 &&
            app.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) return
        val n = android.app.Notification.Builder(app, NodeService.CHANNEL_ID)
            .setContentTitle(title.take(100)).setContentText(text.take(500))
            .setSmallIcon(android.R.drawable.ic_dialog_info).setAutoCancel(true).build()
        nm.notify((System.currentTimeMillis() % 100000).toInt(), n)
    }

    private fun flashlight(on: Boolean) {
        val cm = app.getSystemService(Context.CAMERA_SERVICE) as CameraManager
        val id = cm.cameraIdList.firstOrNull { id ->
            cm.getCameraCharacteristics(id).get(android.hardware.camera2.CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
        } ?: throw IllegalStateException("no flashlight")
        cm.setTorchMode(id, on)
        torchOn = on
    }

    private fun setVolume(level: Int) {
        val am = app.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val pct = level.coerceIn(0, 100)
        val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
        am.setStreamVolume(AudioManager.STREAM_MUSIC, max * pct / 100, 0)
    }

    private fun clipboard(text: String) {
        val cm = app.getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
        cm.setPrimaryClip(android.content.ClipData.newPlainText("kabayan", text))
    }

    private fun openUrl(url: String) {
        if (!url.startsWith("http")) throw IllegalArgumentException("url must start with http")
        app.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
}
