package com.mexplayer.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

public class AudioService extends Service {
    public static final String CHANNEL_ID = "mexplayer_playback";
    public static final int NOTIF_ID = 1001;
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_ARTIST = "artist";
    public static final String EXTRA_PLAYING = "playing";
    public static final String EXTRA_RADIO = "radio";

    public static final String ACTION_PREV = "com.mexplayer.app.ACTION_PREV";
    public static final String ACTION_TOGGLE = "com.mexplayer.app.ACTION_TOGGLE";
    public static final String ACTION_NEXT = "com.mexplayer.app.ACTION_NEXT";
    public static final String ACTION_MEDIA_CMD = "com.mexplayer.app.MEDIA_CMD";

    private PowerManager.WakeLock wakeLock;

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "MexPlayer::AudioWakeLock");
            wakeLock.setReferenceCounted(false);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.getAction() != null) {
            String act = intent.getAction();
            if (ACTION_PREV.equals(act) || ACTION_TOGGLE.equals(act) || ACTION_NEXT.equals(act)) {
                Intent br = new Intent(ACTION_MEDIA_CMD);
                br.setPackage(getPackageName());
                br.putExtra("cmd", act);
                sendBroadcast(br);
                return START_NOT_STICKY;
            }
        }

        String title = intent != null ? intent.getStringExtra(EXTRA_TITLE) : "Mex Player";
        String artist = intent != null ? intent.getStringExtra(EXTRA_ARTIST) : "";
        boolean playing = intent != null && intent.getBooleanExtra(EXTRA_PLAYING, false);
        boolean radio = intent != null && intent.getBooleanExtra(EXTRA_RADIO, false);

        if (title == null || title.isEmpty()) title = "Mex Player";
        if (artist == null || artist.isEmpty()) {
            artist = radio ? "Прямой эфир" : (playing ? "Воспроизведение" : "Пауза");
        }

        if (playing) {
            if (wakeLock != null && !wakeLock.isHeld()) {
                try { wakeLock.acquire(6 * 60 * 60 * 1000L); } catch (Exception ignored) {}
            }
            Notification notif = buildNotification(title, artist, radio, true);
            try {
                if (Build.VERSION.SDK_INT >= 29) {
                    startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
                } else {
                    startForeground(NOTIF_ID, notif);
                }
            } catch (Exception ignored) {}
        } else {
            if (wakeLock != null && wakeLock.isHeld()) {
                try { wakeLock.release(); } catch (Exception ignored) {}
            }
            stopForeground(true);
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID,
                "Воспроизведение Mex Player",
                NotificationManager.IMPORTANCE_LOW
            );
            ch.setShowBadge(false);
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

    private Notification buildNotification(String title, String artist, boolean radio, boolean playing) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, openIntent, piFlags);

        Notification.Builder b = Build.VERSION.SDK_INT >= 26
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);
        b.setContentTitle(radio ? ("LIVE • " + title) : title)
            .setContentText(artist)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentIntent(pi)
            .setOngoing(playing)
            .addAction(android.R.drawable.ic_media_previous, "Назад", actionPendingIntent(ACTION_PREV, 1))
            .addAction(playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play, playing ? "Пауза" : "Играть", actionPendingIntent(ACTION_TOGGLE, 2))
            .addAction(android.R.drawable.ic_media_next, "Вперёд", actionPendingIntent(ACTION_NEXT, 3));
        return b.build();
    }

    @Override
    public void onDestroy() {
        if (wakeLock != null && wakeLock.isHeld()) {
            try { wakeLock.release(); } catch (Exception ignored) {}
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
