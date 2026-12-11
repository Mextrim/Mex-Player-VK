package com.mexplayer.app;

import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.res.AssetManager;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.charset.Charset;
import java.nio.charset.CodingErrorAction;
import java.nio.ByteBuffer;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.zip.GZIPInputStream;

import javax.net.ssl.HttpsURLConnection;

public class LocalServer {
    public static final int PORT = 37457;
    private static final String WEB_PATH = "/mplayer";
    public static final String APP_VERSION = "1.9.17";
    private static final String GITHUB_LATEST_RELEASE_API = "https://api.github.com/repos/Mextrim/Mex-Player-VK/releases/latest";
    private static final String[] VK_UAS = new String[] {
        "Marusia/1.76.1 (Android 14; ru)",
        "KateMobileAndroid/108-542 (Android 13; SDK 33; arm64-v8a; ru)"
    };

    private final Context context;
    private final AssetManager assets;
    private final File sessionFile;
    private final File cacheDir;
    private final File cacheIndexFile;
    private final Object cacheLock = new Object();
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private volatile boolean running = false;
    private ServerSocket serverSocket;
    private volatile String currentTrackJson = "{\"title\":\"Mex Player\",\"artist\":\"Mex Player\",\"album\":\"\",\"cover\":\"\",\"duration\":0,\"current_time\":0,\"is_playing\":false}";

    public LocalServer(Context ctx) {
        this.context = ctx.getApplicationContext();
        this.assets = this.context.getAssets();
        File appDataDir = new File(this.context.getFilesDir(), "mplayer");
        if (!appDataDir.exists()) appDataDir.mkdirs();
        this.sessionFile = new File(appDataDir, "vk_session.json");
        this.cacheDir = new File(appDataDir, "audio_cache");
        if (!this.cacheDir.exists()) this.cacheDir.mkdirs();
        this.cacheIndexFile = new File(this.cacheDir, "index.json");
    }

    public synchronized void start() {
        if (running) return;
        CountDownLatch ready = new CountDownLatch(1);
        Thread acceptThread = new Thread(new AcceptRunnable(this, ready), "MexLocalServer");
        acceptThread.setDaemon(true);
        acceptThread.start();
        try {
            ready.await(2500, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {}
    }

    private static class AcceptRunnable implements Runnable {
        private final LocalServer srv;
        private final CountDownLatch ready;

        AcceptRunnable(LocalServer srv, CountDownLatch ready) {
            this.srv = srv;
            this.ready = ready;
        }

        @Override
        public void run() {
            try {
                InetAddress lo = InetAddress.getByAddress(new byte[]{127, 0, 0, 1});
                ServerSocket ss = null;
                for (int attempt = 0; attempt < 10; attempt++) {
                    try {
                        ss = new ServerSocket();
                        ss.setReuseAddress(true);
                        ss.bind(new InetSocketAddress(lo, PORT), 64);
                        break;
                    } catch (IOException e) {
                        if (ss != null) {
                            try { ss.close(); } catch (IOException ignored) {}
                            ss = null;
                        }
                        try { Thread.sleep(100); } catch (InterruptedException ignored) {}
                    }
                }
                if (ss == null) {
                    ready.countDown();
                    return;
                }
                srv.serverSocket = ss;
                srv.running = true;
                ready.countDown();
                while (srv.running) {
                    try {
                        Socket client = ss.accept();
                        srv.pool.execute(new ClientRunnable(srv, client));
                    } catch (IOException e) {
                        if (!srv.running) break;
                    }
                }
            } catch (Exception e) {
                ready.countDown();
            }
        }
    }

    private static class ClientRunnable implements Runnable {
        private final LocalServer srv;
        private final Socket client;

        ClientRunnable(LocalServer srv, Socket client) {
            this.srv = srv;
            this.client = client;
        }

        @Override
        public void run() {
            srv.handleClient(client);
        }
    }

    public synchronized void stop() {
        running = false;
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (IOException ignored) {}
            serverSocket = null;
        }
    }

    void handleClient(Socket socket) {
        try {
            socket.setSoTimeout(8000);
            InputStream in = new BufferedInputStream(socket.getInputStream());
            OutputStream out = socket.getOutputStream();

            String req = readHttpRequest(in);
            if (req == null || req.isEmpty()) return;

            int headerEnd = req.indexOf("\r\n\r\n");
            String headerPart = headerEnd >= 0 ? req.substring(0, headerEnd) : req;
            String body = headerEnd >= 0 ? req.substring(headerEnd + 4) : "";
            String[] headerLines = headerPart.split("\r\n");
            String firstLine = headerLines.length > 0 ? headerLines[0] : "";
            String rangeHeader = null;
            for (String h : headerLines) {
                if (h.toLowerCase().startsWith("range:")) {
                    rangeHeader = h.substring(6).trim();
                }
            }

            String[] parts = firstLine.split(" ");
            String method = parts.length > 0 ? parts[0] : "GET";
            String fullPath = parts.length > 1 ? parts[1] : "/";
            int qIdx = fullPath.indexOf('?');
            String path = qIdx >= 0 ? fullPath.substring(0, qIdx) : fullPath;
            String query = qIdx >= 0 ? fullPath.substring(qIdx + 1) : "";

            if (path.equals(WEB_PATH)) {
                path = "/";
            } else if (path.startsWith(WEB_PATH + "/")) {
                path = path.substring(WEB_PATH.length());
            }

            if ("OPTIONS".equalsIgnoreCase(method)) {
                String resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: *\r\nConnection: close\r\n\r\n";
                out.write(resp.getBytes(StandardCharsets.UTF_8));
                out.flush();
                return;
            }

            if (path.equals("/") || path.equals("/index.html")) {
                byte[] raw = readAsset("www/index.html");
                if (raw == null) {
                    sendResponse(out, 404, "text/plain; charset=utf-8", "Asset www/index.html not found".getBytes(StandardCharsets.UTF_8), false);
                    return;
                }
                String html = new String(raw, StandardCharsets.UTF_8);
                JSONObject sess = loadSession();
                JSONObject lite = new JSONObject(sess.toString());
                lite.put("tracks", new JSONArray());
                String inject = "<script>window.__SAVED_SESSION__ = " + lite.toString() + ";</script>\n</head>";
                html = html.replace("</head>", inject);
                sendResponse(out, 200, "text/html; charset=utf-8", html.getBytes(StandardCharsets.UTF_8), false);
                return;
            }

            if (path.equals("/api/health")) {
                sendJson(out, "{\"ok\":true,\"version\":3,\"features\":[\"vk_search\",\"vk_charts\",\"vk_add\",\"local_music\",\"audio_proxy\",\"mp3_download\"]}");
                return;
            }
            if (path.equals("/api/current")) {
                sendJson(out, currentTrackJson);
                return;
            }
            if (path.equals("/api/set_track")) {
                if (!body.trim().isEmpty()) currentTrackJson = body.trim();
                sendJson(out, "{\"status\":\"ok\"}");
                return;
            }
            if (path.equals("/api/session")) {
                sendJson(out, loadSession().toString());
                return;
            }
            if (path.equals("/api/save_token")) {
                handleSaveToken(body);
                sendJson(out, "{\"status\":\"ok\"}");
                return;
            }
            if (path.equals("/api/disconnect_vk")) {
                if (sessionFile.exists()) sessionFile.delete();
                sendJson(out, "{\"status\":\"ok\"}");
                return;
            }
            if (path.equals("/api/fetch_vk_tracks")) {
                pool.execute(new RefreshRunnable(this, loadSession()));
                sendJson(out, "{\"status\":\"ok\"}");
                return;
            }
            if (path.equals("/api/vk_playlists")) {
                sendJson(out, fetchVkPlaylists());
                return;
            }
            if (path.equals("/api/vk_playlist_tracks")) {
                Map<String, String> q = parseQuery(query);
                String oid = q.containsKey("owner_id") ? q.get("owner_id") : "";
                String aid = q.containsKey("album_id") ? q.get("album_id") : "";
                String akey = q.containsKey("access_key") ? q.get("access_key") : "";
                sendJson(out, fetchVkPlaylistTracks(oid, aid, akey));
                return;
            }
            if (path.equals("/api/vk_charts")) {
                Map<String, String> q = parseQuery(query);
                String kind = q.containsKey("kind") ? q.get("kind") : "top100";
                sendJson(out, fetchVkCharts(kind));
                return;
            }
            if (path.equals("/api/vk_search")) {
                Map<String, String> q = parseQuery(query);
                String term = q.containsKey("q") ? q.get("q") : "";
                sendJson(out, fetchVkSearch(term));
                return;
            }
            if (path.equals("/api/vk_add")) {
                sendJson(out, handleVkAdd(body));
                return;
            }
            if (path.equals("/api/check_update")) {
                sendJson(out, checkGithubUpdate());
                return;
            }
            if (path.equals("/api/radio_metadata")) {
                sendJson(out, fetchTvoeFmMetadata());
                return;
            }
            if (path.equals("/api/local_music")) {
                sendJson(out, scanLocalMusic());
                return;
            }
            if (path.equals("/api/local_file")) {
                Map<String, String> q = parseQuery(query);
                String idStr = q.containsKey("id") ? q.get("id") : "";
                streamLocalAudio(out, idStr, rangeHeader);
                return;
            }
            if (path.equals("/api/cache/list")) {
                sendJson(out, handleCacheList());
                return;
            }
            if (path.equals("/api/cache/save")) {
                sendJson(out, handleCacheSave(body));
                return;
            }
            if (path.equals("/api/cache/delete")) {
                sendJson(out, handleCacheDelete(body));
                return;
            }
            if (path.equals("/api/cache/clear")) {
                sendJson(out, handleCacheClear());
                return;
            }
            if (path.equals("/api/cache_file")) {
                Map<String, String> q = parseQuery(query);
                String key = q.containsKey("key") ? q.get("key") : "";
                streamCachedAudio(out, key, rangeHeader);
                return;
            }
            if (path.equals("/api/audio_proxy")) {
                Map<String, String> q = parseQuery(query);
                String targetUrl = q.containsKey("url") ? q.get("url") : "";
                proxyAudioStream(out, targetUrl, rangeHeader);
                return;
            }
            if (path.equals("/api/download_mp3")) {
                sendJson(out, handleDownloadMp3(body));
                return;
            }
            if (path.startsWith("/api/")) {
                sendJson(out, "{\"status\":\"ok\"}");
                return;
            }

            String assetRel = "www" + path;
            byte[] data = readAsset(assetRel);
            if (data != null) {
                boolean cacheable = !(path.endsWith(".js") || path.endsWith(".css") || path.endsWith(".html"));
                sendResponse(out, 200, mimeForPath(path), data, cacheable);
            } else {
                sendResponse(out, 404, "text/plain; charset=utf-8", "Not found".getBytes(StandardCharsets.UTF_8), false);
            }
        } catch (Exception ignored) {
        } finally {
            try { socket.close(); } catch (IOException ignored) {}
        }
    }

    private static class RefreshRunnable implements Runnable {
        private final LocalServer srv;
        private final JSONObject sess;

        RefreshRunnable(LocalServer srv, JSONObject sess) {
            this.srv = srv;
            this.sess = sess;
        }

        @Override
        public void run() {
            srv.refreshVkData(sess);
        }
    }

    private String scanLocalMusic() {
        JSONArray tracks = new JSONArray();
        try {
            String[] proj = {
                MediaStore.Audio.Media._ID,
                MediaStore.Audio.Media.TITLE,
                MediaStore.Audio.Media.ARTIST,
                MediaStore.Audio.Media.ALBUM,
                MediaStore.Audio.Media.DURATION
            };
            String sel = MediaStore.Audio.Media.IS_MUSIC + "!= 0";
            try (Cursor c = context.getContentResolver().query(
                MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                proj,
                sel,
                null,
                MediaStore.Audio.Media.DATE_ADDED + " DESC"
            )) {
                if (c != null) {
                    int idxId = c.getColumnIndex(MediaStore.Audio.Media._ID);
                    int idxTitle = c.getColumnIndex(MediaStore.Audio.Media.TITLE);
                    int idxArtist = c.getColumnIndex(MediaStore.Audio.Media.ARTIST);
                    int idxAlbum = c.getColumnIndex(MediaStore.Audio.Media.ALBUM);
                    int idxDur = c.getColumnIndex(MediaStore.Audio.Media.DURATION);
                    int count = 0;
                    while (c.moveToNext() && count < 500) {
                        long id = idxId >= 0 ? c.getLong(idxId) : 0;
                        String title = idxTitle >= 0 ? c.getString(idxTitle) : "Без названия";
                        String artist = idxArtist >= 0 ? c.getString(idxArtist) : "Неизвестный";
                        String album = idxAlbum >= 0 ? c.getString(idxAlbum) : "Локальные треки";
                        long durMs = idxDur >= 0 ? c.getLong(idxDur) : 0;
                        if (id == 0 || durMs < 5000) continue;
                        if (artist == null || "<unknown>".equals(artist)) artist = "Неизвестный";
                        JSONObject t = new JSONObject();
                        t.put("id", "local-" + id);
                        t.put("title", title != null ? title : "Трек " + id);
                        t.put("artist", artist);
                        t.put("album", album != null ? album : "Локальные треки");
                        t.put("duration", (int) (durMs / 1000));
                        t.put("src", "http://127.0.0.1:" + PORT + WEB_PATH + "/api/local_file?id=" + id);
                        t.put("cover", "");
                        tracks.put(t);
                        count++;
                    }
                }
            }
        } catch (Exception ignored) {}
        JSONObject res = new JSONObject();
        try {
            res.put("type", "local_music_result");
            res.put("tracks", tracks);
        } catch (Exception ignored) {}
        return res.toString();
    }

    private void streamLocalAudio(OutputStream out, String idStr, String rangeHeader) throws IOException {
        long id;
        try { id = Long.parseLong(idStr); } catch (Exception e) {
            sendResponse(out, 404, "text/plain", "Bad id".getBytes(StandardCharsets.UTF_8), false);
            return;
        }
        Uri uri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id);
        String mime = context.getContentResolver().getType(uri);
        if (mime == null || mime.isEmpty()) mime = "audio/mpeg";
        try (InputStream is = context.getContentResolver().openInputStream(uri)) {
            if (is == null) {
                sendResponse(out, 404, "text/plain", "Not found".getBytes(StandardCharsets.UTF_8), false);
                return;
            }
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = is.read(buf)) > 0) baos.write(buf, 0, n);
            byte[] all = baos.toByteArray();
            int total = all.length;

            if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
                String spec = rangeHeader.substring(6).trim();
                String[] rp = spec.split("-");
                int start = 0;
                int end = total - 1;
                try { if (rp.length > 0 && !rp[0].isEmpty()) start = Integer.parseInt(rp[0]); } catch (Exception ignored) {}
                try { if (rp.length > 1 && !rp[1].isEmpty()) end = Integer.parseInt(rp[1]); } catch (Exception ignored) {}
                if (start < 0) start = 0;
                if (end >= total) end = total - 1;
                if (start > end) start = 0;
                int len = end - start + 1;
                String header = "HTTP/1.1 206 Partial Content\r\n"
                    + "Content-Type: " + mime + "\r\n"
                    + "Accept-Ranges: bytes\r\n"
                    + "Content-Range: bytes " + start + "-" + end + "/" + total + "\r\n"
                    + "Content-Length: " + len + "\r\n"
                    + "Access-Control-Allow-Origin: *\r\n"
                    + "Connection: close\r\n\r\n";
                out.write(header.getBytes(StandardCharsets.UTF_8));
                out.write(all, start, len);
                out.flush();
                return;
            }

            String header = "HTTP/1.1 200 OK\r\n"
                + "Content-Type: " + mime + "\r\n"
                + "Accept-Ranges: bytes\r\n"
                + "Content-Length: " + total + "\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Connection: close\r\n\r\n";
            out.write(header.getBytes(StandardCharsets.UTF_8));
            out.write(all);
            out.flush();
        } catch (Exception e) {
            sendResponse(out, 500, "text/plain", "Read error".getBytes(StandardCharsets.UTF_8), false);
        }
    }

    private String sanitizeCacheKey(String raw) {
        if (raw == null) return "";
        String s = raw.replaceAll("[^a-zA-Z0-9_-]", "_");
        if (s.length() > 80) s = s.substring(0, 80);
        return s;
    }

    private String sanitizeMp3Name(String artist, String title) {
        String a = artist != null ? artist.trim() : "";
        String t = title != null ? title.trim() : "";
        String base;
        if (!a.isEmpty() && !t.isEmpty()) base = a + " - " + t;
        else if (!t.isEmpty()) base = t;
        else if (!a.isEmpty()) base = a;
        else base = "MexPlayer_track";
        base = base.replaceAll("[\\\\/:*?\"<>|\\r\\n\\t]", "_").trim();
        while (base.startsWith(".")) base = base.substring(1).trim();
        if (base.length() > 120) base = base.substring(0, 120).trim();
        if (base.isEmpty()) base = "MexPlayer_track";
        if (!base.toLowerCase().endsWith(".mp3")) base = base + ".mp3";
        return base;
    }

    private String sanitizeMp3FolderName(String raw) {
        if (raw == null) return "";
        String folder = raw.trim().replaceAll("[\\\\/:*?\"<>|\\r\\n\\t]", "_");
        StringBuilder safe = new StringBuilder();
        for (int i = 0; i < folder.length();) {
            int cp = folder.codePointAt(i);
            safe.appendCodePoint(Character.isISOControl(cp) ? '_' : cp);
            i += Character.charCount(cp);
        }
        folder = safe.toString().trim();
        while (folder.endsWith(".") || folder.endsWith(" ")) folder = folder.substring(0, folder.length() - 1).trim();
        int count = folder.codePointCount(0, folder.length());
        if (count > 80) folder = folder.substring(0, folder.offsetByCodePoints(0, 80)).trim();
        if (folder.isEmpty()) return "";
        String deviceName = folder.split("\\.", 2)[0].toUpperCase(java.util.Locale.ROOT);
        if (deviceName.equals("CON") || deviceName.equals("PRN") || deviceName.equals("AUX") || deviceName.equals("NUL")
                || deviceName.matches("(?:COM|LPT)[1-9]")) {
            folder = "_" + folder;
        }
        return folder;
    }

    private JSONArray loadCacheIndexLocked() {
        if (!cacheIndexFile.exists()) return new JSONArray();
        try (FileInputStream fis = new FileInputStream(cacheIndexFile)) {
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = fis.read(buf)) > 0) baos.write(buf, 0, n);
            return new JSONArray(new String(baos.toByteArray(), StandardCharsets.UTF_8));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    private void saveCacheIndexLocked(JSONArray arr) {
        try {
            if (!cacheDir.exists()) cacheDir.mkdirs();
            File tmp = new File(cacheDir, "index.json.tmp");
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                fos.write(arr.toString().getBytes(StandardCharsets.UTF_8));
            }
            if (cacheIndexFile.exists()) cacheIndexFile.delete();
            tmp.renameTo(cacheIndexFile);
        } catch (Exception ignored) {}
    }

    private long downloadUrlToFile(String urlStr, File destFile) throws IOException {
        String current = urlStr;
        for (int hops = 0; hops < 6; hops++) {
            URL u = new URL(current);
            HttpURLConnection conn = (HttpURLConnection) u.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(45000);
            conn.setRequestProperty("User-Agent", VK_UAS[0]);
            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) throw new IOException("Empty redirect");
                current = new URL(u, loc).toString();
                continue;
            }
            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new IOException("HTTP " + code);
            }
            long total = 0;
            try (InputStream is = conn.getInputStream(); FileOutputStream fos = new FileOutputStream(destFile)) {
                byte[] buf = new byte[16384];
                int n;
                while ((n = is.read(buf)) > 0) {
                    fos.write(buf, 0, n);
                    total += n;
                }
            } finally {
                conn.disconnect();
            }
            return total;
        }
        throw new IOException("Too many redirects");
    }

    private String handleCacheList() {
        JSONObject res = new JSONObject();
        JSONArray outTracks = new JSONArray();
        long totalBytes = 0;
        synchronized (cacheLock) {
            JSONArray arr = loadCacheIndexLocked();
            JSONArray cleaned = new JSONArray();
            boolean changed = false;
            for (int i = 0; i < arr.length(); i++) {
                JSONObject item = arr.optJSONObject(i);
                if (item == null) continue;
                String key = sanitizeCacheKey(item.optString("cache_key", ""));
                if (key.isEmpty()) continue;
                File f = new File(cacheDir, key + ".mp3");
                if (!f.exists() || f.length() < 1024) {
                    changed = true;
                    continue;
                }
                long sz = f.length();
                totalBytes += sz;
                try {
                    item.put("size", sz);
                    cleaned.put(item);
                    JSONObject view = new JSONObject(item.toString());
                    view.put("src", "http://127.0.0.1:" + PORT + WEB_PATH + "/api/cache_file?key=" + URLEncoder.encode(key, "UTF-8"));
                    view.put("cached", true);
                    outTracks.put(view);
                } catch (Exception ignored) {}
            }
            if (changed) saveCacheIndexLocked(cleaned);
        }
        try {
            res.put("ok", true);
            res.put("tracks", outTracks);
            res.put("count", outTracks.length());
            res.put("total_bytes", totalBytes);
        } catch (Exception ignored) {}
        return res.toString();
    }

    private String handleCacheSave(String body) {
        JSONObject res = new JSONObject();
        try {
            JSONObject req = new JSONObject(body);
            String key = sanitizeCacheKey(req.optString("key", ""));
            String url = req.optString("url", "").trim();
            if (key.isEmpty() || (!url.startsWith("https://") && !url.startsWith("http://"))) {
                res.put("ok", false);
                res.put("error", "Неверная ссылка или ключ трека");
                return res.toString();
            }
            if (!cacheDir.exists()) cacheDir.mkdirs();
            File target = new File(cacheDir, key + ".mp3");
            long size;
            if (target.exists() && target.length() > 1024) {
                size = target.length();
            } else {
                File tmp = new File(cacheDir, key + ".mp3.part");
                size = downloadUrlToFile(url, tmp);
                if (size < 1024) {
                    tmp.delete();
                    res.put("ok", false);
                    res.put("error", "Пустой аудиофайл");
                    return res.toString();
                }
                if (target.exists()) target.delete();
                if (!tmp.renameTo(target)) {
                    try (FileInputStream fis = new FileInputStream(tmp); FileOutputStream fos = new FileOutputStream(target)) {
                        byte[] buf = new byte[16384];
                        int n;
                        while ((n = fis.read(buf)) > 0) fos.write(buf, 0, n);
                    }
                    tmp.delete();
                }
            }
            synchronized (cacheLock) {
                JSONArray arr = loadCacheIndexLocked();
                JSONArray updated = new JSONArray();
                JSONObject entry = new JSONObject();
                entry.put("cache_key", key);
                entry.put("id", req.opt("id") != null ? req.opt("id") : key);
                entry.put("owner_id", req.opt("owner_id") != null ? req.opt("owner_id") : 0);
                entry.put("title", req.optString("title", "Без названия"));
                entry.put("artist", req.optString("artist", "Неизвестный"));
                entry.put("album", req.optString("album", "VK Музыка (Кэш)"));
                entry.put("duration", req.optInt("duration", 0));
                entry.put("cover", req.optString("cover", ""));
                entry.put("size", size);
                entry.put("cached_at", System.currentTimeMillis());
                updated.put(entry);
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject existing = arr.optJSONObject(i);
                    if (existing != null && !key.equals(existing.optString("cache_key", ""))) {
                        updated.put(existing);
                    }
                }
                saveCacheIndexLocked(updated);
            }
            res.put("ok", true);
            res.put("key", key);
            res.put("size", size);
            res.put("src", "http://127.0.0.1:" + PORT + WEB_PATH + "/api/cache_file?key=" + URLEncoder.encode(key, "UTF-8"));
        } catch (Exception e) {
            try {
                res.put("ok", false);
                res.put("error", e.getMessage() != null ? e.getMessage() : "Ошибка кэширования");
            } catch (Exception ignored) {}
        }
        return res.toString();
    }

    private String handleCacheDelete(String body) {
        JSONObject res = new JSONObject();
        try {
            JSONObject req = new JSONObject(body);
            String key = sanitizeCacheKey(req.optString("key", ""));
            synchronized (cacheLock) {
                File f = new File(cacheDir, key + ".mp3");
                if (f.exists()) f.delete();
                JSONArray arr = loadCacheIndexLocked();
                JSONArray updated = new JSONArray();
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject item = arr.optJSONObject(i);
                    if (item != null && !key.equals(item.optString("cache_key", ""))) {
                        updated.put(item);
                    }
                }
                saveCacheIndexLocked(updated);
            }
            res.put("ok", true);
        } catch (Exception e) {
            try { res.put("ok", false); } catch (Exception ignored) {}
        }
        return res.toString();
    }

    private String handleCacheClear() {
        JSONObject res = new JSONObject();
        synchronized (cacheLock) {
            File[] files = cacheDir.listFiles();
            if (files != null) {
                for (File f : files) {
                    if (f.isFile()) f.delete();
                }
            }
            saveCacheIndexLocked(new JSONArray());
        }
        try { res.put("ok", true); } catch (Exception ignored) {}
        return res.toString();
    }

    private void streamCachedAudio(OutputStream out, String rawKey, String rangeHeader) throws IOException {
        String key = sanitizeCacheKey(rawKey);
        if (key.isEmpty()) {
            sendResponse(out, 404, "text/plain", "Bad key".getBytes(StandardCharsets.UTF_8), false);
            return;
        }
        File f = new File(cacheDir, key + ".mp3");
        if (!f.exists() || !f.isFile()) {
            sendResponse(out, 404, "text/plain", "Not cached".getBytes(StandardCharsets.UTF_8), false);
            return;
        }
        long total = f.length();
        long start = 0;
        long end = total - 1;
        boolean partial = false;
        if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
            partial = true;
            String spec = rangeHeader.substring(6).trim();
            String[] rp = spec.split("-");
            try { if (rp.length > 0 && !rp[0].isEmpty()) start = Long.parseLong(rp[0]); } catch (Exception ignored) {}
            try { if (rp.length > 1 && !rp[1].isEmpty()) end = Long.parseLong(rp[1]); } catch (Exception ignored) {}
            if (start < 0) start = 0;
            if (end >= total) end = total - 1;
            if (start > end) start = 0;
        }
        long len = end - start + 1;
        String header;
        if (partial) {
            header = "HTTP/1.1 206 Partial Content\r\n"
                + "Content-Type: audio/mpeg\r\n"
                + "Accept-Ranges: bytes\r\n"
                + "Content-Range: bytes " + start + "-" + end + "/" + total + "\r\n"
                + "Content-Length: " + len + "\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Connection: close\r\n\r\n";
        } else {
            header = "HTTP/1.1 200 OK\r\n"
                + "Content-Type: audio/mpeg\r\n"
                + "Accept-Ranges: bytes\r\n"
                + "Content-Length: " + len + "\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Connection: close\r\n\r\n";
        }
        out.write(header.getBytes(StandardCharsets.UTF_8));
        try (RandomAccessFile raf = new RandomAccessFile(f, "r")) {
            raf.seek(start);
            byte[] buf = new byte[16384];
            long remaining = len;
            while (remaining > 0) {
                int toRead = (int) Math.min(buf.length, remaining);
                int n = raf.read(buf, 0, toRead);
                if (n <= 0) break;
                out.write(buf, 0, n);
                remaining -= n;
            }
        }
        out.flush();
    }

    private void proxyAudioStream(OutputStream out, String targetUrl, String rangeHeader) {
        if (targetUrl == null || (!targetUrl.startsWith("https://") && !targetUrl.startsWith("http://"))) {
            try { sendResponse(out, 400, "text/plain", "Bad URL".getBytes(StandardCharsets.UTF_8), false); } catch (IOException ignored) {}
            return;
        }
        HttpURLConnection conn = null;
        try {
            String current = targetUrl;
            int code = 200;
            for (int hops = 0; hops < 6; hops++) {
                URL u = new URL(current);
                conn = (HttpURLConnection) u.openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(12000);
                conn.setReadTimeout(30000);
                conn.setRequestProperty("User-Agent", VK_UAS[0]);
                if (rangeHeader != null && !rangeHeader.trim().isEmpty()) {
                    conn.setRequestProperty("Range", rangeHeader.trim());
                }
                code = conn.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String loc = conn.getHeaderField("Location");
                    conn.disconnect();
                    conn = null;
                    if (loc == null || loc.isEmpty()) return;
                    current = new URL(u, loc).toString();
                    continue;
                }
                break;
            }
            if (conn == null) return;
            String mime = conn.getContentType();
            if (mime == null || mime.trim().isEmpty()) mime = "audio/mpeg";
            String cl = conn.getHeaderField("Content-Length");
            String cr = conn.getHeaderField("Content-Range");
            String statusText = (code == 206) ? "Partial Content" : ((code >= 400) ? "Error" : "OK");
            StringBuilder hdr = new StringBuilder();
            hdr.append("HTTP/1.1 ").append(code).append(" ").append(statusText).append("\r\n");
            hdr.append("Content-Type: ").append(mime).append("\r\n");
            hdr.append("Accept-Ranges: bytes\r\n");
            hdr.append("Access-Control-Allow-Origin: *\r\n");
            hdr.append("Cache-Control: no-store\r\n");
            if (cl != null && !cl.isEmpty()) hdr.append("Content-Length: ").append(cl).append("\r\n");
            if (cr != null && !cr.isEmpty()) hdr.append("Content-Range: ").append(cr).append("\r\n");
            hdr.append("Connection: close\r\n\r\n");
            out.write(hdr.toString().getBytes(StandardCharsets.UTF_8));
            out.flush();

            try (InputStream is = (code >= 400) ? conn.getErrorStream() : conn.getInputStream()) {
                if (is != null) {
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = is.read(buf)) > 0) {
                        out.write(buf, 0, n);
                    }
                    out.flush();
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String refreshAudioUrl(String ownerId, String audioId) {
        try {
            String token = loadSession().optString("token", "").trim();
            if (token.isEmpty() || ownerId == null || ownerId.trim().isEmpty()
                    || audioId == null || audioId.trim().isEmpty()) {
                return "";
            }
            String raw = vkApiCall(
                "audio.getById",
                "audios=" + enc(ownerId.trim() + "_" + audioId.trim())
                    + "&access_token=" + enc(token) + "&v=5.131"
            );
            if (raw == null) return "";
            JSONObject obj = new JSONObject(raw);
            JSONArray arr = obj.optJSONArray("response");
            if (arr != null && arr.length() > 0) {
                JSONObject item = arr.optJSONObject(0);
                String fresh = item != null ? item.optString("url", "").trim() : "";
                if (!fresh.isEmpty()) return fresh;
            }
        } catch (Exception ignored) {}
        return "";
    }

    private synchronized String handleDownloadMp3(String body) {
        JSONObject res = new JSONObject();
        File tmp = null;
        try {
            JSONObject req = new JSONObject(body);
            String url = req.optString("url", "").trim();
            String artist = req.optString("artist", "");
            String title = req.optString("title", "");
            String key = sanitizeCacheKey(req.optString("key", ""));
            String filename = sanitizeMp3Name(artist, title);
            String collectionFolder = sanitizeMp3FolderName(req.optString("collection_folder", ""));
            String ownerId = req.optString("owner_id", "").trim();
            String audioId = req.optString("id", "").trim();
            if (audioId.isEmpty()) audioId = req.optString("audio_id", "").trim();

            File sourceFile = null;
            if (!key.isEmpty()) {
                File cached = new File(cacheDir, key + ".mp3");
                if (cached.exists() && cached.length() > 1024) {
                    sourceFile = cached;
                }
            }
            if (sourceFile == null) {
                if (!url.startsWith("https://") && !url.startsWith("http://") && !ownerId.isEmpty() && !audioId.isEmpty()) {
                    url = refreshAudioUrl(ownerId, audioId);
                }
                if (!url.startsWith("https://") && !url.startsWith("http://")) {
                    res.put("ok", false);
                    res.put("error", (!ownerId.isEmpty() && !audioId.isEmpty())
                        ? "Трек недоступен в VK. Возможно, он удалён или ограничен правообладателем."
                        : "Нет прямой ссылки для скачивания MP3");
                    return res.toString();
                }
                if (url.toLowerCase().contains(".m3u8")) {
                    res.put("ok", false);
                    res.put("error", "Трек доступен только в HLS-потоке (.m3u8)");
                    return res.toString();
                }

                tmp = new File(context.getCacheDir(), "dl_" + System.currentTimeMillis() + "_" + System.nanoTime() + ".mp3");
                long sz = 0;
                IOException lastError = null;
                for (int attempt = 0; attempt < 2; attempt++) {
                    try {
                        sz = downloadUrlToFile(url, tmp);
                        lastError = null;
                    } catch (IOException e) {
                        sz = 0;
                        lastError = e;
                    }

                    boolean looksEmpty = sz < 4096;
                    boolean looksNotMp3 = false;
                    if (!looksEmpty) {
                        byte[] head = new byte[64];
                        int hLen = 0;
                        try (FileInputStream hfis = new FileInputStream(tmp)) {
                            hLen = hfis.read(head);
                        }
                        if (hLen > 0) {
                            String headStr = new String(head, 0, hLen, StandardCharsets.ISO_8859_1).toLowerCase();
                            looksNotMp3 = headStr.contains("#extm3u") || headStr.contains("<html") || headStr.contains("<!doctype");
                        }
                    }

                    if (!looksEmpty && !looksNotMp3) break;
                    if (tmp.exists()) tmp.delete();

                    if (attempt == 0) {
                        String fresh = refreshAudioUrl(ownerId, audioId);
                        if (!fresh.isEmpty() && !fresh.equals(url)) {
                            url = fresh;
                            continue;
                        }
                    }
                    if (lastError != null) throw lastError;
                    res.put("ok", false);
                    res.put("error", looksNotMp3
                        ? "Сервер вернул не MP3 (обновите аудиозаписи VK)"
                        : "Не удалось скачать MP3 (файл пуст)");
                    return res.toString();
                }
                if (sz < 4096) {
                    res.put("ok", false);
                    res.put("error", "Не удалось скачать MP3 (файл пуст)");
                    return res.toString();
                }
                sourceFile = tmp;
            }

            long savedBytes = sourceFile.length();
            String savedPath;
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues cv = new ContentValues();
                cv.put(MediaStore.MediaColumns.DISPLAY_NAME, filename);
                cv.put(MediaStore.MediaColumns.MIME_TYPE, "audio/mpeg");
                String relativePath = Environment.DIRECTORY_DOWNLOADS + "/Mex Player";
                if (!collectionFolder.isEmpty()) relativePath += "/" + collectionFolder;
                cv.put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath);
                Uri uri = null;
                try {
                    uri = context.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                } catch (Exception ignored) {}
                if (uri == null) {
                    ContentValues cvRoot = new ContentValues();
                    cvRoot.put(MediaStore.MediaColumns.DISPLAY_NAME, filename);
                    cvRoot.put(MediaStore.MediaColumns.MIME_TYPE, "audio/mpeg");
                    String rootRelativePath = Environment.DIRECTORY_DOWNLOADS;
                    if (!collectionFolder.isEmpty()) rootRelativePath += "/" + collectionFolder;
                    cvRoot.put(MediaStore.MediaColumns.RELATIVE_PATH, rootRelativePath);
                    uri = context.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cvRoot);
                    savedPath = rootRelativePath + "/" + filename;
                } else {
                    savedPath = relativePath + "/" + filename;
                }
                if (uri == null) throw new IOException("MediaStore insert failed");
                try (InputStream is = new FileInputStream(sourceFile);
                     OutputStream os = context.getContentResolver().openOutputStream(uri)) {
                    if (os == null) throw new IOException("Cannot open output stream");
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = is.read(buf)) > 0) os.write(buf, 0, n);
                }
            } else {
                File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "Mex Player");
                if (!collectionFolder.isEmpty()) dir = new File(dir, collectionFolder);
                if (!dir.exists() && !dir.mkdirs()) {
                    dir = context.getExternalFilesDir(Environment.DIRECTORY_MUSIC);
                    if (dir != null && !collectionFolder.isEmpty()) dir = new File(dir, collectionFolder);
                    if (dir != null && !dir.exists()) dir.mkdirs();
                }
                if (dir == null) throw new IOException("No writable storage directory");
                File outFile = new File(dir, filename);
                try (InputStream is = new FileInputStream(sourceFile);
                     FileOutputStream fos = new FileOutputStream(outFile)) {
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = is.read(buf)) > 0) fos.write(buf, 0, n);
                }
                try {
                    MediaScannerConnection.scanFile(context, new String[]{ outFile.getAbsolutePath() }, new String[]{ "audio/mpeg" }, null);
                } catch (Exception ignored) {}
                savedPath = outFile.getAbsolutePath();
            }

            res.put("ok", true);
            res.put("filename", filename);
            res.put("path", savedPath);
            res.put("dir", new File(savedPath).getParent());
            res.put("size", savedBytes);
        } catch (Exception e) {
            try {
                res.put("ok", false);
                res.put("error", e.getMessage() != null ? e.getMessage() : "Ошибка сохранения MP3");
            } catch (Exception ignored) {}
        } finally {
            if (tmp != null && tmp.exists()) tmp.delete();
        }
        return res.toString();
    }

    private String readHttpRequest(InputStream in) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int headerEnd = -1;
        int contentLength = 0;
        while (true) {
            int n = in.read(buf);
            if (n <= 0) break;
            baos.write(buf, 0, n);
            byte[] cur = baos.toByteArray();
            if (headerEnd < 0) {
                String s = new String(cur, StandardCharsets.ISO_8859_1);
                int idx = s.indexOf("\r\n\r\n");
                if (idx >= 0) {
                    headerEnd = idx + 4;
                    for (String line : s.substring(0, idx).split("\r\n")) {
                        if (line.toLowerCase().startsWith("content-length:")) {
                            try { contentLength = Integer.parseInt(line.substring(15).trim()); } catch (Exception ignored) {}
                        }
                    }
                }
            }
            if (headerEnd >= 0 && cur.length >= headerEnd + contentLength) break;
            if (cur.length > 512 * 1024) break;
        }
        return baos.size() == 0 ? null : new String(baos.toByteArray(), StandardCharsets.UTF_8);
    }

    private byte[] readAsset(String name) {
        try (InputStream is = assets.open(name)) {
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) > 0) baos.write(buf, 0, n);
            return baos.toByteArray();
        } catch (IOException e) {
            return null;
        }
    }

    private void sendJson(OutputStream out, String json) throws IOException {
        sendResponse(out, 200, "application/json; charset=utf-8", json.getBytes(StandardCharsets.UTF_8), false);
    }

    private void sendResponse(OutputStream out, int code, String contentType, byte[] body, boolean cached) throws IOException {
        String cache = cached ? "public, max-age=3600" : "no-store, no-cache, must-revalidate";
        String header = "HTTP/1.1 " + code + " OK\r\n"
            + "Content-Type: " + contentType + "\r\n"
            + "Cache-Control: " + cache + "\r\n"
            + "Access-Control-Allow-Origin: *\r\n"
            + "Content-Length: " + body.length + "\r\n"
            + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.UTF_8));
        out.write(body);
        out.flush();
    }

    private String mimeForPath(String path) {
        String p = path.toLowerCase();
        if (p.endsWith(".html")) return "text/html; charset=utf-8";
        if (p.endsWith(".css")) return "text/css; charset=utf-8";
        if (p.endsWith(".js")) return "application/javascript; charset=utf-8";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".webp")) return "image/webp";
        if (p.endsWith(".ico")) return "image/x-icon";
        if (p.endsWith(".woff2")) return "font/woff2";
        if (p.endsWith(".woff")) return "font/woff";
        if (p.endsWith(".ttf")) return "font/ttf";
        return "application/octet-stream";
    }

    private Map<String, String> parseQuery(String query) {
        Map<String, String> map = new HashMap<>();
        if (query == null || query.isEmpty()) return map;
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0) {
                try {
                    String k = URLDecoder.decode(pair.substring(0, eq), "UTF-8");
                    String v = URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
                    map.put(k, v);
                } catch (Exception ignored) {}
            }
        }
        return map;
    }

    public synchronized JSONObject loadSession() {
        try {
            if (sessionFile.exists()) {
                byte[] b = new byte[(int) sessionFile.length()];
                try (FileInputStream fis = new FileInputStream(sessionFile)) {
                    int read = fis.read(b);
                    if (read > 0) return new JSONObject(new String(b, 0, read, StandardCharsets.UTF_8));
                }
            }
        } catch (Exception ignored) {}
        JSONObject empty = new JSONObject();
        try {
            empty.put("token", "");
            empty.put("connected", false);
            empty.put("tracks", new JSONArray());
        } catch (Exception ignored) {}
        return empty;
    }

    private synchronized void saveSession(JSONObject obj) {
        try (FileOutputStream fos = new FileOutputStream(sessionFile)) {
            fos.write(obj.toString().getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {}
    }

    public void saveTokenDirect(String rawInput) {
        try {
            JSONObject obj = new JSONObject();
            obj.put("token", rawInput);
            handleSaveToken(obj.toString());
        } catch (Exception ignored) {}
    }

    private void handleSaveToken(String body) {
        try {
            JSONObject req = new JSONObject(body);
            String raw = req.optString("token", "").trim();
            String uid = req.optString("user_id", "");
            if (raw.contains("user_id=")) {
                int p = raw.indexOf("user_id=") + 8;
                String rest = raw.substring(p);
                int amp = rest.indexOf('&');
                int hash = rest.indexOf('#');
                int end = (amp >= 0 && hash >= 0) ? Math.min(amp, hash) : Math.max(amp, hash);
                uid = end >= 0 ? rest.substring(0, end) : rest;
            }
            if (raw.contains("access_token=")) {
                int p = raw.indexOf("access_token=") + 13;
                String rest = raw.substring(p);
                int amp = rest.indexOf('&');
                int hash = rest.indexOf('#');
                int end = (amp >= 0 && hash >= 0) ? Math.min(amp, hash) : Math.max(amp, hash);
                raw = end >= 0 ? rest.substring(0, end) : rest;
            }
            if (raw.isEmpty()) return;
            JSONObject sess = loadSession();
            sess.put("token", raw);
            sess.put("connected", true);
            if (!uid.isEmpty()) sess.put("user_id", uid);
            saveSession(sess);
            pool.execute(new RefreshRunnable(this, sess));
        } catch (Exception ignored) {}
    }

    void refreshVkData(JSONObject sess) {
        String token = sess.optString("token", "").trim();
        if (token.isEmpty()) return;
        try {
            String uRes = vkApiCall("users.get", "fields=photo_100&access_token=" + enc(token) + "&v=5.131");
            if (uRes != null) {
                JSONObject uj = new JSONObject(uRes);
                JSONArray arr = uj.optJSONArray("response");
                if (arr != null && arr.length() > 0) {
                    JSONObject u = arr.getJSONObject(0);
                    String fn = u.optString("first_name", "");
                    String ln = u.optString("last_name", "");
                    sess.put("user_id", String.valueOf(u.optLong("id", 0)));
                    sess.put("first_name", fn);
                    sess.put("last_name", ln);
                    sess.put("full_name", (fn + " " + ln).trim());
                    sess.put("photo_100", u.optString("photo_100", ""));
                    saveSession(sess);
                }
            }
            String aRes = vkApiCall("audio.get", "count=1000&access_token=" + enc(token) + "&v=5.131");
            if (aRes != null) {
                JSONArray tracks = extractAudioItems(aRes);
                if (tracks.length() > 0) {
                    sess.put("tracks", tracks);
                    saveSession(sess);
                }
            }
        } catch (Exception ignored) {}
    }

    private String fetchVkPlaylists() {
        try {
            JSONObject sess = loadSession();
            String token = sess.optString("token", "").trim();
            if (token.isEmpty()) return "{\"ok\":false,\"error\":\"no_token\",\"playlists\":[]}";
            String uid = sess.optString("user_id", "").trim();
            StringBuilder pb = new StringBuilder("count=50&extended=1&access_token=").append(enc(token)).append("&v=5.131");
            if (!uid.isEmpty()) pb.append("&owner_id=").append(enc(uid));
            String raw = vkApiCall("audio.getPlaylists", pb.toString());
            JSONArray out = new JSONArray();
            if (raw != null) {
                JSONObject j = new JSONObject(raw);
                JSONObject resp = j.optJSONObject("response");
                JSONArray items = resp != null ? resp.optJSONArray("items") : null;
                if (items != null) {
                    for (int i = 0; i < items.length(); i++) {
                        JSONObject item = items.optJSONObject(i);
                        if (item == null) continue;
                        long id = item.optLong("id", 0);
                        if (id == 0) continue;
                        long ownerId = item.optLong("owner_id", 0);
                        String accessKey = item.optString("access_key", "");
                        String title = item.optString("title", "Плейлист");
                        int count = item.optInt("count", 0);
                        int year = item.optInt("year", 0);
                        boolean isAlbum = item.optInt("type", 0) == 1 || year > 0;
                        StringBuilder artistSb = new StringBuilder();
                        JSONArray ma = item.optJSONArray("main_artists");
                        if (ma != null) {
                            for (int k = 0; k < ma.length(); k++) {
                                JSONObject aObj = ma.optJSONObject(k);
                                if (aObj != null) {
                                    String n = aObj.optString("name", "");
                                    if (!n.isEmpty()) {
                                        if (artistSb.length() > 0) artistSb.append(", ");
                                        artistSb.append(n);
                                    }
                                }
                            }
                        }
                        String cover = "";
                        JSONObject photo = item.optJSONObject("photo");
                        if (photo != null) {
                            cover = photo.optString("photo_300", photo.optString("photo_600", photo.optString("photo_270", "")));
                        }
                        if (cover.isEmpty()) {
                            JSONArray thumbs = item.optJSONArray("thumbs");
                            if (thumbs != null && thumbs.length() > 0) {
                                JSONObject t0 = thumbs.optJSONObject(0);
                                if (t0 != null) cover = t0.optString("photo_300", t0.optString("photo_600", t0.optString("photo_270", "")));
                            }
                        }
                        JSONObject pl = new JSONObject();
                        pl.put("id", id);
                        pl.put("owner_id", ownerId);
                        pl.put("access_key", accessKey);
                        pl.put("title", title);
                        pl.put("artist", artistSb.toString());
                        pl.put("count", count);
                        pl.put("year", year);
                        pl.put("is_album", isAlbum);
                        pl.put("cover", cover);
                        out.put(pl);
                    }
                }
            }
            JSONObject r = new JSONObject();
            r.put("ok", true);
            r.put("playlists", out);
            return r.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"parse\",\"playlists\":[]}";
        }
    }

    private String fetchVkPlaylistTracks(String oid, String aid, String akey) {
        try {
            String token = loadSession().optString("token", "").trim();
            if (token.isEmpty()) return "{\"ok\":false,\"error\":\"no_token\",\"tracks\":[]}";
            final int pageSize = 100;
            final int maxTracks = 5000;
            int offset = 0;
            int totalCount = -1;
            JSONArray tracks = new JSONArray();
            while (offset < maxTracks) {
                int count = Math.min(pageSize, maxTracks - offset);
                StringBuilder pb = new StringBuilder("count=").append(count)
                    .append("&offset=").append(offset)
                    .append("&access_token=").append(enc(token)).append("&v=5.131");
                if (oid != null && !oid.isEmpty()) pb.append("&owner_id=").append(enc(oid));
                if (aid != null && !aid.isEmpty()) pb.append("&album_id=").append(enc(aid));
                if (akey != null && !akey.isEmpty()) pb.append("&access_key=").append(enc(akey));
                String raw = vkApiCall("audio.get", pb.toString());
                if (raw == null) break;

                JSONObject root = new JSONObject(raw);
                JSONObject response = root.optJSONObject("response");
                JSONArray items = response != null ? response.optJSONArray("items") : null;
                if (items == null || items.length() == 0) break;
                if (totalCount < 0 && response.has("count")) totalCount = response.optInt("count", -1);

                JSONArray pageTracks = extractAudioItems(raw);
                for (int i = 0; i < pageTracks.length(); i++) tracks.put(pageTracks.opt(i));
                int received = items.length();
                offset += received;
                if ((totalCount >= 0 && offset >= totalCount) || received < count) break;
            }
            JSONObject r = new JSONObject();
            r.put("ok", true);
            r.put("tracks", tracks);
            return r.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"parse\",\"tracks\":[]}";
        }
    }

    private String fetchVkCharts(String kind) {
        try {
            String token = loadSession().optString("token", "").trim();
            if (token.isEmpty()) return "{\"ok\":false,\"error\":\"no_token\",\"tracks\":[]}";
            String method = "audio.getPopular";
            String params = "count=100&access_token=" + enc(token) + "&v=5.131";
            if ("sng".equals(kind)) params = "count=100&only_eng=0&genre_id=1&access_token=" + enc(token) + "&v=5.131";
            else if ("new".equals(kind)) { method = "audio.getRecommendations"; params = "count=100&access_token=" + enc(token) + "&v=5.131"; }
            else if ("popular".equals(kind)) params = "count=100&only_eng=1&access_token=" + enc(token) + "&v=5.131";

            String raw = vkApiCall(method, params);
            if (raw == null) return "{\"ok\":false,\"error\":\"network\",\"tracks\":[]}";
            JSONArray tracks = extractAudioItems(raw);
            JSONObject resp = new JSONObject();
            resp.put("ok", true);
            resp.put("tracks", tracks);
            return resp.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"parse\",\"tracks\":[]}";
        }
    }

    private String fetchVkSearch(String term) {
        try {
            String token = loadSession().optString("token", "").trim();
            if (token.isEmpty()) return "{\"ok\":false,\"error\":\"no_token\",\"tracks\":[]}";
            if (term.trim().isEmpty()) return "{\"ok\":true,\"tracks\":[]}";
            String raw = vkApiCall("audio.search", "q=" + enc(term.trim()) + "&count=60&auto_complete=1&access_token=" + enc(token) + "&v=5.131");
            if (raw == null) return "{\"ok\":false,\"error\":\"network\",\"tracks\":[]}";
            JSONArray tracks = extractAudioItems(raw);
            JSONObject resp = new JSONObject();
            resp.put("ok", true);
            resp.put("tracks", tracks);
            return resp.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"parse\",\"tracks\":[]}";
        }
    }

    private String handleVkAdd(String body) {
        try {
            String token = loadSession().optString("token", "").trim();
            if (token.isEmpty()) return "{\"ok\":false,\"error\":\"no_token\"}";
            JSONObject req = new JSONObject(body);
            long ownerId = req.optLong("owner_id", 0);
            long audioId = req.optLong("audio_id", 0);
            if (ownerId == 0 || audioId == 0) return "{\"ok\":false,\"error\":\"bad_args\"}";
            String raw = vkApiCall("audio.add", "owner_id=" + ownerId + "&audio_id=" + audioId + "&access_token=" + enc(token) + "&v=5.131");
            if (raw == null) return "{\"ok\":false,\"error\":\"network\"}";
            JSONObject j = new JSONObject(raw);
            if (j.has("response")) return "{\"ok\":true,\"new_id\":" + j.optLong("response", 0) + "}";
            return "{\"ok\":false,\"error\":\"vk_error\"}";
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"bad_json\"}";
        }
    }

    private JSONArray extractAudioItems(String rawJson) {
        JSONArray out = new JSONArray();
        try {
            JSONObject root = new JSONObject(rawJson);
            Object respObj = root.opt("response");
            JSONArray items = null;
            if (respObj instanceof JSONArray) {
                items = (JSONArray) respObj;
            } else if (respObj instanceof JSONObject) {
                items = ((JSONObject) respObj).optJSONArray("items");
            }
            if (items == null) return out;
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.optJSONObject(i);
                if (it == null) continue;
                String url = it.optString("url", "");
                if (url.isEmpty()) continue;
                JSONObject t = new JSONObject();
                t.put("id", it.optLong("id", i));
                t.put("owner_id", it.optLong("owner_id", 0));
                t.put("title", it.optString("title", "Без названия"));
                t.put("artist", it.optString("artist", "Неизвестный"));
                t.put("duration", it.optInt("duration", 0));
                t.put("url", url);
                t.put("src", url);
                String cover = "";
                String albumTitle = "VK Музыка";
                JSONObject alb = it.optJSONObject("album");
                if (alb != null) {
                    albumTitle = alb.optString("title", albumTitle);
                    JSONObject thumb = alb.optJSONObject("thumb");
                    if (thumb != null) {
                        cover = thumb.optString("photo_300", thumb.optString("photo_270", thumb.optString("photo_135", "")));
                    }
                }
                t.put("album", albumTitle);
                t.put("cover", cover);
                out.put(t);
            }
        } catch (Exception ignored) {}
        return out;
    }

    private boolean isNewerVersion(String current, String latest) {
        String[] a = current.replaceFirst("^[vV]", "").split("\\.");
        String[] b = latest.replaceFirst("^[vV]", "").split("\\.");
        int len = Math.max(a.length, b.length);
        for (int i = 0; i < len; i++) {
            int av = 0, bv = 0;
            try { if (i < a.length) av = Integer.parseInt(a[i].replaceAll("[^0-9].*$", "")); } catch (Exception ignored) {}
            try { if (i < b.length) bv = Integer.parseInt(b[i].replaceAll("[^0-9].*$", "")); } catch (Exception ignored) {}
            if (bv > av) return true;
            if (bv < av) return false;
        }
        return false;
    }

    private String checkGithubUpdate() {
        HttpsURLConnection conn = null;
        try {
            URL url = new URL(GITHUB_LATEST_RELEASE_API);
            conn = (HttpsURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(10000);
            conn.setRequestProperty("Accept", "application/vnd.github+json");
            conn.setRequestProperty("User-Agent", "MexPlayer-Android/" + APP_VERSION);
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                return "{\"ok\":false,\"current_version\":\"" + APP_VERSION + "\",\"error\":\"http_" + code + "\"}";
            }
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            try (InputStream is = conn.getInputStream()) {
                byte[] buf = new byte[4096];
                int n;
                while ((n = is.read(buf)) > 0) baos.write(buf, 0, n);
            }
            JSONObject rel = new JSONObject(new String(baos.toByteArray(), StandardCharsets.UTF_8));
            String tag = rel.optString("tag_name", "").trim();
            if (tag.isEmpty()) {
                return "{\"ok\":true,\"platform\":\"android\",\"current_version\":\"" + APP_VERSION + "\",\"latest_version\":\"" + APP_VERSION + "\",\"has_update\":false}";
            }
            String latest = tag.replaceFirst("^[vV]", "");
            String releaseUrl = rel.optString("html_url", "https://github.com/Mextrim/Mex-Player-VK/releases");
            String notes = rel.optString("body", "");
            String releasePackage = "";
            String releaseAssetName = "";
            String releaseVersion = "";
            boolean hasPackageMetadata = false;
            boolean packageMatches = false;
            String installedPackage = context.getPackageName();
            for (String line : notes.split("\\R")) {
                String trimmed = line.trim();
                if (trimmed.startsWith("Android-Package:")) {
                    hasPackageMetadata = true;
                    releasePackage = trimmed.substring("Android-Package:".length()).trim();
                    if (releasePackage.equals(installedPackage)) packageMatches = true;
                } else if (trimmed.startsWith("Android-Asset:")) {
                    String assetForPackage = trimmed.substring("Android-Asset:".length()).trim();
                    if (releasePackage.equals(installedPackage)) releaseAssetName = assetForPackage;
                } else if (trimmed.startsWith("Android-Version:")) {
                    String versionForPackage = trimmed.substring("Android-Version:".length()).trim();
                    if (releasePackage.equals(installedPackage)) releaseVersion = versionForPackage;
                }
            }
            if (hasPackageMetadata && !packageMatches) {
                return "{\"ok\":true,\"platform\":\"android\",\"current_version\":\"" + APP_VERSION
                        + "\",\"latest_version\":\"" + APP_VERSION + "\",\"has_update\":false}";
            }
            String appLatestVersion = releaseVersion.isEmpty() ? latest : releaseVersion;
            String downloadUrl = "";
            JSONArray assets = rel.optJSONArray("assets");
            if (assets != null) {
                for (int i = 0; i < assets.length(); i++) {
                    JSONObject as = assets.optJSONObject(i);
                    if (as == null) continue;
                    String assetName = as.optString("name", "");
                    String name = assetName.toLowerCase();
                    if (name.endsWith(".apk") && (releaseAssetName.isEmpty() || releaseAssetName.equalsIgnoreCase(assetName))) {
                        downloadUrl = as.optString("browser_download_url", "");
                        break;
                    }
                }
            }
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("platform", "android");
            out.put("current_version", APP_VERSION);
            out.put("latest_version", appLatestVersion);
            out.put("has_update", isNewerVersion(APP_VERSION, appLatestVersion) && !downloadUrl.isEmpty());
            out.put("download_url", downloadUrl);
            out.put("release_url", releaseUrl);
            out.put("notes", notes);
            return out.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"current_version\":\"" + APP_VERSION + "\",\"error\":\"network\"}";
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String fetchTvoeFmMetadata() {
        HttpsURLConnection conn = null;
        try {
            conn = (HttpsURLConnection) new URL("https://tvoefm.fun/stream").openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(7000);
            conn.setReadTimeout(7000);
            conn.setRequestProperty("Icy-MetaData", "1");
            conn.setRequestProperty("User-Agent", "MexPlayer-Android/" + APP_VERSION);
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) return "{\"ok\":false,\"error\":\"stream_unavailable\"}";
            int interval = Integer.parseInt(conn.getHeaderField("icy-metaint"));
            if (interval < 1 || interval > 1000000) return "{\"ok\":false,\"error\":\"metadata_unavailable\"}";
            try (InputStream input = new BufferedInputStream(conn.getInputStream())) {
                byte[] audio = new byte[interval];
                if (!readFully(input, audio)) return "{\"ok\":false,\"error\":\"stream_incomplete\"}";
                int blocks = input.read();
                if (blocks <= 0) return "{\"ok\":false,\"error\":\"metadata_empty\"}";
                byte[] metadata = new byte[blocks * 16];
                if (!readFully(input, metadata)) return "{\"ok\":false,\"error\":\"metadata_incomplete\"}";
                // ICY servers may send Cyrillic titles as UTF-8 or Windows-1251.
                // Parse the ASCII ICY framing first, then decode only StreamTitle.
                String rawMetadata = new String(metadata, StandardCharsets.ISO_8859_1);
                int marker = rawMetadata.indexOf("StreamTitle=");
                if (marker < 0) return "{\"ok\":false,\"error\":\"title_missing\"}";
                int valueStart = marker + "StreamTitle=".length();
                if (valueStart >= rawMetadata.length()) return "{\"ok\":false,\"error\":\"title_missing\"}";
                char quote = rawMetadata.charAt(valueStart++);
                int valueEnd = rawMetadata.indexOf(quote, valueStart);
                if (valueEnd < 0) return "{\"ok\":false,\"error\":\"title_invalid\"}";
                byte[] titleBytes = new byte[valueEnd - valueStart];
                for (int i = 0; i < titleBytes.length; i++) titleBytes[i] = metadata[valueStart + i];
                String raw;
                try {
                    raw = StandardCharsets.UTF_8.newDecoder()
                        .onMalformedInput(CodingErrorAction.REPORT)
                        .onUnmappableCharacter(CodingErrorAction.REPORT)
                        .decode(ByteBuffer.wrap(titleBytes)).toString();
                } catch (Exception invalidUtf8) {
                    raw = new String(titleBytes, Charset.forName("windows-1251"));
                }
                raw = raw.replace("\u0000", "").trim();
                if (raw.isEmpty()) return "{\"ok\":false,\"error\":\"title_empty\"}";
                int separator = raw.indexOf(" - ");
                JSONObject result = new JSONObject();
                result.put("ok", true);
                result.put("station_id", "tvoefm");
                result.put("artist", separator >= 0 ? raw.substring(0, separator).trim() : "");
                result.put("title", separator >= 0 ? raw.substring(separator + 3).trim() : raw);
                result.put("raw", raw);
                return result.toString();
            }
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"metadata_unavailable\"}";
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private boolean readFully(InputStream input, byte[] buffer) throws IOException {
        int offset = 0;
        while (offset < buffer.length) {
            int count = input.read(buffer, offset, buffer.length - offset);
            if (count < 0) return false;
            offset += count;
        }
        return true;
    }

    private String vkApiCall(String method, String queryParams) {
        String[] hosts = { "https://api.vk.com/method/", "https://api.vk.ru/method/" };
        String fallbackBody = null;
        for (String host : hosts) {
            boolean hostReachable = false;
            for (String ua : VK_UAS) {
                HttpsURLConnection conn = null;
                try {
                    URL url = new URL(host + method + "?" + queryParams);
                    conn = (HttpsURLConnection) url.openConnection();
                    conn.setRequestMethod("GET");
                    conn.setConnectTimeout(8000);
                    conn.setReadTimeout(45000);
                    conn.setRequestProperty("User-Agent", ua);
                    conn.setRequestProperty("Accept-Encoding", "gzip");
                    int code = conn.getResponseCode();
                    if (code >= 200 && code < 300) {
                        hostReachable = true;
                        InputStream raw = conn.getInputStream();
                        String encoding = conn.getContentEncoding();
                        InputStream in = (encoding != null && encoding.toLowerCase().contains("gzip"))
                            ? new GZIPInputStream(raw)
                            : raw;
                        try (InputStream is = in) {
                            ByteArrayOutputStream baos = new ByteArrayOutputStream();
                            byte[] buf = new byte[8192];
                            int n;
                            while ((n = is.read(buf)) > 0) baos.write(buf, 0, n);
                            String body = new String(baos.toByteArray(), StandardCharsets.UTF_8);
                            if (body.contains("\"response\"")) {
                                return body;
                            }
                            if (fallbackBody == null) fallbackBody = body;
                        }
                    }
                } catch (Exception ignored) {
                } finally {
                    if (conn != null) conn.disconnect();
                }
            }
            if (hostReachable && fallbackBody != null) {
                return fallbackBody;
            }
        }
        return fallbackBody;
    }

    private String enc(String s) {
        try { return URLEncoder.encode(s, "UTF-8"); } catch (Exception e) { return s; }
    }
}
