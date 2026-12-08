package com.mexplayer.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.Dialog;
import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Insets;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.audiofx.Equalizer;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.util.ArrayList;
import java.util.List;

public class MainActivity extends Activity {
    private static final String VK_AUTH_URL = "https://oauth.vk.com/authorize?client_id=6463690&scope=1073737727&redirect_uri=https://oauth.vk.com/blank.html&display=mobile&response_type=token&revoke=1";

    FrameLayout rootContainer;
    WebView webView;
    LocalServer localServer;
    volatile boolean isAudioPlaying = false;
    volatile boolean shakeToSkipEnabled = false;
    volatile boolean hapticEnabled = true;
    volatile boolean pausedByFocusLoss = false;
    private MediaCmdReceiver mediaReceiver;
    private UpdateDownloadReceiver updateReceiver;
    private NoisyReceiver noisyReceiver;
    private ScreenOffReceiver screenOffReceiver;
    private AudioManager audioManager;
    private AudioFocusListener focusListener;
    private AudioFocusRequest focusRequest;
    private SensorManager sensorManager;
    private ShakeListener shakeListener;
    private Equalizer nativeEqualizer;
    volatile long pendingUpdateDownloadId = -1L;

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        requestNeededPermissions();

        localServer = new LocalServer(this);
        localServer.start();

        webView = new BackgroundWebView(this);
        webView.setBackgroundColor(Color.parseColor("#0c0d14"));

        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setAllowFileAccess(true);
        ws.setAllowContentAccess(true);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        ws.setUserAgentString(ws.getUserAgentString() + " MexPlayerAndroid/1.1");

        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new MexWebViewClient(this));

        webView.addJavascriptInterface(new AndroidBridge(this), "MexAndroid");
        rootContainer = new FrameLayout(this);
        rootContainer.setBackgroundColor(Color.parseColor("#0c0d14"));
        rootContainer.addView(webView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));
        setContentView(rootContainer);
        setupEdgeToEdgeAndCutout();
        setupPredictiveBack();
        webView.loadUrl("http://127.0.0.1:" + LocalServer.PORT + "/");

        mediaReceiver = new MediaCmdReceiver(this);
        IntentFilter f = new IntentFilter(AudioService.ACTION_MEDIA_CMD);
        f.addAction(MexMediaBrowserService.ACTION_PAUSE_WEBVIEW);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(mediaReceiver, f, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(mediaReceiver, f);
        }

        updateReceiver = new UpdateDownloadReceiver(this);
        IntentFilter uf = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(updateReceiver, uf, Context.RECEIVER_EXPORTED);
        } else {
            registerReceiver(updateReceiver, uf);
        }

        // Auto-pause when Bluetooth or wired headphones disconnect
        noisyReceiver = new NoisyReceiver(this);
        IntentFilter nf = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(noisyReceiver, nf, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(noisyReceiver, nf);
        }

        // Keep WebView & AudioContext alive immediately when screen locks
        screenOffReceiver = new ScreenOffReceiver(this);
        IntentFilter sf = new IntentFilter(Intent.ACTION_SCREEN_OFF);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(screenOffReceiver, sf, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(screenOffReceiver, sf);
        }

        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        focusListener = new AudioFocusListener(this);
        sensorManager = (SensorManager) getSystemService(Context.SENSOR_SERVICE);
        shakeListener = new ShakeListener(this);
    }

    private void requestNeededPermissions() {
        List<String> perms = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.POST_NOTIFICATIONS);
            }
            if (checkSelfPermission(Manifest.permission.READ_MEDIA_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.READ_MEDIA_AUDIO);
            }
        } else if (Build.VERSION.SDK_INT >= 23) {
            if (checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                perms.add(Manifest.permission.READ_EXTERNAL_STORAGE);
            }
        }
        if (!perms.isEmpty()) {
            requestPermissions(perms.toArray(new String[0]), 101);
        }
    }

    void openExternal(String url) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (Exception ignored) {}
    }

    void downloadAudio(String url, String filename) {
        try {
            String safeName = (filename == null || filename.trim().isEmpty()) ? "MexPlayer_track.mp3" : filename.replaceAll("[\\\\/:*?\"<>|]", "_");
            if (!safeName.toLowerCase().endsWith(".mp3")) safeName = safeName + ".mp3";
            DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
            if (dm != null) {
                DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
                req.setTitle(safeName);
                req.setDescription("Mex Player");
                req.setMimeType("audio/mpeg");
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, safeName);
                dm.enqueue(req);
                Toast.makeText(this, "Скачивание: " + safeName, Toast.LENGTH_SHORT).show();
            } else {
                openExternal(url);
            }
        } catch (Exception e) {
            openExternal(url);
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    void openVkLoginDialog() {
        try {
            Dialog dlg = new Dialog(this, android.R.style.Theme_Material_NoActionBar);
            dlg.requestWindowFeature(Window.FEATURE_NO_TITLE);

            LinearLayout root = new LinearLayout(this);
            root.setOrientation(LinearLayout.VERTICAL);
            root.setBackgroundColor(Color.parseColor("#0c0d14"));

            LinearLayout bar = new LinearLayout(this);
            bar.setOrientation(LinearLayout.HORIZONTAL);
            bar.setGravity(Gravity.CENTER_VERTICAL);
            bar.setBackgroundColor(Color.parseColor("#131624"));
            bar.setPadding(24, 18, 16, 18);

            TextView title = new TextView(this);
            title.setText("Вход через VK ID");
            title.setTextColor(Color.WHITE);
            title.setTextSize(16f);
            LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            bar.addView(title, tlp);

            Button btnBrowser = new Button(this);
            btnBrowser.setText("В браузере");
            btnBrowser.setTextColor(Color.parseColor("#7dd3fc"));
            btnBrowser.setBackgroundColor(Color.TRANSPARENT);
            btnBrowser.setAllCaps(false);
            btnBrowser.setOnClickListener(new DialogBrowserClick(this, dlg));
            bar.addView(btnBrowser);

            Button btnClose = new Button(this);
            btnClose.setText("✕");
            btnClose.setTextColor(Color.WHITE);
            btnClose.setBackgroundColor(Color.TRANSPARENT);
            btnClose.setOnClickListener(new DialogCloseClick(dlg));
            bar.addView(btnClose);

            WebView authWv = new WebView(this);
            authWv.setBackgroundColor(Color.WHITE);
            CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            cm.setAcceptThirdPartyCookies(authWv, true);

            WebSettings aws = authWv.getSettings();
            aws.setJavaScriptEnabled(true);
            aws.setDomStorageEnabled(true);
            aws.setDatabaseEnabled(true);
            aws.setJavaScriptCanOpenWindowsAutomatically(true);
            aws.setSupportMultipleWindows(false);
            aws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
            aws.setUserAgentString("Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36");

            authWv.setWebChromeClient(new WebChromeClient());
            authWv.setWebViewClient(new VkAuthWebViewClient(this, dlg));

            root.addView(bar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            root.addView(authWv, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
            if (Build.VERSION.SDK_INT >= 30) {
                root.setOnApplyWindowInsetsListener(new EdgeInsetsListener());
            }

            dlg.setContentView(root, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            ));
            dlg.show();
            authWv.loadUrl(VK_AUTH_URL);
        } catch (Exception e) {
            openExternal(VK_AUTH_URL);
        }
    }

    private static class DialogCloseClick implements View.OnClickListener {
        private final Dialog dlg;
        DialogCloseClick(Dialog dlg) { this.dlg = dlg; }
        @Override public void onClick(View v) { dlg.dismiss(); }
    }

    private static class DialogBrowserClick implements View.OnClickListener {
        private final MainActivity act;
        private final Dialog dlg;
        DialogBrowserClick(MainActivity act, Dialog dlg) { this.act = act; this.dlg = dlg; }
        @Override public void onClick(View v) { dlg.dismiss(); act.openExternal(VK_AUTH_URL); }
    }

    void onVkTokenCaptured(String fullUrl) {
        if (localServer != null) {
            localServer.saveTokenDirect(fullUrl);
        }
        runOnUiThread(new ReloadSessionRunnable(this));
    }

    private static class ReloadSessionRunnable implements Runnable {
        private final MainActivity act;
        ReloadSessionRunnable(MainActivity act) { this.act = act; }
        @Override
        public void run() {
            Toast.makeText(act, "VK ID подключён!", Toast.LENGTH_SHORT).show();
            if (act.webView != null) {
                act.webView.evaluateJavascript("if (window.closeModal) closeModal('authModal'); setTimeout(function(){ if (window.loadSavedSession) window.loadSavedSession(); }, 400); setTimeout(function(){ if (window.loadSavedSession) window.loadSavedSession(); }, 1800);", null);
            }
        }
    }

    private void setupEdgeToEdgeAndCutout() {
        Window w = getWindow();
        if (w != null) {
            if (Build.VERSION.SDK_INT >= 30) {
                WindowManager.LayoutParams lp = w.getAttributes();
                lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
                w.setAttributes(lp);
            } else if (Build.VERSION.SDK_INT >= 28) {
                WindowManager.LayoutParams lp = w.getAttributes();
                lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                w.setAttributes(lp);
            }
            if (Build.VERSION.SDK_INT >= 30) {
                w.setDecorFitsSystemWindows(false);
            }
        }
        if (rootContainer != null && Build.VERSION.SDK_INT >= 30) {
            rootContainer.setOnApplyWindowInsetsListener(new EdgeInsetsListener());
            rootContainer.requestApplyInsets();
        }
    }

    private void setupPredictiveBack() {
        if (Build.VERSION.SDK_INT >= 33) {
            try {
                getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                    new PredictiveBackCallback(this)
                );
            } catch (Exception ignored) {}
        }
    }

    void handleBackNavigation() {
        if (webView != null) {
            webView.evaluateJavascript(
                "(function(){var dl=document.getElementById('downloadStatusPill');if(dl&&dl.classList.contains('visible')){if(typeof hideDownloadPill==='function')hideDownloadPill();return 'handled';}var np=document.getElementById('nowPlayingOverlay');if(np&&np.classList.contains('open')){toggleNowPlayingView(false);return 'handled';}var q=document.getElementById('queueDrawer');if(q&&q.classList.contains('open')){toggleQueueDrawer(false);return 'handled';}var m=document.querySelector('.modal-overlay.active, .modal-overlay.open');if(m){m.classList.remove('active');m.classList.remove('open');return 'handled';}if(typeof lastActiveTab!=='undefined'&&lastActiveTab!=='home'){switchTab('home');return 'handled';}return 'exit';})()",
                value -> {
                    if (value == null || !value.contains("handled")) {
                        moveTaskToBack(true);
                    }
                }
            );
        } else {
            moveTaskToBack(true);
        }
    }

    @Override
    public void onBackPressed() {
        handleBackNavigation();
    }

    void installApkUpdate(String url) {
        if (url == null || (!url.startsWith("https://github.com/Mextrim/Mex-Player-VK/") && !url.startsWith("https://objects.githubusercontent.com/"))) {
            return;
        }
        try {
            DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
            if (dm != null) {
                DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
                req.setTitle("Обновление Mex Player");
                req.setDescription("Загрузка новой версии APK...");
                req.setMimeType("application/vnd.android.package-archive");
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "MexPlayer_update.apk");
                pendingUpdateDownloadId = dm.enqueue(req);
                Toast.makeText(this, "Загрузка обновления Mex Player...", Toast.LENGTH_SHORT).show();
            } else {
                openExternal(url);
            }
        } catch (Exception e) {
            openExternal(url);
        }
    }

    void launchDownloadedApk(long downloadId) {
        try {
            DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
            if (dm == null) return;
            Uri apkUri = dm.getUriForDownloadedFile(downloadId);
            if (apkUri == null) return;
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (Exception e) {
            Toast.makeText(this, "Откройте MexPlayer_update.apk в Загрузках", Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (webView != null && isAudioPlaying) {
            try {
                webView.onResume();
                webView.resumeTimers();
            } catch (Exception ignored) {}
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            try {
                webView.onResume();
                webView.resumeTimers();
            } catch (Exception ignored) {}
        }
    }

    @Override
    protected void onStop() {
        super.onStop();
        keepWebViewAliveInBackground();
    }

    void keepWebViewAliveInBackground() {
        if (webView != null && isAudioPlaying) {
            try {
                webView.onResume();
                webView.resumeTimers();
                webView.evaluateJavascript("if (typeof window.ensureBgAudioAlive === 'function') window.ensureBgAudioAlive();", null);
            } catch (Exception ignored) {}
        }
    }

    @Override
    protected void onDestroy() {
        if (mediaReceiver != null) {
            try { unregisterReceiver(mediaReceiver); } catch (Exception ignored) {}
            mediaReceiver = null;
        }
        if (updateReceiver != null) {
            try { unregisterReceiver(updateReceiver); } catch (Exception ignored) {}
            updateReceiver = null;
        }
        if (noisyReceiver != null) {
            try { unregisterReceiver(noisyReceiver); } catch (Exception ignored) {}
            noisyReceiver = null;
        }
        if (screenOffReceiver != null) {
            try { unregisterReceiver(screenOffReceiver); } catch (Exception ignored) {}
            screenOffReceiver = null;
        }
        setShakeEnabledInternal(false);
        abandonAudioFocusInternal();
        if (nativeEqualizer != null) {
            try { nativeEqualizer.release(); } catch (Exception ignored) {}
            nativeEqualizer = null;
        }
        Intent svc = new Intent(this, AudioService.class);
        stopService(svc);
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        if (localServer != null) {
            localServer.stop();
        }
        super.onDestroy();
    }

    private static class MediaCmdReceiver extends BroadcastReceiver {
        private final MainActivity act;
        MediaCmdReceiver(MainActivity act) { this.act = act; }
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null || act.webView == null) return;
            if (MexMediaBrowserService.ACTION_PAUSE_WEBVIEW.equals(intent.getAction())) {
                act.webView.evaluateJavascript("if (typeof audio !== 'undefined' && audio && !audio.paused) { audio.pause(); if (typeof isPlaying !== 'undefined') isPlaying = false; if (typeof updatePlayerUI === 'function') updatePlayerUI(); }", null);
                return;
            }
            String cmd = intent.getStringExtra("cmd");
            if (AudioService.ACTION_PREV.equals(cmd)) {
                act.webView.evaluateJavascript("if (typeof prevTrack === 'function') prevTrack();", null);
            } else if (AudioService.ACTION_TOGGLE.equals(cmd)) {
                act.webView.evaluateJavascript("if (typeof togglePlay === 'function') togglePlay();", null);
            } else if (AudioService.ACTION_NEXT.equals(cmd)) {
                act.webView.evaluateJavascript("if (typeof nextTrack === 'function') nextTrack();", null);
            }
        }
    }

    private static class MexWebViewClient extends WebViewClient {
        private final MainActivity activity;
        MexWebViewClient(MainActivity act) { this.activity = act; }
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (uri != null && "127.0.0.1".equals(uri.getHost())) {
                return false;
            }
            if (uri != null) {
                activity.openExternal(uri.toString());
                return true;
            }
            return false;
        }
    }

    private static class VkAuthWebViewClient extends WebViewClient {
        private final MainActivity activity;
        private final Dialog dialog;
        private boolean captured = false;

        VkAuthWebViewClient(MainActivity act, Dialog dlg) {
            this.activity = act;
            this.dialog = dlg;
        }

        private boolean checkTokenUrl(String url) {
            if (captured || url == null) return false;
            if (url.contains("access_token=")) {
                captured = true;
                try { CookieManager.getInstance().flush(); } catch (Exception ignored) {}
                dialog.dismiss();
                activity.onVkTokenCaptured(url);
                return true;
            }
            return false;
        }

        @Override
        public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
            checkTokenUrl(url);
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            checkTokenUrl(url);
        }

        @Override
        public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
            checkTokenUrl(url);
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String u = uri != null ? uri.toString() : "";
            if (checkTokenUrl(u)) return true;
            if (!u.startsWith("http://") && !u.startsWith("https://")) {
                // Prevent ERR_UNKNOWN_URL_SCHEME when VK attempts vk:// or intent:// deep links
                return true;
            }
            return false;
        }
    }

    private static class AndroidBridge {
        private final MainActivity activity;
        AndroidBridge(MainActivity act) { this.activity = act; }

        @JavascriptInterface
        public void openExternalUrl(String url) {
            activity.runOnUiThread(new OpenExtRunnable(activity, url));
        }

        @JavascriptInterface
        public void openVkLogin() {
            activity.runOnUiThread(new OpenVkRunnable(activity));
        }

        @JavascriptInterface
        public void downloadTrack(String url, String filename) {
            activity.runOnUiThread(new DownloadRunnable(activity, url, filename));
        }

        @JavascriptInterface
        public void installApkUpdate(String url) {
            activity.runOnUiThread(new InstallUpdateRunnable(activity, url));
        }

        @JavascriptInterface
        public void setSystemBarColor(String hexColor, boolean isLight) {
            activity.runOnUiThread(new SystemBarRunnable(activity, hexColor, isLight));
        }

        @JavascriptInterface
        public void setShakeToSkip(boolean enabled) {
            activity.runOnUiThread(new ShakeToggleRunnable(activity, enabled));
        }

        @JavascriptInterface
        public void setKeepScreenOn(boolean enabled) {
            activity.runOnUiThread(new KeepScreenRunnable(activity, enabled));
        }

        @JavascriptInterface
        public void setHapticEnabled(boolean enabled) {
            activity.hapticEnabled = enabled;
        }

        @JavascriptInterface
        public void vibrateTick() {
            if (!activity.hapticEnabled) return;
            activity.doHapticTick();
        }

        @JavascriptInterface
        public void shareTrack(String title, String text) {
            activity.runOnUiThread(new ShareTrackRunnable(activity, title, text));
        }

        @JavascriptInterface
        public void openBatterySettings() {
            activity.runOnUiThread(new BatterySettingsRunnable(activity));
        }

        @JavascriptInterface
        public String getDynamicAccentColor() {
            if (Build.VERSION.SDK_INT >= 31) {
                try {
                    int c = activity.getColor(android.R.color.system_accent1_400);
                    return String.format("#%06X", (0xFFFFFF & c));
                } catch (Exception ignored) {}
            }
            return "";
        }

        @JavascriptInterface
        public int getAndroidApiLevel() {
            return Build.VERSION.SDK_INT;
        }

        @JavascriptInterface
        public void setNativeEq(String gainsCsv) {
            activity.applyNativeEqualizer(gainsCsv);
        }

        @JavascriptInterface
        public void updatePlayback(String title, String artist, boolean playing, boolean isRadio) {
            updatePlaybackFull(title, artist, playing, isRadio, "", 0L);
        }

        @JavascriptInterface
        public void updatePlaybackFull(String title, String artist, boolean playing, boolean isRadio, String cover, long durationSec) {
            activity.isAudioPlaying = playing;
            if (playing) {
                activity.requestAudioFocusInternal();
            } else {
                activity.abandonAudioFocusInternal();
            }
            Intent svc = new Intent(activity, AudioService.class);
            svc.putExtra(AudioService.EXTRA_TITLE, title);
            svc.putExtra(AudioService.EXTRA_ARTIST, artist);
            svc.putExtra(AudioService.EXTRA_COVER, cover != null ? cover : "");
            svc.putExtra(AudioService.EXTRA_DURATION, durationSec > 0 ? durationSec * 1000L : 0L);
            svc.putExtra(AudioService.EXTRA_PLAYING, playing);
            svc.putExtra(AudioService.EXTRA_RADIO, isRadio);
            try {
                if (playing && Build.VERSION.SDK_INT >= 26) {
                    activity.startForegroundService(svc);
                } else {
                    activity.startService(svc);
                }
            } catch (Exception ignored) {}

            // Sync active WebView playback state to Android Auto MediaSession
            try {
                Intent autoSync = new Intent(activity, MexMediaBrowserService.class);
                autoSync.setAction(MexMediaBrowserService.ACTION_SYNC_WEBVIEW);
                autoSync.putExtra(AudioService.EXTRA_TITLE, title);
                autoSync.putExtra(AudioService.EXTRA_ARTIST, artist);
                autoSync.putExtra(AudioService.EXTRA_PLAYING, playing);
                autoSync.putExtra(AudioService.EXTRA_RADIO, isRadio);
                activity.startService(autoSync);
            } catch (Exception ignored) {}
        }
    }

    private static class BackgroundWebView extends WebView {
        private final MainActivity host;
        BackgroundWebView(MainActivity act) {
            super(act);
            this.host = act;
        }
        @Override
        protected void onWindowVisibilityChanged(int visibility) {
            if (visibility != View.VISIBLE && host != null && host.isAudioPlaying) {
                super.onWindowVisibilityChanged(View.VISIBLE);
            } else {
                super.onWindowVisibilityChanged(visibility);
            }
        }
        @Override
        protected void onVisibilityChanged(View changedView, int visibility) {
            if (visibility != View.VISIBLE && host != null && host.isAudioPlaying) {
                super.onVisibilityChanged(changedView, View.VISIBLE);
            } else {
                super.onVisibilityChanged(changedView, visibility);
            }
        }
    }

    private static class ScreenOffReceiver extends BroadcastReceiver {
        private final MainActivity act;
        ScreenOffReceiver(MainActivity act) { this.act = act; }
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent != null && Intent.ACTION_SCREEN_OFF.equals(intent.getAction())) {
                act.keepWebViewAliveInBackground();
            }
        }
    }

    void applyNativeEqualizer(String gainsCsv) {
        if (gainsCsv == null || gainsCsv.trim().isEmpty()) return;
        try {
            String[] parts = gainsCsv.split(",");
            float[] gains = new float[parts.length];
            boolean anyNonZero = false;
            for (int i = 0; i < parts.length; i++) {
                gains[i] = Float.parseFloat(parts[i].trim());
                if (Math.abs(gains[i]) > 0.1f) anyNonZero = true;
            }
            if (!anyNonZero && nativeEqualizer == null) return;
            if (nativeEqualizer == null) {
                nativeEqualizer = new Equalizer(0, 0);
            }
            nativeEqualizer.setEnabled(anyNonZero);
            short bands = nativeEqualizer.getNumberOfBands();
            short[] range = nativeEqualizer.getBandLevelRange();
            short minMb = range[0];
            short maxMb = range[1];
            for (short b = 0; b < bands; b++) {
                int idx = Math.min(gains.length - 1, (int) Math.round((double) b * (gains.length - 1) / Math.max(1, bands - 1)));
                short level = (short) Math.max(minMb, Math.min(maxMb, Math.round(gains[idx] * 100.0f)));
                nativeEqualizer.setBandLevel(b, level);
            }
        } catch (Exception ignored) {}
    }

    void requestAudioFocusInternal() {
        if (audioManager == null || focusListener == null) return;
        try {
            if (Build.VERSION.SDK_INT >= 26) {
                if (focusRequest == null) {
                    AudioAttributes attrs = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build();
                    focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                        .setAudioAttributes(attrs)
                        .setAcceptsDelayedFocusGain(true)
                        .setOnAudioFocusChangeListener(focusListener)
                        .build();
                }
                audioManager.requestAudioFocus(focusRequest);
            } else {
                audioManager.requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN);
            }
        } catch (Exception ignored) {}
    }

    void abandonAudioFocusInternal() {
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= 26 && focusRequest != null) {
                audioManager.abandonAudioFocusRequest(focusRequest);
            } else if (focusListener != null) {
                audioManager.abandonAudioFocus(focusListener);
            }
        } catch (Exception ignored) {}
    }

    void setShakeEnabledInternal(boolean enabled) {
        shakeToSkipEnabled = enabled;
        if (sensorManager == null || shakeListener == null) return;
        try {
            sensorManager.unregisterListener(shakeListener);
            if (enabled) {
                Sensor accel = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
                if (accel != null) {
                    sensorManager.registerListener(shakeListener, accel, SensorManager.SENSOR_DELAY_UI);
                }
            }
        } catch (Exception ignored) {}
    }

    void doHapticTick() {
        try {
            Vibrator vib = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
            if (vib != null && vib.hasVibrator()) {
                if (Build.VERSION.SDK_INT >= 26) {
                    vib.vibrate(VibrationEffect.createOneShot(16, VibrationEffect.DEFAULT_AMPLITUDE));
                } else {
                    vib.vibrate(16);
                }
            }
        } catch (Exception ignored) {}
    }

    void pauseWebViewAudio(String reasonToast) {
        if (webView == null) return;
        String js = "if (typeof audio !== 'undefined' && audio && !audio.paused) { audio.pause(); if (typeof isPlaying !== 'undefined') isPlaying = false; if (typeof updatePlayerUI === 'function') updatePlayerUI(); if (typeof syncTrackState === 'function') syncTrackState(false, true);"
            + (reasonToast != null ? (" if (typeof showToast === 'function') showToast('" + reasonToast + "', 'fa-solid fa-headphones');") : "")
            + " }";
        webView.evaluateJavascript(js, null);
    }

    private static class NoisyReceiver extends BroadcastReceiver {
        private final MainActivity act;
        NoisyReceiver(MainActivity act) { this.act = act; }
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent != null && AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                act.pauseWebViewAudio("Наушники отключены — пауза");
            }
        }
    }

    private static class AudioFocusListener implements AudioManager.OnAudioFocusChangeListener {
        private final MainActivity act;
        AudioFocusListener(MainActivity act) { this.act = act; }
        @Override
        public void onAudioFocusChange(int focusChange) {
            if (act.webView == null) return;
            if (focusChange == AudioManager.AUDIOFOCUS_LOSS || focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                if (act.isAudioPlaying) {
                    act.pausedByFocusLoss = (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT);
                    act.runOnUiThread(new FocusPauseRunnable(act));
                }
            } else if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
                act.runOnUiThread(new DuckRunnable(act, true));
            } else if (focusChange == AudioManager.AUDIOFOCUS_GAIN) {
                act.runOnUiThread(new DuckRunnable(act, false));
                if (act.pausedByFocusLoss) {
                    act.pausedByFocusLoss = false;
                    act.runOnUiThread(new FocusResumeRunnable(act));
                }
            }
        }
    }

    private static class FocusPauseRunnable implements Runnable {
        private final MainActivity act;
        FocusPauseRunnable(MainActivity act) { this.act = act; }
        @Override public void run() { act.pauseWebViewAudio(null); }
    }

    private static class FocusResumeRunnable implements Runnable {
        private final MainActivity act;
        FocusResumeRunnable(MainActivity act) { this.act = act; }
        @Override public void run() {
            if (act.webView != null) {
                act.webView.evaluateJavascript("if (typeof audio !== 'undefined' && audio && audio.paused && typeof togglePlay === 'function') { togglePlay(); }", null);
            }
        }
    }

    private static class DuckRunnable implements Runnable {
        private final MainActivity act;
        private final boolean duck;
        DuckRunnable(MainActivity act, boolean duck) { this.act = act; this.duck = duck; }
        @Override public void run() {
            if (act.webView != null) {
                String js = duck
                    ? "if (typeof audio !== 'undefined' && audio) { audio.volume = Math.min(audio.volume, 0.25); }"
                    : "if (typeof audio !== 'undefined' && audio && typeof volume !== 'undefined') { audio.volume = isMuted ? 0 : volume; }";
                act.webView.evaluateJavascript(js, null);
            }
        }
    }

    private static class ShakeListener implements SensorEventListener {
        private final MainActivity act;
        private long lastShakeMs = 0L;
        ShakeListener(MainActivity act) { this.act = act; }
        @Override
        public void onSensorChanged(SensorEvent event) {
            if (!act.shakeToSkipEnabled || !act.isAudioPlaying || event == null || event.values == null || event.values.length < 3) return;
            float gx = event.values[0] / SensorManager.GRAVITY_EARTH;
            float gy = event.values[1] / SensorManager.GRAVITY_EARTH;
            float gz = event.values[2] / SensorManager.GRAVITY_EARTH;
            double gForce = Math.sqrt(gx * gx + gy * gy + gz * gz);
            long now = System.currentTimeMillis();
            if (gForce > 2.45 && (now - lastShakeMs) > 1400L) {
                lastShakeMs = now;
                act.doHapticTick();
                act.runOnUiThread(new ShakeNextRunnable(act));
            }
        }
        @Override public void onAccuracyChanged(Sensor sensor, int accuracy) {}
    }

    private static class ShakeNextRunnable implements Runnable {
        private final MainActivity act;
        ShakeNextRunnable(MainActivity act) { this.act = act; }
        @Override public void run() {
            if (act.webView != null) {
                act.webView.evaluateJavascript("if (typeof nextTrack === 'function') { nextTrack(); if (typeof showToast === 'function') showToast('Встряхивание: следующий трек', 'fa-solid fa-forward-step'); }", null);
            }
        }
    }

    private static class ShakeToggleRunnable implements Runnable {
        private final MainActivity act;
        private final boolean enabled;
        ShakeToggleRunnable(MainActivity act, boolean enabled) { this.act = act; this.enabled = enabled; }
        @Override public void run() { act.setShakeEnabledInternal(enabled); }
    }

    private static class KeepScreenRunnable implements Runnable {
        private final MainActivity act;
        private final boolean enabled;
        KeepScreenRunnable(MainActivity act, boolean enabled) { this.act = act; this.enabled = enabled; }
        @Override public void run() {
            Window w = act.getWindow();
            if (w == null) return;
            if (enabled) w.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else w.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
    }

    private static class ShareTrackRunnable implements Runnable {
        private final MainActivity act;
        private final String title;
        private final String text;
        ShareTrackRunnable(MainActivity act, String title, String text) { this.act = act; this.title = title; this.text = text; }
        @Override public void run() {
            try {
                Intent i = new Intent(Intent.ACTION_SEND);
                i.setType("text/plain");
                i.putExtra(Intent.EXTRA_SUBJECT, title != null ? title : "Mex Player");
                i.putExtra(Intent.EXTRA_TEXT, text != null ? text : "");
                act.startActivity(Intent.createChooser(i, "Поделиться треком"));
            } catch (Exception ignored) {}
        }
    }

    private static class BatterySettingsRunnable implements Runnable {
        private final MainActivity act;
        BatterySettingsRunnable(MainActivity act) { this.act = act; }
        @Override public void run() {
            try {
                if (Build.VERSION.SDK_INT >= 23) {
                    Intent direct = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + act.getPackageName()));
                    direct.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    act.startActivity(direct);
                    return;
                }
            } catch (Exception ignored) {}
            try {
                Intent i = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                act.startActivity(i);
            } catch (Exception e) {
                try {
                    Intent i2 = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + act.getPackageName()));
                    i2.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    act.startActivity(i2);
                } catch (Exception ignored) {}
            }
        }
    }

    private static class OpenExtRunnable implements Runnable {
        private final MainActivity act;
        private final String url;
        OpenExtRunnable(MainActivity act, String url) { this.act = act; this.url = url; }
        @Override public void run() { act.openExternal(url); }
    }

    private static class OpenVkRunnable implements Runnable {
        private final MainActivity act;
        OpenVkRunnable(MainActivity act) { this.act = act; }
        @Override public void run() { act.openVkLoginDialog(); }
    }

    private static class DownloadRunnable implements Runnable {
        private final MainActivity act;
        private final String url;
        private final String filename;
        DownloadRunnable(MainActivity act, String url, String filename) { this.act = act; this.url = url; this.filename = filename; }
        @Override public void run() { act.downloadAudio(url, filename); }
    }

    private static class InstallUpdateRunnable implements Runnable {
        private final MainActivity act;
        private final String url;
        InstallUpdateRunnable(MainActivity act, String url) { this.act = act; this.url = url; }
        @Override public void run() { act.installApkUpdate(url); }
    }

    private static class SystemBarRunnable implements Runnable {
        private final MainActivity act;
        private final String hex;
        private final boolean isLight;
        SystemBarRunnable(MainActivity act, String hex, boolean isLight) {
            this.act = act; this.hex = hex; this.isLight = isLight;
        }
        @Override
        public void run() {
            try {
                int color = Color.parseColor(hex);
                Window w = act.getWindow();
                if (w != null) {
                    w.setStatusBarColor(color);
                    w.setNavigationBarColor(color);
                    View decor = w.getDecorView();
                    if (decor != null) {
                        decor.setBackgroundColor(color);
                        if (Build.VERSION.SDK_INT >= 30) {
                            WindowInsetsController ctrl = w.getInsetsController();
                            if (ctrl != null) {
                                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                                ctrl.setSystemBarsAppearance(isLight ? mask : 0, mask);
                            }
                        } else if (Build.VERSION.SDK_INT >= 23) {
                            int flags = decor.getSystemUiVisibility();
                            if (isLight) {
                                flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                                if (Build.VERSION.SDK_INT >= 26) flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                            } else {
                                flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                                if (Build.VERSION.SDK_INT >= 26) flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                            }
                            decor.setSystemUiVisibility(flags);
                        }
                    }
                }
                if (act.rootContainer != null) {
                    act.rootContainer.setBackgroundColor(color);
                }
                if (act.webView != null) {
                    act.webView.setBackgroundColor(color);
                }
            } catch (Exception ignored) {}
        }
    }

    private static class EdgeInsetsListener implements View.OnApplyWindowInsetsListener {
        @Override
        public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
            if (Build.VERSION.SDK_INT >= 30 && insets != null) {
                Insets bars = insets.getInsets(
                    WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout()
                    | WindowInsets.Type.ime()
                );
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsets.CONSUMED;
            }
            return insets;
        }
    }

    private static class PredictiveBackCallback implements OnBackInvokedCallback {
        private final MainActivity act;
        PredictiveBackCallback(MainActivity act) { this.act = act; }
        @Override
        public void onBackInvoked() {
            act.handleBackNavigation();
        }
    }

    private static class UpdateDownloadReceiver extends BroadcastReceiver {
        private final MainActivity act;
        UpdateDownloadReceiver(MainActivity act) { this.act = act; }
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null) return;
            long id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L);
            if (id != -1L && id == act.pendingUpdateDownloadId) {
                act.pendingUpdateDownloadId = -1L;
                act.launchDownloadedApk(id);
            }
        }
    }
}
