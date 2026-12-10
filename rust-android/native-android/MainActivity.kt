package com.mexplayer.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.ContentValues
import android.content.pm.PackageManager
import android.graphics.Color
import android.media.AudioManager
import android.media.audiofx.Equalizer
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.SystemClock
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.provider.Settings
import android.provider.MediaStore
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.enableEdgeToEdge
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.URL
import java.net.HttpURLConnection
import java.util.concurrent.Executors

class MainActivity : WryActivity() {
    override val handleBackNavigation = false
    private var mediaReceiver: BroadcastReceiver? = null
    private var updateReceiver: BroadcastReceiver? = null
    private var pendingApkDownloadId = -1L
    private var hapticsEnabled = true
    private var nativeEqualizer: Equalizer? = null
    private var shakeEnabled = false
    private var lastShakeAt = 0L
    private var sensorManager: SensorManager? = null
    private val shakeListener = object : SensorEventListener {
        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
        override fun onSensorChanged(event: SensorEvent) {
            if (!shakeEnabled || !audioPlaying || event.values.size < 3) return
            val gx = event.values[0] / SensorManager.GRAVITY_EARTH
            val gy = event.values[1] / SensorManager.GRAVITY_EARTH
            val gz = event.values[2] / SensorManager.GRAVITY_EARTH
            val gForce = kotlin.math.sqrt(gx * gx + gy * gy + gz * gz)
            val now = SystemClock.elapsedRealtime()
            if (gForce > 2.45 && now - lastShakeAt > 1400L) {
                lastShakeAt = now
                if (hapticsEnabled) vibrateTickOnUi()
                activeWebView?.post { activeWebView?.evaluateJavascript("if(typeof nextTrack==='function'){nextTrack();if(typeof showToast==='function')showToast('Встряхивание: следующий трек','fa-solid fa-forward-step');}", null) }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        requestMediaPermissions()
        registerMediaReceiver()
        registerUpdateReceiver()
        sensorManager = getSystemService(Context.SENSOR_SERVICE) as? SensorManager
    }

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    override fun onWebViewCreate(webView: WebView) {
        webView.setBackgroundColor(Color.rgb(12, 13, 20))
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = true
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            userAgentString = "$userAgentString MexPlayerAndroid/0.0.1"
        }
        webView.addJavascriptInterface(AndroidBridge(this, webView), "MexAndroid")
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url
                if (uri.host == "127.0.0.1") return false
                openExternalUrl(uri.toString())
                return true
            }
        }
        activeWebView = webView
    }

    private fun requestMediaPermissions() {
        val needed = when {
            Build.VERSION.SDK_INT >= 33 -> arrayOf(Manifest.permission.READ_MEDIA_AUDIO, Manifest.permission.POST_NOTIFICATIONS)
            Build.VERSION.SDK_INT >= 23 -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE)
            else -> emptyArray()
        }.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (needed.isNotEmpty()) requestPermissions(needed.toTypedArray()) { }
    }

    private fun registerMediaReceiver() {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
                    activeWebView?.post { activeWebView?.evaluateJavascript("if(typeof audio!=='undefined'&&audio&&!audio.paused){audio.pause();if(typeof isPlaying!=='undefined')isPlaying=false;if(typeof updatePlayerUI==='function')updatePlayerUI();}", null) }
                    return
                }
                if (intent?.action == MexMediaBrowserService.ACTION_PAUSE_WEBVIEW) {
                    activeWebView?.post { activeWebView?.evaluateJavascript("if(typeof audio!=='undefined'&&audio&&!audio.paused){audio.pause();if(typeof isPlaying!=='undefined')isPlaying=false;if(typeof updatePlayerUI==='function')updatePlayerUI();}", null) }
                    return
                }
                val js = when (intent?.getStringExtra("cmd")) {
                    AudioService.ACTION_PREV -> "if(typeof prevTrack==='function')prevTrack();"
                    AudioService.ACTION_NEXT -> "if(typeof nextTrack==='function')nextTrack();"
                    AudioService.ACTION_TOGGLE -> "if(typeof togglePlay==='function')togglePlay();"
                    else -> return
                }
                activeWebView?.post { activeWebView?.evaluateJavascript(js, null) }
            }
        }
        mediaReceiver = receiver
        val filter = IntentFilter(AudioService.ACTION_MEDIA_CMD)
        filter.addAction(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
        filter.addAction(MexMediaBrowserService.ACTION_PAUSE_WEBVIEW)
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
        else {
            @Suppress("DEPRECATION")
            registerReceiver(receiver, filter)
        }
    }

    private fun registerUpdateReceiver() {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                if (intent?.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1) != pendingApkDownloadId || pendingApkDownloadId < 0) return
                val uri = (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).getUriForDownloadedFile(pendingApkDownloadId) ?: return
                try {
                    startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK))
                } catch (_: Exception) { Toast.makeText(this@MainActivity, "Откройте скачанный APK в папке Загрузки", Toast.LENGTH_LONG).show() }
            }
        }
        updateReceiver = receiver
        val filter = IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE)
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED)
        else {
            @Suppress("DEPRECATION")
            registerReceiver(receiver, filter)
        }
    }

    override fun onDestroy() {
        mediaReceiver?.let { try { unregisterReceiver(it) } catch (_: Exception) { } }
        mediaReceiver = null
        updateReceiver?.let { try { unregisterReceiver(it) } catch (_: Exception) { } }
        updateReceiver = null
        setShakeToSkip(false)
        try { nativeEqualizer?.release() } catch (_: Exception) { }
        nativeEqualizer = null
        activeWebView = null
        super.onDestroy()
    }

    override fun onPause() {
        super.onPause()
        if (audioPlaying) {
            activeWebView?.onResume()
            activeWebView?.resumeTimers()
        }
    }

    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        val webView = activeWebView
        if (webView == null) {
            moveTaskToBack(true)
            return
        }
        val script = "(function(){var dl=document.getElementById('downloadStatusPill');if(dl&&dl.classList.contains('visible')){if(typeof hideDownloadPill==='function')hideDownloadPill();return 'handled';}var np=document.getElementById('nowPlayingOverlay');if(np&&np.classList.contains('open')){toggleNowPlayingView(false);return 'handled';}var q=document.getElementById('queueDrawer');if(q&&q.classList.contains('open')){toggleQueueDrawer(false);return 'handled';}var m=document.querySelector('.modal-overlay.active,.modal-overlay.open');if(m){m.classList.remove('active');m.classList.remove('open');return 'handled';}if(typeof lastActiveTab!=='undefined'&&lastActiveTab!=='home'){switchTab('home');return 'handled';}return 'exit';})()"
        webView.evaluateJavascript(script) { result ->
            if (result == null || !result.contains("handled")) moveTaskToBack(true)
        }
    }

    private fun vibrateTickOnUi() {
        runOnUiThread {
            val vibrator = getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator ?: return@runOnUiThread
            if (Build.VERSION.SDK_INT >= 26) vibrator.vibrate(VibrationEffect.createOneShot(12, VibrationEffect.DEFAULT_AMPLITUDE))
            else @Suppress("DEPRECATION") vibrator.vibrate(12)
        }
    }

    private fun openExternalUrl(url: String) {
        if (!url.startsWith("https://") && !url.startsWith("http://")) return
        try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) } catch (_: Exception) { }
    }

    private fun download(url: String, rawName: String) {
        if (!url.startsWith("https://") && !url.startsWith("http://")) return
        val name = rawName.replace(Regex("[\\\\/:*?\"<>|]"), "_").trim().ifEmpty { "MexPlayer_track.mp3" }
            .let { if (it.endsWith(".mp3", true)) it else "$it.mp3" }
        try {
            if (url.startsWith("http://127.0.0.1:")) {
                io.execute { downloadLocalCopy(url, name) }
                Toast.makeText(this, "Загрузка началась: $name", Toast.LENGTH_SHORT).show()
                return
            }
            val request = DownloadManager.Request(Uri.parse(url))
                .setTitle(name)
                .setDescription("Mex Player")
                .setMimeType("audio/mpeg")
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
            Toast.makeText(this, "Загрузка началась: $name", Toast.LENGTH_SHORT).show()
        } catch (_: Exception) { Toast.makeText(this, "Не удалось начать загрузку", Toast.LENGTH_SHORT).show() }
    }

    private fun downloadLocalCopy(url: String, name: String) {
        try {
            val resolver = contentResolver
            val output = if (Build.VERSION.SDK_INT >= 29) {
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                    put(MediaStore.MediaColumns.MIME_TYPE, "audio/mpeg")
                    put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                }
                val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    ?: throw java.io.IOException("Could not create download entry")
                resolver.openOutputStream(uri, "w") ?: throw java.io.IOException("Could not open download entry")
            } else {
                val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                dir.mkdirs()
                FileOutputStream(File(dir, name))
            }
            URL(url).openStream().use { input -> output.use { input.copyTo(it) } }
            if (Build.VERSION.SDK_INT < 29) MediaScannerConnection.scanFile(this, arrayOf(File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), name).absolutePath), arrayOf("audio/mpeg"), null)
            runOnUiThread { Toast.makeText(this, "Сохранено в Загрузки: $name", Toast.LENGTH_LONG).show() }
        } catch (_: Exception) {
            runOnUiThread { Toast.makeText(this, "Не удалось сохранить файл", Toast.LENGTH_LONG).show() }
        }
    }

    private fun installUpdate(url: String) {
        if (!(url.startsWith("https://github.com/Mextrim/Mex-Player-VK/") || url.startsWith("https://objects.githubusercontent.com/"))) return
        if (Build.VERSION.SDK_INT >= 26 && !packageManager.canRequestPackageInstalls()) {
            startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
            Toast.makeText(this, "Разреши установку и нажми «Обновить» ещё раз", Toast.LENGTH_LONG).show()
            return
        }
        try {
            val name = Uri.parse(url).lastPathSegment?.takeIf { it.matches(Regex("[A-Za-z0-9._-]+\\.apk")) } ?: "MexPlayer_update.apk"
            val req = DownloadManager.Request(Uri.parse(url)).setTitle("Обновление Mex Player")
                .setDescription("Загрузка APK").setMimeType("application/vnd.android.package-archive")
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            pendingApkDownloadId = (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).enqueue(req)
            Toast.makeText(this, "Загрузка обновления началась", Toast.LENGTH_SHORT).show()
        } catch (_: Exception) { openExternalUrl(url) }
    }

    private fun openDownloadsFolder() {
        try { startActivity(Intent("android.intent.action.VIEW_DOWNLOADS")) }
        catch (_: Exception) {
            try {
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
                if (Build.VERSION.SDK_INT >= 26) {
                    intent.putExtra(android.provider.DocumentsContract.EXTRA_INITIAL_URI,
                        Uri.parse("content://com.android.externalstorage.documents/document/primary%3ADownload"))
                }
                startActivity(intent)
            } catch (_: Exception) { Toast.makeText(this, "Открой папку Downloads в файловом менеджере", Toast.LENGTH_LONG).show() }
        }
    }

    private fun applyNativeEqualizer(gainsCsv: String) {
        val gains = gainsCsv.split(',').mapNotNull { it.trim().toFloatOrNull() }
        if (gains.isEmpty()) return
        val enabled = gains.any { kotlin.math.abs(it) > 0.1f }
        try {
            if (!enabled && nativeEqualizer == null) return
            val eq = nativeEqualizer ?: Equalizer(0, 0).also { nativeEqualizer = it }
            eq.enabled = enabled
            val bands = eq.numberOfBands.toInt()
            val range = eq.bandLevelRange
            for (band in 0 until bands) {
                val index = if (bands <= 1) 0 else (band.toFloat() * (gains.size - 1) / (bands - 1)).toInt()
                val level = (gains[index] * 100f).toInt().coerceIn(range[0].toInt(), range[1].toInt()).toShort()
                eq.setBandLevel(band.toShort(), level)
            }
        } catch (_: Exception) { }
    }

    private fun openVkLogin() {
        val auth = WebView(this)
        auth.settings.javaScriptEnabled = true
        auth.settings.domStorageEnabled = true
        auth.settings.userAgentString = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36"
        val dialog = android.app.Dialog(this, android.R.style.Theme_Material_NoActionBar)
        auth.webViewClient = object : WebViewClient() {
            private fun capture(url: String?): Boolean {
                if (url == null || !url.contains("access_token=")) return false
                val fragment = Uri.parse(url).fragment ?: return false
                val token = Uri.parse("https://local.invalid/?$fragment").getQueryParameter("access_token") ?: return false
                val uid = Uri.parse("https://local.invalid/?$fragment").getQueryParameter("user_id") ?: ""
                dialog.dismiss()
                val callback = "http://127.0.0.1:37456/?vk_token=${Uri.encode(token)}&vk_user_id=${Uri.encode(uid)}"
                activeWebView?.post { activeWebView?.loadUrl(callback) }
                return true
            }
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = capture(request.url.toString())
            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) { capture(url) }
        }
        dialog.setContentView(auth)
        dialog.window?.setLayout(-1, -1)
        dialog.show()
        auth.loadUrl("https://oauth.vk.com/authorize?client_id=6463690&scope=1073737727&redirect_uri=https://oauth.vk.com/blank.html&display=mobile&response_type=token&revoke=1")
    }

    private fun localMusicJson(): String {
        val result = JSONArray()
        if (Build.VERSION.SDK_INT >= 23 && checkSelfPermission(if (Build.VERSION.SDK_INT >= 33) Manifest.permission.READ_MEDIA_AUDIO else Manifest.permission.READ_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) return result.toString()
        val projection = arrayOf(MediaStore.Audio.Media._ID, MediaStore.Audio.Media.TITLE, MediaStore.Audio.Media.ARTIST, MediaStore.Audio.Media.ALBUM, MediaStore.Audio.Media.ALBUM_ID, MediaStore.Audio.Media.DURATION)
        try {
            contentResolver.query(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, projection, "${MediaStore.Audio.Media.IS_MUSIC} != 0", null, "${MediaStore.Audio.Media.TITLE} COLLATE NOCASE ASC")?.use { cursor ->
                val idCol = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media._ID)
                val titleCol = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.TITLE)
                val artistCol = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.ARTIST)
                val albumCol = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.ALBUM)
                val albumIdCol = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.ALBUM_ID)
                val durationCol = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DURATION)
                while (cursor.moveToNext()) {
                    if (result.length() >= 500) break
                    if (cursor.getLong(durationCol) < 5000L) continue
                    val id = cursor.getLong(idCol)
                    val uri = Uri.withAppendedPath(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id.toString()).toString()
                    val albumArt = Uri.withAppendedPath(MediaStore.Audio.Albums.EXTERNAL_CONTENT_URI, cursor.getLong(albumIdCol).toString()).toString()
                    result.put(JSONObject().put("id", id).put("title", cursor.getString(titleCol) ?: "Без названия")
                        .put("artist", cursor.getString(artistCol) ?: "Неизвестный").put("album", cursor.getString(albumCol) ?: "")
                        .put("duration", cursor.getLong(durationCol) / 1000).put("url", uri).put("src", uri).put("path", uri).put("cover", albumArt).put("is_local", true))
                }
            }
        } catch (_: Exception) { }
        return result.toString()
    }

    class AndroidBridge(private val activity: MainActivity, private val webView: WebView) {
        @JavascriptInterface fun getApiBaseUrl() = "http://127.0.0.1:37456"
        @JavascriptInterface fun configureStorage(): Boolean {
            var connection: HttpURLConnection? = null
            return try {
                connection = URL("http://127.0.0.1:37456/api/configure_storage").openConnection() as HttpURLConnection
                connection.requestMethod = "POST"
                connection.connectTimeout = 1500
                connection.readTimeout = 1500
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                val data = JSONObject().put("path", activity.filesDir.absolutePath).toString().toByteArray(Charsets.UTF_8)
                connection.setFixedLengthStreamingMode(data.size)
                connection.outputStream.use { it.write(data) }
                connection.responseCode == 200
            } catch (_: Exception) { false } finally { connection?.disconnect() }
        }
        @JavascriptInterface fun getAndroidApiLevel() = Build.VERSION.SDK_INT
        @JavascriptInterface fun openExternalUrl(url: String) { activity.runOnUiThread { activity.openExternalUrl(url) } }
        @JavascriptInterface fun openVkLogin() { activity.runOnUiThread { activity.openVkLogin() } }
        @JavascriptInterface fun getLocalMusic() = activity.localMusicJson()
        @JavascriptInterface fun downloadTrack(url: String, filename: String) { activity.runOnUiThread { activity.download(url, filename) } }
        @JavascriptInterface fun openDownloadsFolder() { activity.runOnUiThread { activity.openDownloadsFolder() } }
        @JavascriptInterface fun installApkUpdate(url: String) { activity.runOnUiThread { activity.installUpdate(url) } }
        @JavascriptInterface fun setKeepScreenOn(enabled: Boolean) { activity.runOnUiThread { if (enabled) activity.window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) else activity.window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) } }
        @JavascriptInterface fun setSystemBarColor(color: String, light: Boolean) {
            activity.runOnUiThread {
                val parsed = try { Color.parseColor(color) } catch (_: Exception) { Color.rgb(12, 13, 20) }
                activity.window.statusBarColor = parsed
                activity.window.navigationBarColor = parsed
                if (Build.VERSION.SDK_INT >= 30) activity.window.insetsController?.setSystemBarsAppearance(if (light) android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or android.view.WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS else 0, android.view.WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or android.view.WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS)
                else @Suppress("DEPRECATION") activity.window.decorView.systemUiVisibility = if (light) View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR else 0
            }
        }
        @JavascriptInterface fun setHapticEnabled(enabled: Boolean) { activity.hapticsEnabled = enabled }
        @JavascriptInterface fun vibrateTick() {
            if (!activity.hapticsEnabled) return
            val vibrator = activity.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator ?: return
            if (Build.VERSION.SDK_INT >= 26) vibrator.vibrate(VibrationEffect.createOneShot(12, VibrationEffect.DEFAULT_AMPLITUDE)) else @Suppress("DEPRECATION") vibrator.vibrate(12)
        }
        @JavascriptInterface fun shareTrack(title: String, text: String) {
            activity.runOnUiThread { activity.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_SUBJECT, title).putExtra(Intent.EXTRA_TEXT, text), "Поделиться")) }
        }
        @JavascriptInterface fun openBatterySettings() {
            if (Build.VERSION.SDK_INT >= 23) activity.runOnUiThread {
                try { activity.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${activity.packageName}"))) }
                catch (_: Exception) { try { activity.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) } catch (_: Exception) { } }
            }
        }
        @JavascriptInterface fun getDynamicAccentColor(): String = if (Build.VERSION.SDK_INT >= 31) try { String.format("#%06X", 0xFFFFFF and activity.getColor(android.R.color.system_accent1_400)) } catch (_: Exception) { "" } else ""
        @JavascriptInterface fun setShakeToSkip(enabled: Boolean) { activity.runOnUiThread { activity.setShakeToSkip(enabled) } }
        @JavascriptInterface fun setNativeEq(gains: String) { activity.runOnUiThread { activity.applyNativeEqualizer(gains) } }
        @JavascriptInterface fun updatePlayback(title: String, artist: String, playing: Boolean, radio: Boolean) = updatePlaybackFull(title, artist, playing, radio, "", 0)
        @JavascriptInterface fun updatePlaybackFull(title: String, artist: String, playing: Boolean, radio: Boolean, cover: String, duration: Long) {
            audioPlaying = playing
            val intent = Intent(activity, AudioService::class.java).apply {
                putExtra(AudioService.EXTRA_TITLE, title); putExtra(AudioService.EXTRA_ARTIST, artist)
                putExtra(AudioService.EXTRA_PLAYING, playing); putExtra(AudioService.EXTRA_RADIO, radio)
                putExtra(AudioService.EXTRA_COVER, cover); putExtra(AudioService.EXTRA_DURATION, duration * 1000)
            }
            try { if (playing && Build.VERSION.SDK_INT >= 26) activity.startForegroundService(intent) else activity.startService(intent) } catch (_: Exception) { }
            try {
                val autoSync = Intent(activity, MexMediaBrowserService::class.java).apply {
                    action = MexMediaBrowserService.ACTION_SYNC_WEBVIEW
                    putExtra(AudioService.EXTRA_TITLE, title); putExtra(AudioService.EXTRA_ARTIST, artist)
                    putExtra(AudioService.EXTRA_PLAYING, playing); putExtra(AudioService.EXTRA_RADIO, radio)
                }
                activity.startService(autoSync)
            } catch (_: Exception) { }
        }
    }

    companion object {
        @JvmStatic var activeWebView: WebView? = null
        @JvmStatic var audioPlaying = false
        private val io = Executors.newSingleThreadExecutor()
    }

    private fun setShakeToSkip(enabled: Boolean) {
        if (shakeEnabled == enabled) return
        shakeEnabled = enabled
        val sensor = sensorManager?.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) ?: return
        if (enabled) sensorManager?.registerListener(shakeListener, sensor, SensorManager.SENSOR_DELAY_GAME)
        else sensorManager?.unregisterListener(shakeListener)
    }
}
