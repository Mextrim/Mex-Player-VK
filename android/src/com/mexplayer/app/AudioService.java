package com.mexplayer.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class AudioService extends Service {
    public static final String CHANNEL_ID = "mexplayer_playback_v2";
    public static final int NOTIF_ID = 1001;
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_ARTIST = "artist";
    public static final String EXTRA_ALBUM = "album";
    public static final String EXTRA_COVER = "cover";
    public static final String EXTRA_DURATION = "duration";
    public static final String EXTRA_PLAYING = "playing";
    public static final String EXTRA_RADIO = "radio";

    public static final String ACTION_PREV = "com.mexplayer.app.ACTION_PREV";
    public static final String ACTION_TOGGLE = "com.mexplayer.app.ACTION_TOGGLE";
    public static final String ACTION_NEXT = "com.mexplayer.app.ACTION_NEXT";
    public static final String ACTION_STOP = "com.mexplayer.app.ACTION_STOP";
    public static final String ACTION_MEDIA_CMD = "com.mexplayer.app.MEDIA_CMD";
    private static final String PREFS = "mexplayer_background_playback";

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private MediaSession mediaSession;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService artPool = Executors.newSingleThreadExecutor();
    private final ReleaseLockRunnable releaseLockRunnable = new ReleaseLockRunnable(this);

    private volatile String curTitle = "Mex Player";
    private volatile String curArtist = "Воспроизведение";
    private volatile String curAlbum = "Mex Player";
    private volatile String curCoverUrl = "";
    private volatile long curDurationMs = 0L;
    private volatile boolean curPlaying = false;
    private volatile boolean curRadio = false;
    private volatile Bitmap curArtBitmap = null;
    private volatile String loadedArtUrl = "";
    private volatile boolean isForegroundStarted = false;

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();

        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "MexPlayer::AudioWakeLock");
            wakeLock.setReferenceCounted(false);
        }

        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                int mode = Build.VERSION.SDK_INT >= 29 ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                wifiLock = wm.createWifiLock(mode, "MexPlayer::WifiLock");
                wifiLock.setReferenceCounted(false);
            }
        } catch (Exception ignored) {}

        mediaSession = new MediaSession(this, "MexPlayerSession");
        mediaSession.setCallback(new SessionCallback(this));
        mediaSession.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        mediaSession.setActive(true);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.getAction() != null) {
            String act = intent.getAction();
            if (ACTION_STOP.equals(act)) {
                getSharedPreferences(PREFS, MODE_PRIVATE).edit().clear().apply();
                curPlaying = false;
                releaseLocks();
                isForegroundStarted = false;
                stopForeground(true);
                stopSelf();
                return START_NOT_STICKY;
            }
            if (ACTION_PREV.equals(act) || ACTION_TOGGLE.equals(act) || ACTION_NEXT.equals(act)) {
                dispatchMediaCmd(act);
                return START_STICKY;
            }
        }

        if (intent == null) {
            restorePlaybackState();
            if (!curPlaying) return START_NOT_STICKY;
            acquireLocks();
            updateSessionAndNotification();
            return START_STICKY;
        }

        String title = intent.getStringExtra(EXTRA_TITLE);
        String artist = intent.getStringExtra(EXTRA_ARTIST);
        String album = intent.getStringExtra(EXTRA_ALBUM);
        String cover = intent.getStringExtra(EXTRA_COVER);
        long durMs = intent.getLongExtra(EXTRA_DURATION, 0L);
        boolean playing = intent.getBooleanExtra(EXTRA_PLAYING, false);
        boolean radio = intent.getBooleanExtra(EXTRA_RADIO, false);

        if (title == null || title.trim().isEmpty()) title = "Mex Player";
        if (artist == null || artist.trim().isEmpty()) {
            artist = radio ? "Прямой эфир" : (playing ? "Воспроизведение" : "Пауза");
        }
        if (cover == null) cover = "";

        curTitle = title;
        curArtist = artist;
        curAlbum = album == null || album.trim().isEmpty() ? (radio ? "Радио" : "Mex Player") : album.trim();
        curCoverUrl = cover;
        curDurationMs = durMs;
        curPlaying = playing;
        curRadio = radio;
        savePlaybackState();

        if (playing) {
            mainHandler.removeCallbacks(releaseLockRunnable);
            acquireLocks();
        } else {
            // Keep WakeLock briefly (60s) so track transitions never sleep the CPU
            mainHandler.removeCallbacks(releaseLockRunnable);
            mainHandler.postDelayed(releaseLockRunnable, 60000L);
        }

        if (!cover.isEmpty() && !cover.equals(loadedArtUrl) && (cover.startsWith("http://") || cover.startsWith("https://"))) {
            artPool.execute(new FetchArtRunnable(this, cover));
        } else if (cover.isEmpty()) {
            loadedArtUrl = "";
            curArtBitmap = null;
        }

        updateSessionAndNotification();
        return START_STICKY;
    }

    private void savePlaybackState() {
        getSharedPreferences(PREFS, MODE_PRIVATE).edit()
            .putString(EXTRA_TITLE, curTitle)
            .putString(EXTRA_ARTIST, curArtist)
            .putString(EXTRA_ALBUM, curAlbum)
            .putString(EXTRA_COVER, curCoverUrl)
            .putLong(EXTRA_DURATION, curDurationMs)
            .putBoolean(EXTRA_PLAYING, curPlaying)
            .putBoolean(EXTRA_RADIO, curRadio)
            .apply();
    }

    private void restorePlaybackState() {
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        curTitle = prefs.getString(EXTRA_TITLE, "Mex Player");
        curArtist = prefs.getString(EXTRA_ARTIST, "Воспроизведение");
        curAlbum = prefs.getString(EXTRA_ALBUM, "Mex Player");
        curCoverUrl = prefs.getString(EXTRA_COVER, "");
        curDurationMs = prefs.getLong(EXTRA_DURATION, 0L);
        curPlaying = prefs.getBoolean(EXTRA_PLAYING, false);
        curRadio = prefs.getBoolean(EXTRA_RADIO, false);
    }

    void dispatchMediaCmd(String action) {
        Intent br = new Intent(ACTION_MEDIA_CMD);
        br.setPackage(getPackageName());
        br.putExtra("cmd", action);
        sendBroadcast(br);
    }

    private void acquireLocks() {
        if (wakeLock != null && !wakeLock.isHeld()) {
            try { wakeLock.acquire(8 * 60 * 60 * 1000L); } catch (Exception ignored) {}
        }
        if (wifiLock != null && !wifiLock.isHeld()) {
            try { wifiLock.acquire(); } catch (Exception ignored) {}
        }
    }

    void releaseLocks() {
        if (wakeLock != null && wakeLock.isHeld()) {
            try { wakeLock.release(); } catch (Exception ignored) {}
        }
        if (wifiLock != null && wifiLock.isHeld()) {
            try { wifiLock.release(); } catch (Exception ignored) {}
        }
    }

    void onArtLoaded(String url, Bitmap bmp) {
        if (url != null && url.equals(curCoverUrl)) {
            loadedArtUrl = url;
            curArtBitmap = bmp;
            updateSessionAndNotification();
        }
    }

    void updateSessionAndNotification() {
        if (mediaSession != null) {
            MediaMetadata.Builder mb = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, curRadio ? ("LIVE • " + curTitle) : curTitle)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, curArtist)
                .putString(MediaMetadata.METADATA_KEY_ALBUM, curRadio ? curAlbum : "Mex Player")
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE, curTitle)
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE, curArtist)
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_DESCRIPTION, curRadio ? curAlbum : "Mex Player");
            if (curDurationMs > 0 && !curRadio) {
                mb.putLong(MediaMetadata.METADATA_KEY_DURATION, curDurationMs);
            }
            if (curArtBitmap != null) {
                mb.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, curArtBitmap);
                mb.putBitmap(MediaMetadata.METADATA_KEY_ART, curArtBitmap);
            }
            mediaSession.setMetadata(mb.build());

            long actions = PlaybackState.ACTION_PLAY
                | PlaybackState.ACTION_PAUSE
                | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_SKIP_TO_NEXT
                | PlaybackState.ACTION_SKIP_TO_PREVIOUS;
            int state = curPlaying ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED;
            PlaybackState ps = new PlaybackState.Builder()
                .setActions(actions)
                .setState(state, PlaybackState.PLAYBACK_POSITION_UNKNOWN, curPlaying ? 1.0f : 0.0f)
                .build();
            mediaSession.setPlaybackState(ps);
            mediaSession.setActive(true);
        }

        Notification notif = buildNotification();
        try {
            if (curPlaying || !isForegroundStarted) {
                if (Build.VERSION.SDK_INT >= 29) {
                    startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
                } else {
                    startForeground(NOTIF_ID, notif);
                }
                isForegroundStarted = true;
            } else {
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(NOTIF_ID, notif);
            }
        } catch (Exception ignored) {
            try {
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (nm != null) nm.notify(NOTIF_ID, notif);
            } catch (Exception ignored2) {}
        }
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID,
                "Воспроизведение Mex Player",
                NotificationManager.IMPORTANCE_LOW
            );
            ch.setShowBadge(false);
            ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private PendingIntent actionPendingIntent(String action, int reqCode) {
        Intent i = new Intent(this, AudioService.class);
        i.setAction(action);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getService(this, reqCode, i, piFlags);
    }

    private Notification buildNotification() {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, openIntent, piFlags);

        Notification.Builder b = Build.VERSION.SDK_INT >= 26
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);

        b.setContentTitle(curRadio ? ("LIVE • " + curTitle) : curTitle)
            .setContentText(curArtist)
            .setSubText(curRadio ? curAlbum : "Mex Player")
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentIntent(pi)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOngoing(curPlaying)
            .setOnlyAlertOnce(true)
            .addAction(android.R.drawable.ic_media_previous, "Назад", actionPendingIntent(ACTION_PREV, 1))
            .addAction(curPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play, curPlaying ? "Пауза" : "Играть", actionPendingIntent(ACTION_TOGGLE, 2))
            .addAction(android.R.drawable.ic_media_next, "Вперёд", actionPendingIntent(ACTION_NEXT, 3));

        // Android 16 / 17 Live Updates promoted ongoing playback metadata
        if (curPlaying && Build.VERSION.SDK_INT >= 35) {
            Bundle liveExtras = new Bundle();
            liveExtras.putBoolean("android.requestPromotedOngoing", true);
            b.addExtras(liveExtras);
            try {
                java.lang.reflect.Method m = b.getClass().getMethod("setShortCriticalText", String.class);
                String chipText = curTitle.length() > 14 ? curTitle.substring(0, 14) : curTitle;
                m.invoke(b, chipText);
            } catch (Exception ignored) {}
        }

        if (curArtBitmap != null) {
            b.setLargeIcon(curArtBitmap);
        }
        if (mediaSession != null) {
            Notification.MediaStyle style = new Notification.MediaStyle()
                .setMediaSession(mediaSession.getSessionToken())
                .setShowActionsInCompactView(0, 1, 2);
            b.setStyle(style);
        }
        return b.build();
    }

    @Override
    public void onDestroy() {
        mainHandler.removeCallbacks(releaseLockRunnable);
        releaseLocks();
        if (mediaSession != null) {
            try {
                mediaSession.setActive(false);
                mediaSession.release();
            } catch (Exception ignored) {}
            mediaSession = null;
        }
        artPool.shutdownNow();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private static class ReleaseLockRunnable implements Runnable {
        private final AudioService svc;
        ReleaseLockRunnable(AudioService svc) { this.svc = svc; }
        @Override
        public void run() {
            if (!svc.curPlaying) {
                svc.releaseLocks();
            }
        }
    }

    private static class SessionCallback extends MediaSession.Callback {
        private final AudioService svc;
        SessionCallback(AudioService svc) { this.svc = svc; }
        @Override public void onPlay() { svc.dispatchMediaCmd(ACTION_TOGGLE); }
        @Override public void onPause() { svc.dispatchMediaCmd(ACTION_TOGGLE); }
        @Override public void onSkipToNext() { svc.dispatchMediaCmd(ACTION_NEXT); }
        @Override public void onSkipToPrevious() { svc.dispatchMediaCmd(ACTION_PREV); }
    }

    private static class FetchArtRunnable implements Runnable {
        private final AudioService svc;
        private final String urlStr;
        FetchArtRunnable(AudioService svc, String urlStr) {
            this.svc = svc;
            this.urlStr = urlStr;
        }
        @Override
        public void run() {
            HttpURLConnection conn = null;
            try {
                URL u = new URL(urlStr);
                conn = (HttpURLConnection) u.openConnection();
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(10000);
                conn.setInstanceFollowRedirects(true);
                if (conn.getResponseCode() >= 200 && conn.getResponseCode() < 300) {
                    try (InputStream is = conn.getInputStream()) {
                        Bitmap bmp = BitmapFactory.decodeStream(is);
                        if (bmp != null) {
                            svc.mainHandler.post(new ApplyArtRunnable(svc, urlStr, bmp));
                        }
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
    }

    private static class ApplyArtRunnable implements Runnable {
        private final AudioService svc;
        private final String urlStr;
        private final Bitmap bmp;
        ApplyArtRunnable(AudioService svc, String urlStr, Bitmap bmp) {
            this.svc = svc;
            this.urlStr = urlStr;
            this.bmp = bmp;
        }
        @Override
        public void run() {
            svc.onArtLoaded(urlStr, bmp);
        }
    }
}
