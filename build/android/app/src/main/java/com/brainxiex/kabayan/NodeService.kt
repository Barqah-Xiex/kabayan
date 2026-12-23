package com.brainxiex.kabayan

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import java.io.File

/**
 * Foreground service that runs the bundled KABAYAN Node.js server.
 * Assets under assets/kabayan/ are extracted once to filesDir/kabayan,
 * then `node server/index.js` is spawned with cwd = that directory.
 */
class NodeService : Service() {

    private var nodeProcess: Process? = null
    private var watchdogThread: Thread? = null
    private var serverDir: File? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        startForegroundWithNotification()
        Thread { boot() }.start()
    }

    private fun startForegroundWithNotification() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "KABAYAN server", NotificationManager.IMPORTANCE_LOW)
            )
        }
        val pi = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE
        )
        val notif: Notification = Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("KABAYAN")
            .setContentText("AI agent server is running")
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentIntent(pi)
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(1, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(1, notif)
        }
    }

    private fun appVersionCode(): Long {
        val vi = packageManager.getPackageInfo(packageName, 0)
        return if (Build.VERSION.SDK_INT >= 28) vi.longVersionCode
        else @Suppress("DEPRECATION") vi.versionCode.toLong()
    }

    private fun boot() {
        try {
            val vc = appVersionCode()
            // rotate the log on every app update so stale crash spam from
            // older builds doesn't hide what the current build is doing
            val vf = File(filesDir, ".lastver")
            val last = try { vf.readText().trim() } catch (_: Exception) { "" }
            if (last != vc.toString()) {
                File(filesDir, "node.log").delete()
                vf.writeText(vc.toString())
            }
            appendLog("=== KABAYAN server start (versionCode $vc) ===")
            val root = extractAssets()
            serverDir = File(root, "kabayan")
            spawnNode()
            watchdog()
        } catch (e: Exception) {
            e.printStackTrace()
            appendLog("BOOT ERROR: ${e.message}")
        }
    }

    /** Extracts assets/kabayan.zip -> filesDir once per app version. */
    private fun extractAssets(): File {
        val out = File(filesDir, "kabayan")
        val marker = File(out, ".extracted")
        val versionCode = if (Build.VERSION.SDK_INT >= 28)
            packageManager.getPackageInfo(packageName, 0).longVersionCode.toString()
        else @Suppress("DEPRECATION") packageManager.getPackageInfo(packageName, 0).versionCode.toString()
        if (marker.exists() && marker.readText() == versionCode) return filesDir

        out.deleteRecursively()
        out.mkdirs()
        assets.open("kabayan.zip").use { input ->
            java.util.zip.ZipInputStream(java.io.BufferedInputStream(input, 1 shl 20)).use { zip ->
                var entry = zip.nextEntry
                while (entry != null) {
                    val target = File(filesDir, entry.name)
                    if (entry.isDirectory) {
                        target.mkdirs()
                    } else {
                        target.parentFile?.mkdirs()
                        target.outputStream().use { out -> zip.copyTo(out, 1 shl 20) }
                    }
                    zip.closeEntry()
                    entry = zip.nextEntry
                }
            }
        }
        marker.writeText(versionCode)
        return filesDir
    }

    private fun spawnNode() {
        val dir = serverDir ?: return
        // node + its .so deps live in nativeLibraryDir (jniLibs) - the only
        // app directory Android's SELinux policy allows executing from.
        val nativeLibDir = applicationInfo.nativeLibraryDir
        val nodeBin = File(nativeLibDir, "libkabayan-node.so")
        val env = arrayOf(
            "HOME=${filesDir}",
            "TMPDIR=${cacheDir.absolutePath}",
            "LD_LIBRARY_PATH=$nativeLibDir",
            "PORT=8787",
            // keep user data outside the extracted tree - assets are wiped
            // and re-extracted on every app update (versionCode bump)
            "STORAGE_DIR=${File(filesDir, "storage").absolutePath}",
            "KABAYAN_WORKSPACES=${File(filesDir, "workspaces").absolutePath}",
            // Android has no system CA store - point OpenSSL at the bundled
            // Mozilla bundle or every HTTPS request fails cert verification.
            "SSL_CERT_FILE=${File(dir, "cacert.pem").absolutePath}",
            "NODE_EXTRA_CA_CERTS=${File(dir, "cacert.pem").absolutePath}",
            "PATH=$nativeLibDir:/system/bin",
            // PTY helper for the terminal (util-linux `script`, shipped as a .so)
            "KABAYAN_SCRIPT=$nativeLibDir/libkabayan-script.so",
            // ssh client for SSH remote workspaces (Termux openssh, shipped as .so)
            "KABAYAN_SSH=$nativeLibDir/libkabayan-ssh.so",
            // sshpass for password auth - askpass scripts can't exec on Android
            "KABAYAN_SSHPASS=$nativeLibDir/libkabayan-sshpass.so",
        )
        val pb = ProcessBuilder(nodeBin.absolutePath, "server/index.js")
            .directory(dir)
            .redirectErrorStream(true)
        pb.environment().putAll(env.map { it.substringBefore('=') to it.substringAfter('=') }.toMap())
        nodeProcess = pb.start()
        // drain stdout so the pipe never blocks; also append to node.log for the UI
        Thread {
            nodeProcess?.inputStream?.bufferedReader()?.useLines { lines ->
                lines.forEach { line ->
                    android.util.Log.i("KABAYAN", line)
                    appendLog(line)
                }
            }
        }.start()
    }

    private fun appendLog(line: String) {
        try {
            val f = File(filesDir, "node.log")
            f.appendText("$line\n")
            // keep last ~64KB
            if (f.length() > 128 * 1024) {
                val bytes = f.readBytes()
                f.writeBytes(bytes.copyOfRange(bytes.size - 64 * 1024, bytes.size))
            }
        } catch (_: Exception) { }
    }

    fun logFile(): File = File(filesDir, "node.log")

    fun logTail(maxChars: Int = 8000): String {
        return try {
            val f = logFile()
            if (!f.exists()) return ""
            val text = f.readText()
            if (text.length <= maxChars) text else text.takeLast(maxChars)
        } catch (_: Exception) { "" }
    }

    fun restartNode() {
        appendLog("--- manual restart requested ---")
        nodeProcess?.destroy()
        nodeProcess = null
    }

    private fun watchdog() {
        watchdogThread = Thread {
            while (true) {
                try {
                    Thread.sleep(5000)
                    val p = nodeProcess
                    if (p != null && !p.isAlive) {
                        android.util.Log.w("KABAYAN", "node died, restarting")
                        appendLog("node process exited, restarting")
                        spawnNode()
                    }
                } catch (_: InterruptedException) {
                    return@Thread
                }
            }
        }.also { it.isDaemon = true; it.start() }
    }

    override fun onDestroy() {
        watchdogThread?.interrupt()
        nodeProcess?.destroy()
        instance = null
        super.onDestroy()
    }

    companion object {
        const val CHANNEL_ID = "kabayan_server"
        @Volatile var instance: NodeService? = null
        fun start(ctx: Context) {
            val i = Intent(ctx, NodeService::class.java)
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i) else ctx.startService(i)
        }
    }
}
