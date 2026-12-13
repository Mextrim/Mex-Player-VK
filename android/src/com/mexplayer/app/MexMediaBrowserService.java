package com.mexplayer.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.ContentUris;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.database.Cursor;
import android.graphics.BitmapFactory;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaDescription;
import android.media.MediaMetadata;
import android.media.MediaPlayer;
import android.media.browse.MediaBrowser;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.service.media.MediaBrowserService;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

public class MexMediaBrowserService extends MediaBrowserService {
    public static final String ACTION_SYNC_WEBVIEW = "com.mexplayer.app.ACTION_SYNC_WEBVIEW";
    public static final String ACTION_PAUSE_WEBVIEW = "com.mexplayer.app.ACTION_PAUSE_WEBVIEW";

    private static final String ROOT_ID = "root";
    private static final String CAT_RADIO = "cat_radio";
    private static final String CAT_VK = "cat_vk";
    private static final String CAT_LOCAL = "cat_local";

    private static final String CHANNEL_ID = "mexplayer_auto_playback";
    private static final int NOTIF_ID = 1002;

    private static final long SUPPORTED_ACTIONS =
        PlaybackState.ACTION_PLAY
        | PlaybackState.ACTION_PAUSE
        | PlaybackState.ACTION_PLAY_PAUSE
        | PlaybackState.ACTION_SKIP_TO_NEXT
        | PlaybackState.ACTION_SKIP_TO_PREVIOUS
        | PlaybackState.ACTION_STOP
        | PlaybackState.ACTION_PLAY_FROM_MEDIA_ID;

    private MediaSession mediaSession;
    private MediaPlayer mediaPlayer;
    private AudioManager audioManager;
    private Object focusRequest;
    private PowerManager.WakeLock wakeLock;
    private NoisyReceiver noisyReceiver;
    private boolean noisyRegistered = false;

    private final List<TrackItem> activeQueue = new ArrayList<>();
    private int activeIndex = -1;
    private boolean nativeActive = false;
    private boolean webviewPlaying = false;

    static class TrackItem {
        final String id;
        final String title;
        final String subtitle;
        final String uri;
        final boolean isRadio;
        final long durationMs;

        TrackItem(String id, String title, String subtitle, String uri, boolean isRadio, long durationMs) {
            this.id = id;
            this.title = title;
            this.subtitle = subtitle;
            this.uri = uri;
            this.isRadio = isRadio;
            this.durationMs = durationMs;
        }
    }

    private static final TrackItem[] CAR_RADIO_STATIONS = new TrackItem[] {
        new TrackItem("radio:ep", "Европа Плюс", "106.2 FM • Топ хиты планеты", "https://ep256.hostingradio.ru:8052/europaplus256.mp3", true, 0),
        new TrackItem("radio:record", "Радио Рекорд", "106.3 FM • Dance & EDM Россия", "https://radiorecord.hostingradio.ru/rr_main96.aacp", true, 0),
        new TrackItem("radio:dfm", "DFM", "107.4 FM • Клубный танцевальный вайб", "https://dfm.hostingradio.ru/dfm128.mp3", true, 0),
        new TrackItem("radio:newradio", "Новое Радио", "98.4 FM • Главные русские суперхиты", "https://stream.newradio.ru/novoe96.aacp", true, 0),
        new TrackItem("radio:rusradio", "Русское Радио", "105.7 FM • Всенародные хиты", "https://rusradio.hostingradio.ru/rusradio96.aacp", true, 0),
        new TrackItem("radio:hitfm", "Хит FM", "107.4 FM • Мировые хиты", "https://hitfm.hostingradio.ru/hitfm128.mp3", true, 0),
        new TrackItem("radio:dorognoe", "Дорожное Радио", "96.0 FM • Вместе в пути", "https://dorognoe.hostingradio.ru/dorognoe", true, 0),
        new TrackItem("radio:nashe", "Наше Радио", "101.7 FM • Легенды русского рока", "https://nashe1.hostingradio.ru/nashe-128.mp3", true, 0),
        new TrackItem("radio:maximum", "Радио MAXIMUM", "103.7 FM • Рок-хиты", "https://maximum.hostingradio.ru/maximum96.aacp", true, 0),
        new TrackItem("radio:ultra", "Радио ULTRA", "70.19 FM • Альтернативный рок", "https://nashe1.hostingradio.ru/ultra-128.mp3", true, 0),
        new TrackItem("radio:rec_deep", "Record Deep", "Атмосферный глубокий хаус", "https://radiorecord.hostingradio.ru/deep96.aacp", true, 0),
        new TrackItem("radio:rec_phonk", "Record Phonk", "Дрифт-фонк и 808 бас", "https://radiorecord.hostingradio.ru/phonk96.aacp", true, 0),
        new TrackItem("radio:rec_tm", "Record Trancemission", "Транс и прогрессив", "https://radiorecord.hostingradio.ru/tm96.aacp", true, 0),
        new TrackItem("radio:rec_rmx", "Record Remix", "Эксклюзивные DJ-ремиксы", "https://radiorecord.hostingradio.ru/rmx96.aacp", true, 0),
        new TrackItem("radio:rec_rus", "Record Russian Mix", "Русские танцевальные ремиксы", "https://radiorecord.hostingradio.ru/rus96.aacp", true, 0),
        new TrackItem("radio:rec_chill", "Record Chill-Out", "Эмбиент и чиллаут", "https://radiorecord.hostingradio.ru/chil96.aacp", true, 0),
        new TrackItem("radio:rec_lofi", "Record Lo-Fi", "Расслабляющие Lo-Fi биты", "https://radiorecord.hostingradio.ru/lofi96.aacp", true, 0),
        new TrackItem("radio:montecarlo", "Радио Monte Carlo", "102.1 FM • Лаунж", "https://montecarlo.hostingradio.ru/montecarlo96.aacp", true, 0),
        new TrackItem("radio:rec_sd90", "Супердискотека 90-х", "Хиты 90-х", "https://radiorecord.hostingradio.ru/sd9096.aacp", true, 0),
        new TrackItem("radio:retroclub", "Ретро FM Клуб", "Диско 70-80-90-х", "https://retroclub.hostingradio.ru/retroclub224.aacp", true, 0),
        new TrackItem("radio:chillhop", "Chillhop / Lo-Fi Beats", "Чиллаут и биты в дорогу", "https://streams.fluxfm.de/Chillhop/mp3-128/streams.fluxfm.de/", true, 0)
    };

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        audioManager = (AudioManager) getSystemService(AUDIO_SERVICE);
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "MexPlayer::AutoWakeLock");
            wakeLock.setReferenceCounted(false);
        }

        mediaSession = new MediaSession(this, "MexPlayerAutoSession");
        mediaSession.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        mediaSession.setCallback(new SessionCallback(this));
        setSessionToken(mediaSession.getSessionToken());
        updatePlaybackState(PlaybackState.STATE_PAUSED, 0);
        mediaSession.setActive(true);

        noisyReceiver = new NoisyReceiver(this);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_SYNC_WEBVIEW.equals(intent.getAction())) {
            String title = intent.getStringExtra(AudioService.EXTRA_TITLE);
            String artist = intent.getStringExtra(AudioService.EXTRA_ARTIST);
            String album = intent.getStringExtra(AudioService.EXTRA_ALBUM);
            boolean playing = intent.getBooleanExtra(AudioService.EXTRA_PLAYING, false);
            boolean radio = intent.getBooleanExtra(AudioService.EXTRA_RADIO, false);

            webviewPlaying = playing;
            if (playing && nativeActive) {
                stopNativePlayer(false);
            }
            updateMetadata(
                (title != null && !title.isEmpty()) ? title : "Mex Player",
                (artist != null && !artist.isEmpty()) ? artist : (radio ? "Прямой эфир" : ""),
                radio ? ((album != null && !album.trim().isEmpty()) ? album : "Радио") : "Mex Player",
                0
            );
            updatePlaybackState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED, 0);
        }
        return START_NOT_STICKY;
    }

    @Override
    public BrowserRoot onGetRoot(String clientPackageName, int clientUid, Bundle rootHints) {
        return new BrowserRoot(ROOT_ID, null);
    }

    @Override
    public void onLoadChildren(String parentId, Result<List<MediaBrowser.MediaItem>> result) {
        List<MediaBrowser.MediaItem> items = new ArrayList<>();
        if (ROOT_ID.equals(parentId)) {
            items.add(browsableItem(CAT_RADIO, "Радиостанции", "21 популярная станция LIVE"));
            items.add(browsableItem(CAT_VK, "Моя музыка VK", "Треки из вашего аккаунта VK"));
            items.add(browsableItem(CAT_LOCAL, "Локальные треки", "Музыка в памяти телефона"));
        } else if (CAT_RADIO.equals(parentId)) {
            for (TrackItem st : CAR_RADIO_STATIONS) {
                items.add(playableItem(st));
            }
        } else if (CAT_VK.equals(parentId)) {
            List<TrackItem> vk = loadVkTracks();
            for (TrackItem t : vk) {
                items.add(playableItem(t));
            }
        } else if (CAT_LOCAL.equals(parentId)) {
            List<TrackItem> local = loadLocalTracks();
            for (TrackItem t : local) {
                items.add(playableItem(t));
            }
        }
        result.sendResult(items);
    }

    private MediaBrowser.MediaItem browsableItem(String id, String title, String subtitle) {
        MediaDescription desc = new MediaDescription.Builder()
            .setMediaId(id)
            .setTitle(title)
            .setSubtitle(subtitle)
            .build();
        return new MediaBrowser.MediaItem(desc, MediaBrowser.MediaItem.FLAG_BROWSABLE);
    }

    private MediaBrowser.MediaItem playableItem(TrackItem item) {
        MediaDescription desc = new MediaDescription.Builder()
            .setMediaId(item.id)
            .setTitle(item.title)
            .setSubtitle(item.subtitle)
            .build();
        return new MediaBrowser.MediaItem(desc, MediaBrowser.MediaItem.FLAG_PLAYABLE);
    }

    private List<TrackItem> loadVkTracks() {
        List<TrackItem> list = new ArrayList<>();
        try {
            File f = new File(getFilesDir(), "vk_session.json");
            if (!f.exists()) return list;
            byte[] b = new byte[(int) f.length()];
            int read;
            try (FileInputStream fis = new FileInputStream(f)) {
                read = fis.read(b);
            }
            if (read <= 0) return list;
            JSONObject obj = new JSONObject(new String(b, 0, read, StandardCharsets.UTF_8));
            JSONArray tracks = obj.optJSONArray("tracks");
            if (tracks == null) return list;
            int max = Math.min(tracks.length(), 150);
            for (int i = 0; i < max; i++) {
                JSONObject t = tracks.optJSONObject(i);
                if (t == null) continue;
                String src = t.optString("src", "");
                if (src.isEmpty()) continue;
                String id = "vk:" + i;
                String title = t.optString("title", "Без названия");
                String artist = t.optString("artist", "VK Музыка");
                long dur = t.optLong("duration", 0) * 1000L;
                list.add(new TrackItem(id, title, artist, src, false, dur));
            }
        } catch (Exception ignored) {}
        return list;
    }

    private List<TrackItem> loadLocalTracks() {
        List<TrackItem> list = new ArrayList<>();
        try {
            String[] proj = {
                MediaStore.Audio.Media._ID,
                MediaStore.Audio.Media.TITLE,
                MediaStore.Audio.Media.ARTIST,
                MediaStore.Audio.Media.DURATION
            };
            try (Cursor c = getContentResolver().query(
                MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                proj,
                MediaStore.Audio.Media.IS_MUSIC + "!= 0",
                null,
                MediaStore.Audio.Media.DATE_ADDED + " DESC"
            )) {
                if (c != null) {
                    int idxId = c.getColumnIndex(MediaStore.Audio.Media._ID);
                    int idxTitle = c.getColumnIndex(MediaStore.Audio.Media.TITLE);
                    int idxArtist = c.getColumnIndex(MediaStore.Audio.Media.ARTIST);
                    int idxDur = c.getColumnIndex(MediaStore.Audio.Media.DURATION);
                    int count = 0;
                    while (c.moveToNext() && count < 150) {
                        long id = idxId >= 0 ? c.getLong(idxId) : 0;
                        long dur = idxDur >= 0 ? c.getLong(idxDur) : 0;
                        if (id == 0 || dur < 5000) continue;
                        String title = idxTitle >= 0 ? c.getString(idxTitle) : "Трек";
                        String artist = idxArtist >= 0 ? c.getString(idxArtist) : "Локальный файл";
                        if (artist == null || "<unknown>".equals(artist)) artist = "Локальный файл";
                        Uri contentUri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id);
                        list.add(new TrackItem("local:" + id, title != null ? title : "Трек", artist, contentUri.toString(), false, dur));
                        count++;
                    }
                }
            }
        } catch (Exception ignored) {}
        return list;
    }

    void playByMediaId(String mediaId) {
        if (mediaId == null || mediaId.isEmpty()) return;
        activeQueue.clear();
        activeIndex = -1;

        if (mediaId.startsWith("radio:")) {
            for (int i = 0; i < CAR_RADIO_STATIONS.length; i++) {
                activeQueue.add(CAR_RADIO_STATIONS[i]);
                if (CAR_RADIO_STATIONS[i].id.equals(mediaId)) activeIndex = i;
            }
        } else if (mediaId.startsWith("vk:")) {
            List<TrackItem> vk = loadVkTracks();
            activeQueue.addAll(vk);
            for (int i = 0; i < vk.size(); i++) {
                if (vk.get(i).id.equals(mediaId)) { activeIndex = i; break; }
            }
        } else if (mediaId.startsWith("local:")) {
            List<TrackItem> loc = loadLocalTracks();
            activeQueue.addAll(loc);
            for (int i = 0; i < loc.size(); i++) {
                if (loc.get(i).id.equals(mediaId)) { activeIndex = i; break; }
            }
        }

        if (activeIndex < 0 && !activeQueue.isEmpty()) activeIndex = 0;
        if (activeIndex >= 0) {
            playQueueIndex(activeIndex);
        }
    }

    void playQueueIndex(int idx) {
        if (activeQueue.isEmpty()) {
            for (TrackItem st : CAR_RADIO_STATIONS) activeQueue.add(st);
            idx = 0;
        }
        if (idx < 0) idx = activeQueue.size() - 1;
        if (idx >= activeQueue.size()) idx = 0;
        activeIndex = idx;
        TrackItem item = activeQueue.get(activeIndex);

        // Pause WebView playback if running so audio never overlaps
        Intent pauseWv = new Intent(ACTION_PAUSE_WEBVIEW);
        pauseWv.setPackage(getPackageName());
        sendBroadcast(pauseWv);
        webviewPlaying = false;

        requestAudioFocus();
        stopNativePlayer(false);
        nativeActive = true;

        updateMetadata(item.title, item.subtitle, item.isRadio ? "Прямой эфир" : "Mex Player", item.durationMs);
        updatePlaybackState(PlaybackState.STATE_BUFFERING, 0);
        startForegroundMedia(item.title, item.subtitle, item.isRadio);

        try {
            mediaPlayer = new MediaPlayer();
            mediaPlayer.setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                .build());
            if (item.uri.startsWith("content://")) {
                mediaPlayer.setDataSource(this, Uri.parse(item.uri));
            } else {
                mediaPlayer.setDataSource(item.uri);
            }
            mediaPlayer.setOnPreparedListener(new PlayerPreparedListener(this));
            mediaPlayer.setOnCompletionListener(new PlayerCompletionListener(this, item.isRadio));
            mediaPlayer.setOnErrorListener(new PlayerErrorListener(this));
            mediaPlayer.prepareAsync();
            registerNoisy();
            if (wakeLock != null && !wakeLock.isHeld()) {
                try { wakeLock.acquire(6 * 60 * 60 * 1000L); } catch (Exception ignored) {}
            }
        } catch (Exception e) {
            updatePlaybackState(PlaybackState.STATE_ERROR, 0);
        }
    }

    void onNativePrepared(MediaPlayer mp) {
        try {
            mp.start();
            updatePlaybackState(PlaybackState.STATE_PLAYING, mp.getCurrentPosition());
        } catch (Exception ignored) {}
    }

    void pauseOrResume(boolean wantPlay) {
        if (nativeActive && mediaPlayer != null) {
            try {
                if (wantPlay) {
                    requestAudioFocus();
                    mediaPlayer.start();
                    updatePlaybackState(PlaybackState.STATE_PLAYING, mediaPlayer.getCurrentPosition());
                    if (activeIndex >= 0 && activeIndex < activeQueue.size()) {
                        TrackItem it = activeQueue.get(activeIndex);
                        startForegroundMedia(it.title, it.subtitle, it.isRadio);
                    }
                } else {
                    if (mediaPlayer.isPlaying()) mediaPlayer.pause();
                    updatePlaybackState(PlaybackState.STATE_PAUSED, mediaPlayer.getCurrentPosition());
                }
            } catch (Exception ignored) {}
            return;
        }
        if (webviewPlaying || !wantPlay) {
            sendWebviewCmd(AudioService.ACTION_TOGGLE);
            return;
        }
        // Nothing playing yet -> start default radio station in car
        playQueueIndex(0);
    }

    void skipTrack(int delta) {
        if (nativeActive && !activeQueue.isEmpty()) {
            playQueueIndex(activeIndex + delta);
        } else {
            sendWebviewCmd(delta > 0 ? AudioService.ACTION_NEXT : AudioService.ACTION_PREV);
        }
    }

    void stopNativePlayer(boolean stopFg) {
        nativeActive = false;
        unregisterNoisy();
        if (mediaPlayer != null) {
            try { mediaPlayer.stop(); } catch (Exception ignored) {}
            try { mediaPlayer.release(); } catch (Exception ignored) {}
            mediaPlayer = null;
        }
        if (wakeLock != null && wakeLock.isHeld()) {
            try { wakeLock.release(); } catch (Exception ignored) {}
        }
        if (stopFg) {
            updatePlaybackState(PlaybackState.STATE_STOPPED, 0);
            try { stopForeground(true); } catch (Exception ignored) {}
        }
    }

    private void sendWebviewCmd(String cmd) {
        Intent br = new Intent(AudioService.ACTION_MEDIA_CMD);
        br.setPackage(getPackageName());
        br.putExtra("cmd", cmd);
        sendBroadcast(br);
    }

    private void requestAudioFocus() {
        if (audioManager == null) return;
        if (Build.VERSION.SDK_INT >= 26) {
            focusRequest = Api26AudioFocus.request(this, audioManager);
        } else {
            audioManager.requestAudioFocus(new FocusChangeListener(this), AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN);
        }
    }

    // Keep API 26 types in a lazily loaded class so Android 5/6 can load this service.
    private static final class Api26AudioFocus {
        static Object request(MexMediaBrowserService service, AudioManager manager) {
            AudioFocusRequest request = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build())
                .setOnAudioFocusChangeListener(new FocusChangeListener(service))
                .build();
            manager.requestAudioFocus(request);
            return request;
        }
    }

    private void registerNoisy() {
        if (!noisyRegistered) {
            try {
                registerReceiver(noisyReceiver, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
                noisyRegistered = true;
            } catch (Exception ignored) {}
        }
    }

    private void unregisterNoisy() {
        if (noisyRegistered) {
            try { unregisterReceiver(noisyReceiver); } catch (Exception ignored) {}
            noisyRegistered = false;
        }
    }

    private void updateMetadata(String title, String artist, String album, long durationMs) {
        if (mediaSession == null) return;
        MediaMetadata.Builder b = new MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
            .putString(MediaMetadata.METADATA_KEY_ALBUM, album)
            .putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, BitmapFactory.decodeResource(getResources(), R.mipmap.ic_launcher));
        if (durationMs > 0) {
            b.putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs);
        }
        mediaSession.setMetadata(b.build());
    }

    void updatePlaybackState(int state, long positionMs) {
        if (mediaSession == null) return;
        PlaybackState ps = new PlaybackState.Builder()
            .setActions(SUPPORTED_ACTIONS)
            .setState(state, positionMs, state == PlaybackState.STATE_PLAYING ? 1.0f : 0.0f)
            .build();
        mediaSession.setPlaybackState(ps);
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID,
                "Mex Player (Android Auto)",
                NotificationManager.IMPORTANCE_LOW
            );
            ch.setShowBadge(false);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private void startForegroundMedia(String title, String subtitle, boolean isRadio) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, openIntent, piFlags);

        Notification.Builder b = Build.VERSION.SDK_INT >= 26
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);
        b.setContentTitle(isRadio ? ("LIVE • " + title) : title)
            .setContentText(subtitle)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentIntent(pi)
            .setOngoing(true)
            .setStyle(new Notification.MediaStyle().setMediaSession(mediaSession.getSessionToken()));
        Notification notif = b.build();
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIF_ID, notif);
            }
        } catch (Exception ignored) {}
    }

    @Override
    public void onDestroy() {
        stopNativePlayer(true);
        if (mediaSession != null) {
            mediaSession.setActive(false);
            mediaSession.release();
            mediaSession = null;
        }
        super.onDestroy();
    }

    private static class SessionCallback extends MediaSession.Callback {
        private final MexMediaBrowserService svc;
        SessionCallback(MexMediaBrowserService svc) { this.svc = svc; }
        @Override public void onPlayFromMediaId(String mediaId, Bundle extras) { svc.playByMediaId(mediaId); }
        @Override public void onPlay() { svc.pauseOrResume(true); }
        @Override public void onPause() { svc.pauseOrResume(false); }
        @Override public void onSkipToNext() { svc.skipTrack(1); }
        @Override public void onSkipToPrevious() { svc.skipTrack(-1); }
        @Override public void onStop() { svc.stopNativePlayer(true); }
    }

    private static class PlayerPreparedListener implements MediaPlayer.OnPreparedListener {
        private final MexMediaBrowserService svc;
        PlayerPreparedListener(MexMediaBrowserService svc) { this.svc = svc; }
        @Override public void onPrepared(MediaPlayer mp) { svc.onNativePrepared(mp); }
    }

    private static class PlayerCompletionListener implements MediaPlayer.OnCompletionListener {
        private final MexMediaBrowserService svc;
        private final boolean isRadio;
        PlayerCompletionListener(MexMediaBrowserService svc, boolean isRadio) { this.svc = svc; this.isRadio = isRadio; }
        @Override public void onCompletion(MediaPlayer mp) {
            if (!isRadio) svc.skipTrack(1);
        }
    }

    private static class PlayerErrorListener implements MediaPlayer.OnErrorListener {
        private final MexMediaBrowserService svc;
        PlayerErrorListener(MexMediaBrowserService svc) { this.svc = svc; }
        @Override public boolean onError(MediaPlayer mp, int what, int extra) {
            svc.updatePlaybackState(PlaybackState.STATE_ERROR, 0);
            return true;
        }
    }

    private static class FocusChangeListener implements AudioManager.OnAudioFocusChangeListener {
        private final MexMediaBrowserService svc;
        FocusChangeListener(MexMediaBrowserService svc) { this.svc = svc; }
        @Override public void onAudioFocusChange(int focusChange) {
            if (focusChange == AudioManager.AUDIOFOCUS_LOSS || focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                svc.pauseOrResume(false);
            }
        }
    }

    private static class NoisyReceiver extends BroadcastReceiver {
        private final MexMediaBrowserService svc;
        NoisyReceiver(MexMediaBrowserService svc) { this.svc = svc; }
        @Override public void onReceive(Context context, Intent intent) {
            svc.pauseOrResume(false);
        }
    }
}
