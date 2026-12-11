use std::{
    fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    net::{TcpListener, TcpStream},
    path::PathBuf,
    sync::{Mutex, OnceLock},
    thread,
};
use tao::{
    event::{Event, StartCause, WindowEvent},
    event_loop::{ControlFlow, EventLoop, EventLoopWindowTarget},
    window::{Window, WindowBuilder},
};
use wry::{WebView, WebViewBuilder};

include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));
const RADIO_STATIONS_JSON: &str = include_str!("../radio_stations.json");

const API_PORT: u16 = 37456;
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
static SESSION: OnceLock<Mutex<serde_json::Value>> = OnceLock::new();
static CURRENT: OnceLock<Mutex<serde_json::Value>> = OnceLock::new();
static CACHE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static DATA_DIRECTORY: OnceLock<Mutex<PathBuf>> = OnceLock::new();

fn data_directory() -> PathBuf {
    DATA_DIRECTORY
        .get_or_init(|| Mutex::new(std::env::temp_dir().join("mexplayer-android")))
        .lock()
        .unwrap()
        .clone()
}

fn session_path() -> PathBuf {
    data_directory().join("vk_session.json")
}

fn copy_tree(source: &std::path::Path, target: &std::path::Path) {
    let Ok(entries) = fs::read_dir(source) else {
        return;
    };
    if fs::create_dir_all(target).is_err() {
        return;
    }
    for entry in entries.flatten() {
        let from = entry.path();
        let to = target.join(entry.file_name());
        if from.is_dir() {
            copy_tree(&from, &to);
        } else {
            let _ = fs::copy(from, to);
        }
    }
}

fn configure_storage(body: &[u8]) -> String {
    let path = serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v["path"].as_str().map(PathBuf::from));
    let Some(path) = path else {
        return r#"{"ok":false,"error":"bad_path"}"#.into();
    };
    if !path.is_absolute()
        || path.file_name().and_then(|v| v.to_str()) != Some("files")
        || !path
            .components()
            .any(|c| c.as_os_str() == "com.mexplayer.android")
    {
        return r#"{"ok":false,"error":"invalid_app_data_path"}"#.into();
    }
    if fs::create_dir_all(&path).is_err() {
        return r#"{"ok":false,"error":"storage_unavailable"}"#.into();
    }

    // Preserve data created by the initial preview, where temp_dir was used.
    let old_session = std::env::temp_dir().join("mexplayer-session.json");
    let new_session = path.join("vk_session.json");
    if old_session.exists() && !new_session.exists() {
        let _ = fs::copy(old_session, new_session);
    }
    let old_cache = std::env::temp_dir().join("mexplayer-audio-cache");
    let new_cache = path.join("audio_cache");
    if old_cache.exists() && !new_cache.exists() {
        copy_tree(&old_cache, &new_cache);
    }

    *DATA_DIRECTORY
        .get_or_init(|| Mutex::new(std::env::temp_dir().join("mexplayer-android")))
        .lock()
        .unwrap() = path;
    r#"{"ok":true}"#.into()
}

fn is_newer_version(current: &str, candidate: &str) -> bool {
    let parse = |value: &str| -> Vec<u64> {
        value
            .trim_start_matches(['v', 'V'])
            .split('.')
            .map(|part| {
                part.chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect::<String>()
                    .parse()
                    .unwrap_or(0)
            })
            .collect()
    };
    let mut a = parse(current);
    let mut b = parse(candidate);
    a.resize(a.len().max(b.len()), 0);
    b.resize(b.len().max(a.len()), 0);
    b > a
}

fn check_update() -> String {
    let user_agent = format!("MexPlayer-Android/{APP_VERSION}");
    let response =
        ureq::get("https://api.github.com/repos/Mextrim/Mex-Player-VK/releases?per_page=100")
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", &user_agent)
            .call();
    let Ok(response) = response else {
        return serde_json::json!({"ok":false,"current_version":APP_VERSION,"error":"network"}).to_string();
    };
    let Ok(text) = response.into_body().read_to_string() else {
        return serde_json::json!({"ok":false,"current_version":APP_VERSION,"error":"network"}).to_string();
    };
    let Ok(releases) = serde_json::from_str::<serde_json::Value>(&text) else {
        return serde_json::json!({"ok":false,"current_version":APP_VERSION,"error":"bad_response"}).to_string();
    };
    let mut selected: Option<(String, String, String, String)> = None;
    for release in releases.as_array().into_iter().flatten() {
        if release["draft"].as_bool().unwrap_or(true) {
            continue;
        }
        let notes = release["body"].as_str().unwrap_or("");
        if !notes.lines().any(|line| line.trim() == "Android-Package: com.mexplayer.android") {
            continue;
        }
        let Some(version) = notes.lines().find_map(|line| {
            line.trim().strip_prefix("Android-Version:").map(str::trim)
        }).filter(|version| !version.is_empty()) else { continue };
        if !is_newer_version(APP_VERSION, version) { continue; }
        let asset = release["assets"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|asset| {
                asset["name"].as_str().unwrap_or("").starts_with("MexPlayer-Android-")
                    && asset["name"].as_str().unwrap_or("").ends_with(".apk")
                    && asset["browser_download_url"]
                        .as_str()
                        .unwrap_or("")
                        .starts_with("https://github.com/Mextrim/Mex-Player-VK/releases/download/")
            });
        let Some(asset) = asset else { continue };
        let url = asset["browser_download_url"]
            .as_str()
            .unwrap_or("")
            .to_owned();
        let html = release["html_url"].as_str().unwrap_or("").to_owned();
        let candidate = (version.to_owned(), url, html, notes.to_owned());
        if selected
            .as_ref()
            .map(|old| is_newer_version(&old.0, &candidate.0))
            .unwrap_or(true)
        {
            selected = Some(candidate);
        }
    }
    match selected {
        Some((version, url, release_url, notes)) => serde_json::json!({
            "ok":true,"platform":"android","current_version":APP_VERSION,"latest_version":version,
            "has_update":is_newer_version(APP_VERSION, &version),"download_url":url,"release_url":release_url,"notes":notes
        }).to_string(),
        None => serde_json::json!({
            "ok":true,"platform":"android","current_version":APP_VERSION,"latest_version":APP_VERSION,"has_update":false
        }).to_string(),
    }
}

fn session() -> &'static Mutex<serde_json::Value> {
    SESSION.get_or_init(|| {
        let path = session_path();
        let value = fs::read(path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_else(|| serde_json::json!({"connected": false, "token": "", "tracks": []}));
        Mutex::new(value)
    })
}

fn current() -> &'static Mutex<serde_json::Value> {
    CURRENT.get_or_init(|| {
        Mutex::new(serde_json::json!({
            "title":"Mex Player", "artist":"Mex Player", "album":"", "cover":"",
            "duration":0, "current_time":0, "is_playing":false
        }))
    })
}

fn start_api_server() {
    let listener = TcpListener::bind(("127.0.0.1", API_PORT)).unwrap_or_else(|e| {
        panic!(
            "Mex Player API server could not bind port {}: {}",
            API_PORT, e
        )
    });
    thread::spawn(move || {
        for client in listener.incoming().flatten() {
            thread::spawn(move || {
                let _ = handle_client(client);
            });
        }
    });
}

fn handle_client(mut stream: TcpStream) -> std::io::Result<()> {
    stream.set_read_timeout(Some(std::time::Duration::from_secs(8)))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut first = String::new();
    if reader.read_line(&mut first)? == 0 {
        return Ok(());
    }
    let mut content_length = 0usize;
    let mut range_header = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((key, value)) = line.split_once(':') {
            if key.eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse().unwrap_or(0);
            }
            if key.eq_ignore_ascii_case("range") {
                range_header = Some(value.trim().to_owned());
            }
        }
    }
    let mut body = vec![0u8; content_length.min(2 * 1024 * 1024)];
    reader.read_exact(&mut body)?;
    let mut request = first.split_whitespace();
    let method = request.next().unwrap_or("GET");
    let raw_path = request.next().unwrap_or("/");
    let path = raw_path.split('?').next().unwrap_or("/");

    if path == "/" || path == "/rust-ui/" {
        if let Some((_, query)) = raw_path.split_once('?') {
            let params: std::collections::HashMap<String, String> =
                url::form_urlencoded::parse(query.as_bytes())
                    .into_owned()
                    .collect();
            if let Some(token) = params.get("vk_token") {
                let value = serde_json::json!({"connected":true,"token":token,"user_id":params.get("vk_user_id").cloned().unwrap_or_default(),"tracks":[]});
                *session().lock().unwrap() = value.clone();
                let _ = fs::write(session_path(), value.to_string());
            }
        }
    }

    if path == "/api/cache_file" {
        let query: std::collections::HashMap<String, String> = raw_path
            .split_once('?')
            .map(|(_, q)| {
                url::form_urlencoded::parse(q.as_bytes())
                    .into_owned()
                    .collect()
            })
            .unwrap_or_default();
        return stream_cached_audio(
            &mut stream,
            query.get("key").map(String::as_str).unwrap_or(""),
            range_header.as_deref(),
        );
    }

    if path.starts_with("/api/") {
        let (status, content_type, response) = api_response(method, path, raw_path, &body);
        return write_response(&mut stream, status, content_type, response.as_bytes());
    }

    let asset_path = if path == "/" {
        "/index.html".to_owned()
    } else if path.ends_with('/') {
        format!("{path}index.html")
    } else {
        path.to_owned()
    };
    if let Some((mime, bytes)) = get_embedded_asset(&asset_path) {
        write_response(&mut stream, 200, mime, bytes)
    } else {
        write_response(
            &mut stream,
            404,
            "text/plain; charset=utf-8",
            b"Mex Player asset not found",
        )
    }
}

fn api_response(
    method: &str,
    path: &str,
    raw_path: &str,
    body: &[u8],
) -> (u16, &'static str, String) {
    let json_type = "application/json; charset=utf-8";
    let query: std::collections::HashMap<String, String> = raw_path
        .split_once('?')
        .map(|(_, q)| {
            url::form_urlencoded::parse(q.as_bytes())
                .into_owned()
                .collect()
        })
        .unwrap_or_default();
    match path {
        "/api/configure_storage" if method == "POST" => (200, json_type, configure_storage(body)),
        "/api/health" => (200, json_type, serde_json::json!({"ok":true,"version":APP_VERSION,"platform":"android-rust"}).to_string()),
        "/api/current" => (200, json_type, current().lock().unwrap().to_string()),
        "/api/radio_stations" => (200, json_type, RADIO_STATIONS_JSON.to_owned()),
        "/api/set_track" if method == "POST" => {
            if let Ok(value) = serde_json::from_slice(body) { *current().lock().unwrap() = value; }
            (200, json_type, r#"{"status":"ok"}"#.into())
        }
        "/api/session" => (200, json_type, session().lock().unwrap().to_string()),
        "/api/save_token" if method == "POST" => {
            if let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(body) {
                if let Some(obj) = value.as_object_mut() { obj.insert("connected".into(), true.into()); }
                *session().lock().unwrap() = value.clone();
                let path = session_path();
                let _ = fs::write(path, value.to_string());
                thread::spawn(refresh_vk_data);
            }
            (200, json_type, r#"{"status":"ok"}"#.into())
        }
        "/api/disconnect_vk" => {
            let value = serde_json::json!({"connected":false,"token":"","tracks":[]});
            *session().lock().unwrap() = value.clone();
            let _ = fs::remove_file(session_path());
            (200, json_type, r#"{"status":"ok"}"#.into())
        }
        "/api/local_music" => (200, json_type, "[]".into()),
        "/api/cache/list" => (200, json_type, cache_list()),
        "/api/cache/save" if method == "POST" => (200, json_type, cache_save(body)),
        "/api/cache/delete" if method == "POST" => (200, json_type, cache_delete(body)),
        "/api/cache/clear" if method == "POST" => (200, json_type, cache_clear()),
        "/api/open_downloads_dir" => (200, json_type, r#"{"ok":true}"#.into()),
        "/api/check_update" => (200, json_type, check_update()),
        "/api/fetch_vk_tracks" => { thread::spawn(refresh_vk_data); (200, json_type, r#"{"status":"ok"}"#.into()) },
        "/api/vk_search" => (200, json_type, vk_search(query.get("q").map(String::as_str).unwrap_or(""))),
        "/api/vk_charts" => (200, json_type, vk_charts(query.get("kind").map(String::as_str).unwrap_or("top100"))),
        "/api/vk_playlists" => (200, json_type, vk_playlists()),
        "/api/vk_playlist_tracks" => (200, json_type, vk_playlist_tracks(&query)),
        "/api/vk_add" if method == "POST" => (200, json_type, vk_add(body)),
        _ => (503, json_type, r#"{"status":"unavailable","message":"This feature is being ported to the Rust Android edition."}"#.into()),
    }
}

fn vk_token() -> String {
    session()
        .lock()
        .unwrap()
        .get("token")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_owned()
}

fn vk_api_call(method: &str, params: &[(&str, String)]) -> Option<serde_json::Value> {
    let mut owned = params.to_vec();
    owned.push(("access_token", vk_token()));
    owned.push(("v", "5.131".into()));
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (key, value) in owned {
        serializer.append_pair(key, &value);
    }
    let query = serializer.finish();
    let user_agents = [
        "Marusia/1.76.1 (Android 14; ru)",
        "KateMobileAndroid/108-542 (Android 13; SDK 33; arm64-v8a; ru)",
    ];
    let mut fallback = None;
    for host in ["https://api.vk.com/method/", "https://api.vk.ru/method/"] {
        let mut reachable = false;
        for ua in user_agents {
            let url = format!("{host}{method}?{query}");
            if let Ok(response) = ureq::get(&url).header("User-Agent", ua).call() {
                reachable = true;
                if let Ok(text) = response.into_body().read_to_string() {
                    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
                        if value.get("response").is_some() {
                            return Some(value);
                        }
                        if fallback.is_none() {
                            fallback = Some(value);
                        }
                    }
                }
            }
        }
        if reachable && fallback.is_some() {
            return fallback;
        }
    }
    fallback
}

fn audio_items(root: &serde_json::Value) -> Vec<serde_json::Value> {
    let response = &root["response"];
    let items = response.as_array().or_else(|| response["items"].as_array());
    items.into_iter().flatten().filter_map(|item| {
        let url = item["url"].as_str().unwrap_or_default();
        if url.is_empty() { return None; }
        let thumb = &item["album"]["thumb"];
        let cover = ["photo_300", "photo_270", "photo_135"].iter()
            .find_map(|k| thumb[*k].as_str().filter(|v| !v.is_empty())).unwrap_or("");
        let id = item["id"].as_i64().unwrap_or(0);
        let owner_id = item["owner_id"].as_i64().unwrap_or(0);
        Some(serde_json::json!({
            "id":id,"owner_id":owner_id,"title":item["title"].as_str().unwrap_or("Без названия"),
            "artist":item["artist"].as_str().unwrap_or("Неизвестный"),
            "duration":item["duration"].as_u64().unwrap_or(0),"url":url,"src":url,
            "album":item["album"]["title"].as_str().unwrap_or("VK Музыка"),"cover":cover
        }))
    }).collect()
}

fn tracks_response(method: &str, params: &[(&str, String)]) -> String {
    match vk_api_call(method, params) {
        Some(root) => serde_json::json!({"ok":true,"tracks":audio_items(&root)}).to_string(),
        None if vk_token().is_empty() => r#"{"ok":false,"error":"no_token","tracks":[]}"#.into(),
        None => r#"{"ok":false,"error":"network","tracks":[]}"#.into(),
    }
}

fn vk_search(term: &str) -> String {
    if term.trim().is_empty() {
        return r#"{"ok":true,"tracks":[]}"#.into();
    }
    tracks_response(
        "audio.search",
        &[
            ("q", term.trim().into()),
            ("count", "60".into()),
            ("auto_complete", "1".into()),
        ],
    )
}

fn vk_charts(kind: &str) -> String {
    let (method, mut params) = ("audio.getPopular", vec![("count", "100".to_owned())]);
    let method = if kind == "new" {
        "audio.getRecommendations"
    } else {
        method
    };
    if kind == "sng" {
        params.extend([("only_eng", "0".into()), ("genre_id", "1".into())]);
    }
    if kind == "popular" {
        params.push(("only_eng", "1".into()));
    }
    tracks_response(method, &params)
}

fn vk_playlists() -> String {
    let token = vk_token();
    if token.is_empty() {
        return r#"{"ok":false,"error":"no_token","playlists":[]}"#.into();
    }
    let user = session()
        .lock()
        .unwrap()
        .get("user_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();
    let mut params = vec![("count", "50".to_owned()), ("extended", "1".to_owned())];
    if !user.is_empty() {
        params.push(("owner_id", user));
    }
    let Some(root) = vk_api_call("audio.getPlaylists", &params) else {
        return r#"{"ok":false,"error":"network","playlists":[]}"#.into();
    };
    let playlists: Vec<_> = root["response"]["items"].as_array().into_iter().flatten().map(|item| {
        let photo = &item["photo"];
        let cover = ["photo_300", "photo_600", "photo_270"].iter().find_map(|key| photo[*key].as_str().filter(|v| !v.is_empty())).unwrap_or("");
        serde_json::json!({"id":item["id"],"owner_id":item["owner_id"],"access_key":item["access_key"],"title":item["title"],"artist":"","count":item["count"],"year":item["year"],"is_album":item["type"].as_i64()==Some(1),"cover":cover})
    }).collect();
    serde_json::json!({"ok":true,"playlists":playlists}).to_string()
}

fn vk_playlist_tracks(query: &std::collections::HashMap<String, String>) -> String {
    let mut params = vec![("count", "200".to_owned())];
    for key in ["owner_id", "album_id", "access_key"] {
        if let Some(value) = query.get(key).filter(|v| !v.is_empty()) {
            params.push((key, value.clone()));
        }
    }
    tracks_response("audio.get", &params)
}

fn vk_add(body: &[u8]) -> String {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
        return r#"{"ok":false,"error":"bad_json"}"#.into();
    };
    let owner = value["owner_id"].as_i64().unwrap_or(0);
    let audio = value["audio_id"].as_i64().unwrap_or(0);
    if owner == 0 || audio == 0 {
        return r#"{"ok":false,"error":"bad_args"}"#.into();
    }
    match vk_api_call(
        "audio.add",
        &[
            ("owner_id", owner.to_string()),
            ("audio_id", audio.to_string()),
        ],
    ) {
        Some(root) if root.get("response").is_some() => {
            serde_json::json!({"ok":true,"new_id":root["response"]}).to_string()
        }
        Some(root) => {
            serde_json::json!({"ok":false,"error":"vk_error","details":root["error"]}).to_string()
        }
        None if vk_token().is_empty() => r#"{"ok":false,"error":"no_token"}"#.into(),
        None => r#"{"ok":false,"error":"network"}"#.into(),
    }
}

fn refresh_vk_data() {
    let token = vk_token();
    if token.is_empty() {
        return;
    }
    if let Some(root) = vk_api_call("users.get", &[("fields", "photo_100".into())]) {
        if let Some(user) = root["response"].as_array().and_then(|a| a.first()) {
            let mut state = session().lock().unwrap();
            if let Some(obj) = state.as_object_mut() {
                let first = user["first_name"].as_str().unwrap_or("");
                let last = user["last_name"].as_str().unwrap_or("");
                obj.insert("user_id".into(), user["id"].clone());
                obj.insert("first_name".into(), first.into());
                obj.insert("last_name".into(), last.into());
                obj.insert("full_name".into(), format!("{first} {last}").trim().into());
                obj.insert("photo_100".into(), user["photo_100"].clone());
                let _ = fs::write(session_path(), state.to_string());
            }
        }
    }
    if let Some(root) = vk_api_call("audio.get", &[("count", "1000".into())]) {
        let tracks = audio_items(&root);
        if !tracks.is_empty() {
            let mut state = session().lock().unwrap();
            if let Some(obj) = state.as_object_mut() {
                obj.insert("tracks".into(), tracks.into());
            }
            let _ = fs::write(session_path(), state.to_string());
        }
    }
}

fn cache_dir() -> PathBuf {
    data_directory().join("audio_cache")
}

fn cache_index_path() -> PathBuf {
    cache_dir().join("index.json")
}

fn sanitize_cache_key(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(100)
        .collect()
}

fn read_cache_index() -> Vec<serde_json::Value> {
    fs::read(cache_index_path())
        .ok()
        .and_then(|b| serde_json::from_slice::<Vec<serde_json::Value>>(&b).ok())
        .unwrap_or_default()
}

fn write_cache_index(entries: &[serde_json::Value]) {
    let _ = fs::create_dir_all(cache_dir());
    let _ = fs::write(
        cache_index_path(),
        serde_json::to_vec(entries).unwrap_or_default(),
    );
}

fn cache_list() -> String {
    let _lock = CACHE_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
    let mut tracks = Vec::new();
    let mut total_bytes = 0u64;
    let mut clean = Vec::new();
    for mut item in read_cache_index() {
        let key = sanitize_cache_key(item["cache_key"].as_str().unwrap_or(""));
        if key.is_empty() {
            continue;
        }
        let path = cache_dir().join(format!("{key}.mp3"));
        let Ok(meta) = fs::metadata(path) else {
            continue;
        };
        if meta.len() < 1024 {
            continue;
        }
        total_bytes += meta.len();
        if let Some(obj) = item.as_object_mut() {
            obj.insert("size".into(), meta.len().into());
            obj.insert(
                "src".into(),
                format!("http://127.0.0.1:{API_PORT}/api/cache_file?key={key}").into(),
            );
            obj.insert("cached".into(), true.into());
        }
        clean.push(item.clone());
        tracks.push(item);
    }
    write_cache_index(&clean);
    serde_json::json!({"ok":true,"tracks":tracks,"count":tracks.len(),"total_bytes":total_bytes})
        .to_string()
}

fn cache_save(body: &[u8]) -> String {
    let Ok(mut item) = serde_json::from_slice::<serde_json::Value>(body) else {
        return r#"{"ok":false,"error":"bad_json"}"#.into();
    };
    let key = sanitize_cache_key(item["key"].as_str().unwrap_or(""));
    let url = item["url"].as_str().unwrap_or("");
    if key.is_empty() || !(url.starts_with("https://") || url.starts_with("http://")) {
        return r#"{"ok":false,"error":"invalid_url_or_key"}"#.into();
    }
    let _lock = CACHE_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
    if fs::create_dir_all(cache_dir()).is_err() {
        return r#"{"ok":false,"error":"cache_unavailable"}"#.into();
    }
    let target = cache_dir().join(format!("{key}.mp3"));
    let temp = cache_dir().join(format!("{key}.mp3.part"));
    let size = match fs::metadata(&target) {
        Ok(m) if m.len() >= 1024 => m.len(),
        _ => {
            let user_agent = format!("MexPlayer-Android/{APP_VERSION}");
            let response = match ureq::get(url)
                .header("User-Agent", &user_agent)
                .call()
            {
                Ok(r) => r,
                Err(_) => return r#"{"ok":false,"error":"download_failed"}"#.into(),
            };
            let mut reader = response.into_body().into_reader();
            let Ok(mut file) = fs::File::create(&temp) else {
                return r#"{"ok":false,"error":"cache_unavailable"}"#.into();
            };
            let Ok(bytes) = std::io::copy(&mut reader, &mut file) else {
                let _ = fs::remove_file(&temp);
                return r#"{"ok":false,"error":"download_failed"}"#.into();
            };
            if bytes < 1024 {
                let _ = fs::remove_file(&temp);
                return r#"{"ok":false,"error":"empty_audio"}"#.into();
            }
            if fs::rename(&temp, &target).is_err() {
                let _ = fs::remove_file(&temp);
                return r#"{"ok":false,"error":"cache_write_failed"}"#.into();
            }
            bytes
        }
    };
    if let Some(obj) = item.as_object_mut() {
        obj.remove("url");
        obj.insert("cache_key".into(), key.clone().into());
        obj.insert("size".into(), size.into());
        obj.insert(
            "cached_at".into(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs()
                .into(),
        );
    }
    let mut entries = read_cache_index();
    entries.retain(|entry| sanitize_cache_key(entry["cache_key"].as_str().unwrap_or("")) != key);
    entries.insert(0, item);
    write_cache_index(&entries);
    serde_json::json!({"ok":true,"key":key,"size":size,"src":format!("http://127.0.0.1:{API_PORT}/api/cache_file?key={key}")}).to_string()
}

fn cache_delete(body: &[u8]) -> String {
    let key = serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v["key"].as_str().map(sanitize_cache_key))
        .unwrap_or_default();
    if key.is_empty() {
        return r#"{"ok":false,"error":"bad_key"}"#.into();
    }
    let _lock = CACHE_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
    let _ = fs::remove_file(cache_dir().join(format!("{key}.mp3")));
    let entries: Vec<_> = read_cache_index()
        .into_iter()
        .filter(|v| sanitize_cache_key(v["cache_key"].as_str().unwrap_or("")) != key)
        .collect();
    write_cache_index(&entries);
    r#"{"ok":true}"#.into()
}

fn cache_clear() -> String {
    let _lock = CACHE_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap();
    let _ = fs::remove_dir_all(cache_dir());
    let _ = fs::create_dir_all(cache_dir());
    write_cache_index(&[]);
    r#"{"ok":true}"#.into()
}

fn stream_cached_audio(
    stream: &mut TcpStream,
    raw_key: &str,
    range: Option<&str>,
) -> std::io::Result<()> {
    let key = sanitize_cache_key(raw_key);
    if key.is_empty() {
        return write_response(stream, 404, "text/plain", b"Bad cache key");
    }
    let mut file = match fs::File::open(cache_dir().join(format!("{key}.mp3"))) {
        Ok(f) => f,
        Err(_) => return write_response(stream, 404, "text/plain", b"Not cached"),
    };
    let total = file.metadata()?.len();
    if total == 0 {
        return write_response(stream, 404, "text/plain", b"Empty cache file");
    }
    let mut start = 0u64;
    let mut end = total - 1;
    let partial = if let Some(spec) = range.and_then(|v| v.strip_prefix("bytes=")) {
        let mut parts = spec.splitn(2, '-');
        start = parts.next().unwrap_or("").parse().unwrap_or(0);
        if let Some(value) = parts.next().filter(|s| !s.is_empty()) {
            end = value.parse().unwrap_or(end);
        }
        end = end.min(total - 1);
        if start > end {
            return write_response(stream, 416, "text/plain", b"Range not satisfiable");
        }
        true
    } else {
        false
    };
    let length = end - start + 1;
    file.seek(SeekFrom::Start(start))?;
    let (status, reason) = if partial {
        (206, "Partial Content")
    } else {
        (200, "OK")
    };
    write!(stream, "HTTP/1.1 {status} {reason}\r\nContent-Type: audio/mpeg\r\nAccept-Ranges: bytes\r\nContent-Length: {length}\r\n{}Access-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n", if partial { format!("Content-Range: bytes {start}-{end}/{total}\r\n") } else { String::new() })?;
    let mut remaining = length;
    let mut buffer = [0u8; 16 * 1024];
    while remaining > 0 {
        let chunk = buffer.len().min(remaining as usize);
        let read = file.read(&mut buffer[..chunk])?;
        if read == 0 {
            break;
        }
        stream.write_all(&buffer[..read])?;
        remaining -= read as u64;
    }
    stream.flush()
}

fn write_response(
    stream: &mut TcpStream,
    status: u16,
    mime: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        404 => "Not Found",
        503 => "Service Unavailable",
        _ => "Error",
    };
    write!(stream, "HTTP/1.1 {status} {reason}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: *\r\nConnection: close\r\n\r\n", body.len())?;
    stream.write_all(body)?;
    stream.flush()
}

#[cfg(target_os = "android")]
fn init_logging() {
    android_logger::init_once(
        android_logger::Config::default()
            .with_max_level(log::LevelFilter::Info)
            .with_tag("MexPlayer"),
    );
}

#[cfg(not(target_os = "android"))]
fn init_logging() {
    env_logger::init();
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn stop_unwind<F: FnOnce() -> T, T>(f: F) -> T {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("panic in mobile Rust app: {e:?}");
            std::process::abort()
        }
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn start_mobile() {
    stop_unwind(main);
}

#[no_mangle]
#[inline(never)]
#[cfg(any(target_os = "android", target_os = "ios"))]
pub extern "C" fn start_app() {
    #[cfg(target_os = "android")]
    {
        tao::android_binding!(
            com_mexplayer,
            mexplayer_android,
            Rust,
            wry::android_setup,
            start_mobile
        );
        wry::android_binding!(com_mexplayer, mexplayer_android);
    }
    #[cfg(target_os = "ios")]
    start_mobile();
}

pub fn main() {
    init_logging();
    start_api_server();
    let event_loop = EventLoop::new();
    let mut webview = None;
    let mut window = None;
    event_loop.run(move |event, target, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => {
                let win = build_window(target).expect("create Mex Player window");
                webview.replace(build_webview(&win).expect("create Mex Player webview"));
                window.replace(win);
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                webview.take();
                window.take();
                *control_flow = ControlFlow::Exit;
            }
            _ => (),
        }
    });
}

fn build_window(target: &EventLoopWindowTarget<()>) -> anyhow::Result<Window> {
    Ok(WindowBuilder::new()
        .with_title("Mex Player")
        .build(target)?)
}

fn build_webview(window: &Window) -> anyhow::Result<WebView> {
    let builder = WebViewBuilder::new()
        .with_url(&format!("http://127.0.0.1:{API_PORT}/rust-ui/"))
        .with_initialization_script(r#"
          if (window.MexAndroid && window.MexAndroid.configureStorage) window.MexAndroid.configureStorage();
          window.MexAndroid = window.MexAndroid || {
            getApiBaseUrl: () => 'http://127.0.0.1:37456',
            openVkLogin: () => { location.href = 'https://oauth.vk.com/authorize?client_id=6463690&scope=1073737727&redirect_uri=https://oauth.vk.com/blank.html&display=mobile&response_type=token&revoke=1'; },
            openExternalUrl: (url) => window.open(url, '_blank'),
            updatePlayback: () => {}, updatePlaybackFull: () => {},
            setSystemBarColor: () => {}, setShakeToSkip: () => {}, setKeepScreenOn: () => {},
            setHapticEnabled: () => {}, vibrateTick: () => {}, shareTrack: () => {},
            openBatterySettings: () => {}, getAndroidApiLevel: () => 37,
            setNativeEq: () => {}, downloadTrack: () => {}, installApkUpdate: () => {}
          };
          if (location.hash.includes('access_token=') && location.host !== '127.0.0.1:37456') {
            const p = new URLSearchParams(location.hash.slice(1));
            const token = p.get('access_token') || '';
            const id = p.get('user_id') || '';
            if (token) location.replace('http://127.0.0.1:37456/?vk_token=' + encodeURIComponent(token) + '&vk_user_id=' + encodeURIComponent(id));
          }
        "#)
        .with_devtools(false);
    #[cfg(any(
        target_os = "windows",
        target_os = "macos",
        target_os = "ios",
        target_os = "android"
    ))]
    let webview = builder.build(window)?;
    #[cfg(not(any(
        target_os = "windows",
        target_os = "macos",
        target_os = "ios",
        target_os = "android"
    )))]
    let webview = {
        use tao::platform::unix::WindowExtUnix;
        use wry::WebViewBuilderExtUnix;
        builder.build_gtk(
            window
                .default_vbox()
                .ok_or_else(|| anyhow::anyhow!("missing GTK container"))?,
        )?
    };
    Ok(webview)
}
