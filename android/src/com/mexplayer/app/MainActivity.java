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
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.util.ArrayList;
import java.util.List;

public class MainActivity extends Activity {
    private static final String VK_AUTH_URL = "https://oauth.vk.com/authorize?client_id=6463690&scope=1073737727&redirect_uri=https://oauth.vk.com/blank.html&display=mobile&response_type=token&revoke=1";

    WebView webView;
    LocalServer localServer;
    volatile boolean isAudioPlaying = false;
    private MediaCmdReceiver mediaReceiver;

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        requestNeededPermissions();

        localServer = new LocalServer(this);
        localServer.start();

        webView = new WebView(this);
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
        setContentView(webView);
        webView.loadUrl("http://127.0.0.1:" + LocalServer.PORT + "/");

        mediaReceiver = new MediaCmdReceiver(this);
        IntentFilter f = new IntentFilter(AudioService.ACTION_MEDIA_CMD);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(mediaReceiver, f, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(mediaReceiver, f);
        }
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

    @Override
    public void onBackPressed() {
        if (webView != null) {
            webView.evaluateJavascript(
                "(function(){var np=document.getElementById('nowPlayingOverlay');if(np&&np.classList.contains('open')){toggleNowPlayingView(false);return 'handled';}var q=document.getElementById('queueDrawer');if(q&&q.classList.contains('open')){toggleQueueDrawer(false);return 'handled';}var m=document.querySelector('.modal-overlay.open');if(m){m.classList.remove('open');return 'handled';}if(typeof lastActiveTab!=='undefined'&&lastActiveTab!=='home'){switchTab('home');return 'handled';}return 'exit';})()",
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
    protected void onDestroy() {
        if (mediaReceiver != null) {
            try { unregisterReceiver(mediaReceiver); } catch (Exception ignored) {}
            mediaReceiver = null;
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
        public void updatePlayback(String title, String artist, boolean playing, boolean isRadio) {
            activity.isAudioPlaying = playing;
            Intent svc = new Intent(activity, AudioService.class);
            svc.putExtra(AudioService.EXTRA_TITLE, title);
            svc.putExtra(AudioService.EXTRA_ARTIST, artist);
            svc.putExtra(AudioService.EXTRA_PLAYING, playing);
            svc.putExtra(AudioService.EXTRA_RADIO, isRadio);
            try {
                if (playing && Build.VERSION.SDK_INT >= 26) {
                    activity.startForegroundService(svc);
                } else {
                    activity.startService(svc);
                }
            } catch (Exception ignored) {}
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
}
