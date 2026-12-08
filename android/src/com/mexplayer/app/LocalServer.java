package com.mexplayer.app;

import android.content.ContentUris;
import android.content.Context;
import android.content.res.AssetManager;
import android.database.Cursor;
import android.net.Uri;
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
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import javax.net.ssl.HttpsURLConnection;

public class LocalServer {
    public static final int PORT = 37456;
    public static final String APP_VERSION = "1.5.0";
    private static final String GITHUB_LATEST_RELEASE_API = "https://api.github.com/repos/Mextrim/Mex-Player-VK/releases/latest";
    private static final String[] VK_UAS = new String[] {
        "Marusia/1.76.1 (Android 14; ru)",
        "KateMobileAndroid/108-542 (Android 13; SDK 33; arm64-v8a; ru)"
    };

    private final Context context;
    private final AssetManager assets;
    private final File sessionFile;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private volatile boolean running = false;
    private ServerSocket serverSocket;
    private volatile String currentTrackJson = "{\"title\":\"Mex Player\",\"artist\":\"Mex Player\",\"album\":\"\",\"cover\":\"\",\"duration\":0,\"current_time\":0,\"is_playing\":false}";

    public LocalServer(Context ctx) {
        this.context = ctx.getApplicationContext();
        this.assets = this.context.getAssets();
        this.sessionFile = new File(this.context.getFilesDir(), "vk_session.json");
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
                sendJson(out, "{\"ok\":true,\"version\":2,\"features\":[\"vk_search\",\"vk_charts\",\"vk_add\",\"local_music\"]}");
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
            if (path.startsWith("/api/")) {
                sendJson(out, "{\"status\":\"ok\"}");
                return;
            }

            String assetRel = "www" + path;
            byte[] data = readAsset(assetRel);
            if (data != null) {
                sendResponse(out, 200, mimeForPath(path), data, true);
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
                        t.put("src", "http://127.0.0.1:" + PORT + "/api/local_file?id=" + id);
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
            String downloadUrl = "";
            JSONArray assets = rel.optJSONArray("assets");
            if (assets != null) {
                for (int i = 0; i < assets.length(); i++) {
                    JSONObject as = assets.optJSONObject(i);
                    if (as == null) continue;
                    String name = as.optString("name", "").toLowerCase();
                    if (name.endsWith(".apk")) {
                        downloadUrl = as.optString("browser_download_url", "");
                        break;
                    }
                }
            }
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("platform", "android");
            out.put("current_version", APP_VERSION);
            out.put("latest_version", latest);
            out.put("has_update", isNewerVersion(APP_VERSION, latest) && !downloadUrl.isEmpty());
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
                    conn.setConnectTimeout(6000);
                    conn.setReadTimeout(8000);
                    conn.setRequestProperty("User-Agent", ua);
                    int code = conn.getResponseCode();
                    if (code >= 200 && code < 300) {
                        hostReachable = true;
                        try (InputStream is = conn.getInputStream()) {
                            ByteArrayOutputStream baos = new ByteArrayOutputStream();
                            byte[] buf = new byte[4096];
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
