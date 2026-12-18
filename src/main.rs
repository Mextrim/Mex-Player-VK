#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod discord;
use discord::{
    new_wake_signal, notify_signal, start_discord_rpc_worker, DiscordActivityState,
    DiscordConfig, WakeSignal,
};

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop, EventLoopBuilder},
    window::WindowBuilder,
};
use wry::{WebContext, WebViewBuilder};
#[cfg(target_os = "windows")]
use wry::WebViewBuilderExtWindows;

include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));

#[cfg(windows)]
use std::os::windows::process::CommandExt;

fn hidden_command<S: AsRef<std::ffi::OsStr>>(program: S) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    cmd
}

#[derive(Debug, Deserialize)]
struct IpcMessage {
    action: String,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    cover: Option<String>,
    obs_cover: Option<String>,
    is_radio: Option<bool>,
    station_id: Option<String>,
    quality: Option<String>,
    duration: Option<f64>,
    current_time: Option<f64>,
    is_playing: Option<bool>,
    url: Option<String>,
    mini: Option<bool>,
    token: Option<String>,
    user_id: Option<String>,
    log: Option<String>,
    enabled: Option<bool>,
}

#[derive(Clone, Serialize, Deserialize, Default)]
struct CurrentTrackState {
    title: String,
    artist: String,
    album: String,
    cover: String,
    #[serde(default)]
    obs_cover: String,
    #[serde(default)]
    is_radio: bool,
    #[serde(default)]
    station_id: String,
    #[serde(default)]
    quality: String,
    duration: f64,
    current_time: f64,
    is_playing: bool,
}

#[derive(Clone, Serialize, Deserialize, Default, Debug)]
struct VkSession {
    pub token: String,
    pub user_id: Option<String>,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub full_name: Option<String>,
    pub photo_100: Option<String>,
    pub connected: bool,
    #[serde(default)]
    pub tracks: Vec<serde_json::Value>,
}

#[derive(Debug)]
enum UserEvent {
    Drag,
    Minimize,
    Maximize,
    Close,
    SetTitle(String),
    ToggleMini(bool),
    ScanLocalMusic,
    OpenUrl(String),
    OpenFolder(String),
    OpenVkLogin,
    SaveToken {
        raw_token: String,
        user_id: Option<String>,
    },
    DisconnectVk,
    FetchVkTracks,
    VkSessionUpdated,
    EvalScript(String),
    DiscordStatus(bool),
    ToggleDiscordRpc(bool),
}

#[derive(Serialize)]
struct LocalTrackInfo {
    name: String,
    title: String,
    artist: String,
    path: String,
}

fn log_msg(msg: &str) {
    let log_path = std::env::temp_dir().join("mexplayer.log");
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(f, "{}", msg);
    }
}

fn load_vk_session(app_dir: &Path) -> VkSession {
    let session_file = app_dir.join("vk_session.json");
    if let Ok(content) = fs::read_to_string(&session_file) {
        if let Ok(mut session) = serde_json::from_str::<VkSession>(&content) {
            if !session.token.is_empty() {
                session.connected = true;
            }
            return session;
        }
    }
    // Fallback: check vk_token.txt
    let token_file = app_dir.join("vk_token.txt");
    if let Ok(content) = fs::read_to_string(&token_file) {
        let token = content.trim().to_string();
        if !token.is_empty() {
            return VkSession {
                token,
                user_id: Some("37332237".to_string()),
                first_name: Some("Михаил".to_string()),
                last_name: Some("Горошкин".to_string()),
                full_name: Some("Михаил Горошкин".to_string()),
                photo_100: None,
                connected: true,
                tracks: Vec::new(),
            };
        }
    }
    VkSession::default()
}

fn save_vk_session(app_dir: &Path, session: &VkSession) {
    let session_file = app_dir.join("vk_session.json");
    if let Ok(json) = serde_json::to_string(session) {
        let _ = fs::write(session_file, json);
    }
    if !session.token.is_empty() {
        let token_file = app_dir.join("vk_token.txt");
        let _ = fs::write(token_file, &session.token);
    }
}

fn scan_music_directory() -> Vec<LocalTrackInfo> {
    let mut tracks = Vec::new();
    let home = std::env::var("USERPROFILE").unwrap_or_else(|_| "C:\\".to_string());
    let music_path = PathBuf::from(home).join("Music");

    if let Ok(entries) = fs::read_dir(music_path) {
        for entry in entries.flatten() {
            let path = entry.path();
            if let Some(ext) = path.extension() {
                let ext_str = ext.to_string_lossy().to_lowercase();
                if ext_str == "mp3" || ext_str == "wav" || ext_str == "flac" || ext_str == "ogg" || ext_str == "m4a" {
                    let file_name = path.file_stem().unwrap_or_default().to_string_lossy().to_string();
                    let mut artist = "Компьютер".to_string();
                    let mut title = file_name.clone();

                    if file_name.contains(" - ") {
                        let parts: Vec<&str> = file_name.splitn(2, " - ").collect();
                        if parts.len() == 2 {
                            artist = parts[0].trim().to_string();
                            title = parts[1].trim().to_string();
                        }
                    }

                    tracks.push(LocalTrackInfo {
                        name: file_name,
                        title,
                        artist,
                        path: path.to_string_lossy().to_string(),
                    });
                }
            }
        }
    }
    tracks
}

fn urlencoding_decode(s: &str) -> String {
    let mut raw = Vec::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    raw.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            raw.push(b' ');
            i += 1;
            continue;
        }
        raw.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&raw).into_owned()
}

struct ObsServerDeps {
    app_dir: PathBuf,
    state: Arc<RwLock<CurrentTrackState>>,
    port: u16,
    proxy: Option<tao::event_loop::EventLoopProxy<UserEvent>>,
    discord_state: Arc<RwLock<DiscordActivityState>>,
    discord_config: Arc<RwLock<DiscordConfig>>,
    discord_connected: Arc<std::sync::atomic::AtomicBool>,
    discord_signal: WakeSignal,
}

fn read_http_request(stream: &mut std::net::TcpStream) -> Option<String> {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(2)));
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut content_length: usize = 0;

    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if header_end.is_none() {
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let end = pos + 4;
                        header_end = Some(end);
                        let headers_str = String::from_utf8_lossy(&buf[..pos]);
                        for line in headers_str.lines() {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    content_length = v.trim().parse::<usize>().unwrap_or(0).min(1024 * 1024);
                                }
                            }
                        }
                    }
                }
                if let Some(end) = header_end {
                    if buf.len() >= end + content_length {
                        break;
                    }
                }
                if buf.len() >= 1024 * 1024 {
                    break;
                }
            }
            Err(_) => break,
        }
    }

    if buf.is_empty() {
        None
    } else {
        Some(String::from_utf8_lossy(&buf).into_owned())
    }
}

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const GITHUB_LATEST_RELEASE_API: &str = "https://api.github.com/repos/Mextrim/Mex-Player-VK/releases/latest";

fn parse_semver_parts(v: &str) -> Vec<u32> {
    v.trim()
        .trim_start_matches(['v', 'V'])
        .split('.')
        .map(|p| {
            p.chars()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>()
                .parse::<u32>()
                .unwrap_or(0)
        })
        .collect()
}

fn is_newer_version(current: &str, latest: &str) -> bool {
    let a = parse_semver_parts(current);
    let b = parse_semver_parts(latest);
    let len = a.len().max(b.len());
    for i in 0..len {
        let av = *a.get(i).unwrap_or(&0);
        let bv = *b.get(i).unwrap_or(&0);
        if bv > av {
            return true;
        }
        if bv < av {
            return false;
        }
    }
    false
}

fn check_github_update() -> serde_json::Value {
    let output = hidden_command("curl.exe")
        .args([
            "-sSL",
            "--ssl-no-revoke",
            "--connect-timeout",
            "6",
            "-m",
            "12",
            "-H",
            "Accept: application/vnd.github+json",
            "-H",
            &format!("User-Agent: MexPlayer/{}", APP_VERSION),
            GITHUB_LATEST_RELEASE_API,
        ])
        .output();

    let Ok(out) = output else {
        return serde_json::json!({
            "ok": false,
            "current_version": APP_VERSION,
            "error": "network"
        });
    };
    if !out.status.success() {
        return serde_json::json!({
            "ok": false,
            "current_version": APP_VERSION,
            "error": "network"
        });
    }

    let Ok(val) = serde_json::from_slice::<serde_json::Value>(&out.stdout) else {
        return serde_json::json!({
            "ok": false,
            "current_version": APP_VERSION,
            "error": "parse"
        });
    };

    let tag = val.get("tag_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    if tag.is_empty() {
        return serde_json::json!({
            "ok": true,
            "current_version": APP_VERSION,
            "latest_version": APP_VERSION,
            "has_update": false
        });
    }

    let latest = tag.trim_start_matches(['v', 'V']);
    let release_url = val
        .get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or("https://github.com/Mextrim/Mex-Player-VK/releases")
        .to_string();
    let notes = val
        .get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let mut download_url = String::new();
    if let Some(assets) = val.get("assets").and_then(|a| a.as_array()) {
        for asset in assets {
            let name = asset.get("name").and_then(|n| n.as_str()).unwrap_or("").to_ascii_lowercase();
            if name.ends_with(".exe") {
                if let Some(u) = asset.get("browser_download_url").and_then(|u| u.as_str()) {
                    download_url = u.to_string();
                    break;
                }
            }
        }
    }

    let has_update = is_newer_version(APP_VERSION, latest) && !download_url.is_empty();
    serde_json::json!({
        "ok": true,
        "platform": "windows",
        "current_version": APP_VERSION,
        "latest_version": latest,
        "has_update": has_update,
        "download_url": download_url,
        "release_url": release_url,
        "notes": notes
    })
}

fn install_windows_update(download_url: &str) -> Result<(), String> {
    if !download_url.starts_with("https://github.com/Mextrim/Mex-Player-VK/")
        && !download_url.starts_with("https://objects.githubusercontent.com/")
    {
        return Err("invalid_url".to_string());
    }

    let exe_path = std::env::current_exe().map_err(|_| "exe_path".to_string())?;
    let exe_dir = exe_path.parent().unwrap_or_else(|| Path::new("."));
    let new_exe = exe_dir.join("VKPlayer.new.exe");

    let status = hidden_command("curl.exe")
        .args([
            "-sSL",
            "--ssl-no-revoke",
            "--connect-timeout",
            "10",
            "-m",
            "180",
            "-o",
        ])
        .arg(&new_exe)
        .arg(download_url)
        .status()
        .map_err(|_| "download_failed".to_string())?;

    if !status.success() || !new_exe.exists() {
        let _ = fs::remove_file(&new_exe);
        return Err("download_failed".to_string());
    }

    let bytes = fs::read(&new_exe).map_err(|_| "read_failed".to_string())?;
    if bytes.len() < 100_000 || &bytes[0..2] != b"MZ" {
        let _ = fs::remove_file(&new_exe);
        return Err("invalid_binary".to_string());
    }

    let pid = std::process::id();
    let bat_path = std::env::temp_dir().join("mexplayer_update.cmd");
    let exe_str = exe_path.to_string_lossy();
    let new_str = new_exe.to_string_lossy();
    let bat_content = format!(
        "@echo off\r\nchcp 65001 >nul\r\ntimeout /t 1 /nobreak >nul\r\n:retry\r\ntaskkill /F /PID {} >nul 2>&1\r\nmove /Y \"{}\" \"{}\" >nul 2>&1\r\nif errorlevel 1 (\r\n  timeout /t 1 /nobreak >nul\r\n  goto retry\r\n)\r\nstart \"\" \"{}\"\r\ndel \"%~f0\" >nul 2>&1\r\n",
        pid, new_str, exe_str, exe_str
    );
    fs::write(&bat_path, bat_content).map_err(|_| "script_write".to_string())?;

    hidden_command("cmd.exe")
        .args(["/C"])
        .arg(&bat_path)
        .spawn()
        .map_err(|_| "spawn_failed".to_string())?;

    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_millis(350));
        std::process::exit(0);
    });

    Ok(())
}

fn configured_mp3_downloads_dir(app_dir: &Path) -> Option<PathBuf> {
    let setting = fs::read_to_string(app_dir.join("download_folder.txt")).ok()?;
    let path = PathBuf::from(setting.trim());
    if path.is_dir() { Some(path) } else { None }
}

fn default_mp3_downloads_dir(app_dir: &Path) -> PathBuf {
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let music_dir = PathBuf::from(&profile).join("Music").join("Mex Player");
        if fs::create_dir_all(&music_dir).is_ok() {
            return music_dir;
        }
        let dl_dir = PathBuf::from(&profile).join("Downloads").join("Mex Player");
        if fs::create_dir_all(&dl_dir).is_ok() {
            return dl_dir;
        }
    }
    let fallback = app_dir.join("downloads");
    let _ = fs::create_dir_all(&fallback);
    fallback
}

fn mp3_downloads_dir(app_dir: &Path) -> PathBuf {
    if let Some(dir) = configured_mp3_downloads_dir(app_dir) {
        if fs::create_dir_all(&dir).is_ok() {
            return dir;
        }
    }
    default_mp3_downloads_dir(app_dir)
}

fn download_folder_info(app_dir: &Path) -> serde_json::Value {
    let custom = configured_mp3_downloads_dir(app_dir).is_some();
    serde_json::json!({
        "ok": true,
        "path": mp3_downloads_dir(app_dir).to_string_lossy().to_string(),
        "is_custom": custom
    })
}

fn reset_mp3_downloads_dir(app_dir: &Path) -> Result<(), String> {
    let setting = app_dir.join("download_folder.txt");
    match fs::remove_file(setting) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("Не удалось сбросить папку загрузок".to_string()),
    }
}

fn select_mp3_downloads_dir(app_dir: &Path) -> Result<Option<PathBuf>, String> {
    #[cfg(target_os = "windows")]
    {
        const PICK_FOLDER_SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'Выберите папку для загруженной музыки'
$dialog.ShowNewFolderButton = $true
if (Test-Path -LiteralPath $env:MEXPLAYER_INITIAL_DOWNLOAD_DIR -PathType Container) {
  $dialog.SelectedPath = $env:MEXPLAYER_INITIAL_DOWNLOAD_DIR
}
$result = $dialog.ShowDialog()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  [Console]::Write($dialog.SelectedPath)
}
"#;
        let current_dir = mp3_downloads_dir(app_dir);
        let output = hidden_command("powershell.exe")
            .args(["-NoLogo", "-NoProfile", "-STA", "-Command", PICK_FOLDER_SCRIPT])
            .env("MEXPLAYER_INITIAL_DOWNLOAD_DIR", current_dir)
            .output()
            .map_err(|_| "Не удалось открыть выбор папки".to_string())?;
        if !output.status.success() {
            return Err("Не удалось открыть выбор папки".to_string());
        }
        let selected = String::from_utf8(output.stdout)
            .map_err(|_| "Не удалось прочитать выбранный путь".to_string())?;
        let selected = selected.trim();
        if selected.is_empty() {
            return Ok(None);
        }
        let path = PathBuf::from(selected);
        if !path.is_dir() {
            return Err("Выберите существующую папку".to_string());
        }
        fs::write(app_dir.join("download_folder.txt"), path.to_string_lossy().as_bytes())
            .map_err(|_| "Не удалось сохранить папку загрузок".to_string())?;
        Ok(Some(path))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app_dir;
        Err("Выбор папки доступен в версии для Windows".to_string())
    }
}

fn sanitize_mp3_filename(artist: &str, title: &str) -> String {
    let a = artist.trim();
    let t = title.trim();
    let raw = match (a.is_empty(), t.is_empty()) {
        (false, false) => format!("{} - {}", a, t),
        (true, false) => t.to_string(),
        (false, true) => a.to_string(),
        (true, true) => "MexPlayer_track".to_string(),
    };
    let mut cleaned: String = raw
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\r' | '\n' | '\t' => '_',
            _ if c.is_control() => '_',
            _ => c,
        })
        .collect();
    cleaned = cleaned.trim().trim_matches('.').trim().to_string();
    if cleaned.chars().count() > 120 {
        cleaned = cleaned.chars().take(120).collect::<String>().trim().to_string();
    }
    if cleaned.is_empty() {
        cleaned = "MexPlayer_track".to_string();
    }
    if !cleaned.to_lowercase().ends_with(".mp3") {
        cleaned.push_str(".mp3");
    }
    cleaned
}

fn sanitize_mp3_folder_name(name: &str) -> Option<String> {
    let mut cleaned: String = name
        .trim()
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            _ if c.is_control() => '_',
            _ => c,
        })
        .collect();
    cleaned = cleaned.trim().trim_matches('.').trim().to_string();
    if cleaned.chars().count() > 80 {
        cleaned = cleaned.chars().take(80).collect::<String>().trim().trim_matches('.').to_string();
    }
    if cleaned.is_empty() {
        return None;
    }
    let device_name = cleaned
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    let is_reserved = matches!(device_name.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (device_name.len() == 4
            && (device_name.starts_with("COM") || device_name.starts_with("LPT"))
            && device_name.as_bytes()[3].is_ascii_digit()
            && device_name.as_bytes()[3] != b'0');
    if is_reserved {
        cleaned.insert(0, '_');
    }
    Some(cleaned)
}

static MP3_DOWNLOAD_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
static MP3_DOWNLOAD_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn json_id_string(val: &serde_json::Value, key: &str) -> String {
    match val.get(key) {
        Some(serde_json::Value::String(s)) => s.trim().to_string(),
        Some(serde_json::Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn vk_refresh_audio_url(owner_id: &str, audio_id: &str, app_dir: &Path) -> Option<String> {
    let owner = owner_id.trim();
    let audio = audio_id.trim();
    if owner.is_empty() || audio.is_empty() {
        return None;
    }
    let session = load_vk_session(app_dir);
    let token = session.token.trim().to_string();
    if token.is_empty() {
        return None;
    }

    let audios = format!("{}_{}", owner, audio);
    if let Some(val) = vk_api_call("audio.getById", &[("audios", &audios)], &token) {
        if let Some(items) = val.get("response").and_then(|r| r.as_array()) {
            if let Some(fresh) = items
                .iter()
                .find_map(|item| item.get("url").and_then(|u| u.as_str()))
                .map(str::trim)
                .filter(|u| !u.is_empty())
            {
                log_msg("Refreshed VK track URL via audio.getById");
                return Some(fresh.to_string());
            }
        }
    }

    // Fallback: a fresh URL from the user's own library.
    if let Some(uid) = session.user_id.clone() {
        let params = [("count", "1000"), ("owner_id", uid.as_str())];
        if let Some(val) = vk_api_call("audio.get", &params, &token) {
            if let Some(items) = val
                .get("response")
                .and_then(|r| r.get("items"))
                .and_then(|i| i.as_array())
            {
                for item in items {
                    let item_owner = item.get("owner_id").map(|v| v.to_string()).unwrap_or_default();
                    let item_id = item.get("id").map(|v| v.to_string()).unwrap_or_default();
                    if item_owner == owner && item_id == audio {
                        if let Some(fresh) = item
                            .get("url")
                            .and_then(|u| u.as_str())
                            .map(str::trim)
                            .filter(|u| !u.is_empty())
                        {
                            log_msg("Refreshed VK track URL via audio.get");
                            return Some(fresh.to_string());
                        }
                    }
                }
            }
        }
    }

    None
}

fn download_mp3_track(
    url: &str,
    artist: &str,
    title: &str,
    owner_id: &str,
    audio_id: &str,
    collection_folder: &str,
    app_dir: &Path,
) -> serde_json::Value {
    let _download_guard = match MP3_DOWNLOAD_LOCK.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let base_dir = mp3_downloads_dir(app_dir);
    let dir = sanitize_mp3_folder_name(collection_folder)
        .map(|folder| base_dir.join(folder))
        .unwrap_or(base_dir);
    if let Err(error) = fs::create_dir_all(&dir) {
        return serde_json::json!({ "ok": false, "error": format!("Не удалось создать папку загрузки: {}", error) });
    }
    let filename = sanitize_mp3_filename(artist, title);
    let target = dir.join(&filename);
    let request_id = MP3_DOWNLOAD_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let part = dir.join(format!("{}.{}.{}.part", filename, std::process::id(), request_id));
    let can_refresh = !owner_id.trim().is_empty() && !audio_id.trim().is_empty();
    let mut u = url.trim().to_string();

    for attempt in 0..2 {
        let has_direct_url = u.starts_with("https://") || u.starts_with("http://");
        if !has_direct_url && can_refresh {
            if let Some(fresh) = vk_refresh_audio_url(owner_id, audio_id, app_dir) {
                u = fresh;
            }
        }
        if !u.starts_with("https://") && !u.starts_with("http://") {
            let error = if can_refresh {
                "Трек недоступен в VK. Возможно, он удалён или ограничен правообладателем."
            } else {
                "Нет прямой ссылки для скачивания MP3"
            };
            return serde_json::json!({ "ok": false, "error": error });
        }
        if u.to_lowercase().contains(".m3u8") {
            return serde_json::json!({ "ok": false, "error": "Этот трек доступен только в HLS-потоке (.m3u8)" });
        }

        let status = hidden_command("curl.exe")
            .args([
                "-sS",
                "-L",
                "-f",
                "--connect-timeout",
                "12",
                "--max-time",
                "180",
                "--retry",
                "1",
                "--retry-delay",
                "1",
                "-A",
                "Marusia/1.76.1 (Android 14; ru)",
                "-o",
                &part.to_string_lossy(),
                &u,
            ])
            .status();

        match status {
            Ok(st) if st.success() => {
                let size = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
                let mut invalid_file: Option<&str> = None;
                if size < 4096 {
                    invalid_file = Some("Скачанный файл пуст или повреждён");
                } else if let Ok(mut f) = fs::File::open(&part) {
                    let mut head = [0u8; 64];
                    if let Ok(n) = f.read(&mut head) {
                        let s = String::from_utf8_lossy(&head[..n]).to_lowercase();
                        if s.contains("#extm3u") || s.contains("<html") || s.contains("<!doctype") {
                            invalid_file = Some("Сервер вернул не MP3-файл (обновите аудиозаписи VK)");
                        }
                    }
                }

                if let Some(error) = invalid_file {
                    let _ = fs::remove_file(&part);
                    if attempt == 0 && can_refresh {
                        if let Some(fresh) = vk_refresh_audio_url(owner_id, audio_id, app_dir) {
                            u = fresh;
                            continue;
                        }
                    }
                    return serde_json::json!({ "ok": false, "error": error });
                }

                if target.exists() {
                    let _ = fs::remove_file(&target);
                }
                if let Err(e) = fs::rename(&part, &target) {
                    let _ = fs::copy(&part, &target);
                    let _ = fs::remove_file(&part);
                    if !target.exists() {
                        return serde_json::json!({ "ok": false, "error": format!("Ошибка сохранения: {}", e) });
                    }
                }
                return serde_json::json!({
                    "ok": true,
                    "filename": filename,
                    "path": target.to_string_lossy(),
                    "dir": dir.to_string_lossy(),
                    "size": size
                });
            }
            Ok(st) => {
                let _ = fs::remove_file(&part);
                let code = st.code().unwrap_or(-1);
                if attempt == 0 && can_refresh && code == 22 {
                    if let Some(fresh) = vk_refresh_audio_url(owner_id, audio_id, app_dir) {
                        u = fresh;
                        continue;
                    }
                }
                let error = match code {
                    22 => "Ссылка VK устарела или недоступна. Обновите список треков.".to_string(),
                    28 => "Истекло время ожидания. Проверьте сеть и повторите.".to_string(),
                    6 | 7 | 35 => "Не удалось подключиться к серверу VK. Проверьте сеть.".to_string(),
                    _ => format!("Ошибка загрузки (код {})", code),
                };
                return serde_json::json!({ "ok": false, "error": error });
            }
            Err(e) => {
                let _ = fs::remove_file(&part);
                return serde_json::json!({ "ok": false, "error": format!("Не удалось запустить загрузчик: {}", e) });
            }
        }
    }

    let _ = fs::remove_file(&part);
    serde_json::json!({ "ok": false, "error": "Не удалось скачать MP3. Обновите список треков и повторите." })
}

fn proxy_audio_stream(stream: &mut std::net::TcpStream, target_url: &str, range_header: Option<&str>) {
    let u = target_url.trim();
    if !u.starts_with("https://") && !u.starts_with("http://") {
        send_http_response(stream, "text/plain; charset=utf-8", b"Bad URL");
        return;
    }

    let mut cmd = hidden_command("curl.exe");
    cmd.args([
        "-sS",
        "-L",
        "--no-buffer",
        "-i",
        "--connect-timeout",
        "12",
        "-A",
        "Marusia/1.76.1 (Android 14; ru)",
    ]);
    if let Some(rng) = range_header {
        if !rng.trim().is_empty() {
            cmd.args(["-H", &format!("Range: {}", rng.trim())]);
        }
    }
    cmd.arg(u);
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::null());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => {
            send_http_response(stream, "text/plain; charset=utf-8", b"Proxy spawn failed");
            return;
        }
    };

    if let Some(mut stdout) = child.stdout.take() {
        let mut header_buf: Vec<u8> = Vec::with_capacity(4096);
        let mut tmp = [0u8; 4096];
        let mut status_code: u16 = 200;
        let mut content_type = "audio/mpeg".to_string();
        let mut content_length: Option<String> = None;
        let mut content_range: Option<String> = None;
        let mut leftover: Vec<u8> = Vec::new();

        // Parse final HTTP response headers (skipping 3xx redirect blocks from curl -L -i)
        'hdr_loop: loop {
            match stdout.read(&mut tmp) {
                Ok(0) => break,
                Ok(n) => {
                    header_buf.extend_from_slice(&tmp[..n]);
                    loop {
                        let sep_pos = header_buf
                            .windows(4)
                            .position(|w| w == b"\r\n\r\n");
                        let Some(pos) = sep_pos else {
                            if header_buf.len() > 65536 {
                                break 'hdr_loop;
                            }
                            break;
                        };
                        let block = String::from_utf8_lossy(&header_buf[..pos]).into_owned();
                        let rest = header_buf[pos + 4..].to_vec();
                        header_buf = rest;

                        let first_line = block.lines().next().unwrap_or("");
                        let code = first_line
                            .split_whitespace()
                            .nth(1)
                            .and_then(|s| s.parse::<u16>().ok())
                            .unwrap_or(200);

                        if (300..400).contains(&code) || code == 100 {
                            continue;
                        }

                        status_code = code;
                        content_type = "audio/mpeg".to_string();
                        content_length = None;
                        content_range = None;
                        for line in block.lines().skip(1) {
                            if let Some((k, v)) = line.split_once(':') {
                                let kl = k.trim().to_ascii_lowercase();
                                let vv = v.trim();
                                if kl == "content-type" && !vv.is_empty() {
                                    content_type = vv.to_string();
                                } else if kl == "content-length" && !vv.is_empty() {
                                    content_length = Some(vv.to_string());
                                } else if kl == "content-range" && !vv.is_empty() {
                                    content_range = Some(vv.to_string());
                                }
                            }
                        }
                        leftover = header_buf;
                        break 'hdr_loop;
                    }
                }
                Err(_) => break,
            }
        }

        let status_text = match status_code {
            206 => "Partial Content",
            404 => "Not Found",
            403 => "Forbidden",
            _ => "OK",
        };
        let mut resp_hdr = format!(
            "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nConnection: close\r\n",
            status_code, status_text, content_type
        );
        if let Some(ref cl) = content_length {
            resp_hdr.push_str(&format!("Content-Length: {}\r\n", cl));
        }
        if let Some(ref cr) = content_range {
            resp_hdr.push_str(&format!("Content-Range: {}\r\n", cr));
        }
        resp_hdr.push_str("\r\n");

        if stream.write_all(resp_hdr.as_bytes()).is_ok() {
            let mut ok = true;
            if !leftover.is_empty() && stream.write_all(&leftover).is_err() {
                ok = false;
            }
            if ok {
                let mut chunk = [0u8; 16384];
                while let Ok(n) = stdout.read(&mut chunk) {
                    if n == 0 {
                        break;
                    }
                    if stream.write_all(&chunk[..n]).is_err() {
                        break;
                    }
                }
            }
            let _ = stream.flush();
        }
    }

    let _ = child.kill();
    let _ = child.wait();
}

fn send_http_response(stream: &mut std::net::TcpStream, content_type: &str, body: &[u8]) {
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nCache-Control: no-store, no-cache, must-revalidate\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        content_type,
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn send_http_cached(stream: &mut std::net::TcpStream, content_type: &str, body: &[u8]) {
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nCache-Control: public, max-age=3600\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        content_type,
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn tvoefm_radio_metadata() -> serde_json::Value {
    let response = ureq::get("https://tvoefm.fun/stream")
        .header("Icy-MetaData", "1")
        .header("User-Agent", "MexPlayer/1.9.9")
        .call();
    let Ok(response) = response else {
        return serde_json::json!({"ok": false, "error": "stream_unavailable"});
    };
    let Some(interval) = response
        .headers()
        .get("icy-metaint")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        .filter(|value| (1..=1_000_000).contains(value))
    else {
        return serde_json::json!({"ok": false, "error": "metadata_unavailable"});
    };

    let mut reader = response.into_body().into_reader();
    let mut audio = vec![0u8; interval];
    if reader.read_exact(&mut audio).is_err() {
        return serde_json::json!({"ok": false, "error": "stream_incomplete"});
    }
    let mut length = [0u8; 1];
    if reader.read_exact(&mut length).is_err() || length[0] == 0 {
        return serde_json::json!({"ok": false, "error": "metadata_empty"});
    }
    let metadata_len = length[0] as usize * 16;
    let mut metadata = vec![0u8; metadata_len];
    if reader.read_exact(&mut metadata).is_err() {
        return serde_json::json!({"ok": false, "error": "metadata_incomplete"});
    }

    let metadata = String::from_utf8_lossy(&metadata);
    let Some(start) = metadata.find("StreamTitle=") else {
        return serde_json::json!({"ok": false, "error": "title_missing"});
    };
    let value_start = start + "StreamTitle=".len();
    let Some(quote) = metadata.as_bytes().get(value_start).copied() else {
        return serde_json::json!({"ok": false, "error": "title_missing"});
    };
    let value_start = value_start + 1;
    let Some(value_end) = metadata.as_bytes()[value_start..]
        .iter()
        .position(|byte| *byte == quote)
        .map(|offset| value_start + offset)
    else {
        return serde_json::json!({"ok": false, "error": "title_invalid"});
    };
    let raw = metadata[value_start..value_end]
        .trim_matches('\0')
        .trim()
        .to_owned();
    if raw.is_empty() {
        return serde_json::json!({"ok": false, "error": "title_empty"});
    }
    let (artist, title) = raw
        .split_once(" - ")
        .map(|(artist, title)| (artist.trim(), title.trim()))
        .unwrap_or(("", raw.as_str()));
    serde_json::json!({"ok": true, "station_id": "tvoefm", "artist": artist, "title": title, "raw": raw})
}

fn send_json_ok(stream: &mut std::net::TcpStream) {
    send_http_response(stream, "application/json; charset=utf-8", br#"{"status":"ok"}"#);
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn vk_api_call_with_uas(
    method: &str,
    params: &[(&str, &str)],
    token: &str,
    uas: &[&str],
) -> Option<serde_json::Value> {
    if token.trim().is_empty() {
        return None;
    }
    let mut query = format!("v=5.131&access_token={}", percent_encode(token.trim()));
    for (k, v) in params {
        query.push('&');
        query.push_str(&percent_encode(k));
        query.push('=');
        query.push_str(&percent_encode(v));
    }

    let api_hosts = ["https://api.vk.com", "https://api.vk.ru"];
    for host in api_hosts {
        let url = format!("{}/method/{}?{}", host, method, query);
        let mut host_had_transport_failure = false;

        for ua in uas {
            match hidden_command("curl.exe")
                .args([
                    "-s",
                    "--compressed",
                    "--ssl-no-revoke",
                    "--connect-timeout",
                    "5",
                    "-m",
                    "25",
                    "-H",
                    &format!("User-Agent: {}", ua),
                    &url,
                ])
                .output()
            {
                Ok(out) => {
                    if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                        if let Some(err) = val.get("error") {
                            let code = err.get("error_code").and_then(|c| c.as_i64()).unwrap_or(0);
                            if code == 5 || code == 15 {
                                return Some(val);
                            }
                            if code == 6 || code == 9 || code == 10 {
                                std::thread::sleep(std::time::Duration::from_millis(350));
                            }
                            continue;
                        }
                        return Some(val);
                    } else {
                        log_msg(&format!("VK {} via {} invalid JSON ({} bytes)", method, host, out.stdout.len()));
                        host_had_transport_failure = true;
                        break;
                    }
                }
                Err(e) => {
                    log_msg(&format!("VK {} curl error on {}: {:?}", method, host, e));
                    host_had_transport_failure = true;
                    break;
                }
            }
        }

        if !host_had_transport_failure {
            // Host reachable; method returned error across all User-Agents
            break;
        }
    }
    None
}

fn vk_api_call(method: &str, params: &[(&str, &str)], token: &str) -> Option<serde_json::Value> {
    let uas = [
        "Marusia/1.76.1 (Android 14; ru)",
        "KateMobileAndroid/108-542 (Android 13; SDK 33; arm64-v8a; ru)",
    ];
    vk_api_call_with_uas(method, params, token, &uas)
}

fn compact_vk_tracks(items: &[serde_json::Value]) -> Vec<serde_json::Value> {
    items
        .iter()
        .filter(|it| {
            it.get("url")
                .and_then(|u| u.as_str())
                .map(|s| !s.is_empty())
                .unwrap_or(false)
        })
        .map(|it| {
            let cover = it
                .get("album")
                .and_then(|a| a.get("thumb"))
                .and_then(|th| th.get("photo_300").or_else(|| th.get("photo_68")))
                .and_then(|p| p.as_str())
                .unwrap_or("");
            let album_title = it
                .get("album")
                .and_then(|a| a.get("title"))
                .and_then(|t| t.as_str())
                .unwrap_or("VK Музыка");
            serde_json::json!({
                "id": it.get("id"),
                "owner_id": it.get("owner_id"),
                "artist": it.get("artist"),
                "title": it.get("title"),
                "duration": it.get("duration"),
                "url": it.get("url"),
                "album": album_title,
                "cover": cover,
            })
        })
        .collect()
}

fn fetch_vk_playlist_tracks(
    token: &str,
    owner_id: &str,
    album_id: &str,
    access_key: &str,
    fallback_search: &str,
    count: &str,
) -> Result<Vec<serde_json::Value>, String> {
    let max_tracks = count.parse::<usize>().unwrap_or(100).clamp(1, 5000);
    match fetch_vk_playlist_track_pages(token, owner_id, album_id, access_key, max_tracks) {
        Ok(tracks) => return Ok(tracks),
        Err(error) if error == "auth_required" => return Err(error),
        _ => {}
    }

    // Fallback: discover current playlist ID / access_key via audio.searchPlaylists
    if !fallback_search.is_empty() {
        if let Some(sp) = vk_api_call(
            "audio.searchPlaylists",
            &[("q", fallback_search), ("count", "10")],
            token,
        ) {
            if let Some(pls) = sp
                .get("response")
                .and_then(|r| r.get("items"))
                .and_then(|i| i.as_array())
            {
                if let Some(pl) = pls
                    .iter()
                    .find(|p| p.get("owner_id").and_then(|o| o.as_i64()) == Some(-147845620))
                    .or_else(|| pls.first())
                {
                    let oid = pl
                        .get("owner_id")
                        .and_then(|v| v.as_i64())
                        .map(|v| v.to_string())
                        .unwrap_or_default();
                    let pid = pl
                        .get("id")
                        .and_then(|v| v.as_i64())
                        .map(|v| v.to_string())
                        .unwrap_or_default();
                    let akey = pl
                        .get("access_key")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if !oid.is_empty() && !pid.is_empty() {
                        if let Ok(tracks) = fetch_vk_playlist_track_pages(
                            token,
                            &oid,
                            &pid,
                            akey,
                            max_tracks,
                        ) {
                            if !tracks.is_empty() {
                                return Ok(tracks);
                            }
                        }
                    }
                }
            }
        }
    }

    // Last fallback: audio.getPopular
    if let Some(pop) = vk_api_call("audio.getPopular", &[("count", count), ("only_eng", "0")], token)
    {
        if let Some(items) = pop.get("response").and_then(|r| r.as_array()) {
            let tracks = compact_vk_tracks(items);
            if !tracks.is_empty() {
                return Ok(tracks);
            }
        }
    }
    Err("empty".to_string())
}

fn fetch_vk_playlist_track_pages(
    token: &str,
    owner_id: &str,
    album_id: &str,
    access_key: &str,
    max_tracks: usize,
) -> Result<Vec<serde_json::Value>, String> {
    const PAGE_SIZE: usize = 100;
    let max_tracks = max_tracks.clamp(1, 5000);
    let mut tracks = Vec::new();
    let mut offset = 0usize;
    let mut total_count = None;

    while offset < max_tracks {
        let page_count = PAGE_SIZE.min(max_tracks - offset);
        let count_param = page_count.to_string();
        let offset_param = offset.to_string();
        let mut params: Vec<(&str, &str)> = vec![
            ("count", count_param.as_str()),
            ("offset", offset_param.as_str()),
        ];
        if !owner_id.is_empty() {
            params.push(("owner_id", owner_id));
        }
        if !album_id.is_empty() {
            params.push(("album_id", album_id));
        }
        if !access_key.is_empty() {
            params.push(("access_key", access_key));
        }

        let Some(value) = vk_api_call("audio.get", &params, token) else {
            return if tracks.is_empty() { Err("network".to_string()) } else { Ok(tracks) };
        };
        if let Some(error) = value.get("error") {
            let code = error.get("error_code").and_then(|c| c.as_i64()).unwrap_or(0);
            if code == 5 || code == 15 {
                return Err("auth_required".to_string());
            }
            return if tracks.is_empty() { Err("vk_error".to_string()) } else { Ok(tracks) };
        }

        let response = value.get("response").unwrap_or(&value);
        if total_count.is_none() {
            total_count = response.get("count").and_then(|c| c.as_u64()).map(|n| n as usize);
        }
        let Some(items) = response.get("items").and_then(|items| items.as_array()) else {
            break;
        };
        if items.is_empty() {
            break;
        }
        let received = items.len();
        tracks.extend(compact_vk_tracks(items));
        offset += received;
        if total_count.map(|total| offset >= total).unwrap_or(false) || received < page_count {
            break;
        }
    }

    if tracks.is_empty() { Err("empty".to_string()) } else { Ok(tracks) }
}

fn start_obs_server(deps: ObsServerDeps) {
    let port = deps.port;
    let ctx = Arc::new(deps);

    fn spawn_accept_loop(listener: TcpListener, ctx_ref: Arc<ObsServerDeps>) {
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let app_dir_clone = ctx_ref.app_dir.clone();
                let state_clone = ctx_ref.state.clone();
                let proxy_clone = ctx_ref.proxy.clone();
                let discord_clone = ctx_ref.discord_state.clone();
                let discord_config_clone = ctx_ref.discord_config.clone();
                let discord_connected_clone = ctx_ref.discord_connected.clone();
                let discord_sig_clone = ctx_ref.discord_signal.clone();
                std::thread::spawn(move || {
                    if let Some(request) = read_http_request(&mut stream) {
                    let first_line = request.lines().next().unwrap_or("");
                    let parts: Vec<&str> = first_line.split_whitespace().collect();
                    let method = if !parts.is_empty() { parts[0] } else { "GET" };
                    let path = if parts.len() > 1 { parts[1] } else { "/" };
                    let clean_path = path.split('?').next().unwrap_or(path);

                    if method == "OPTIONS" {
                        let response = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: *\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(response.as_bytes());
                        let _ = stream.flush();
                    } else if clean_path == "/" || clean_path == "/index.html" {
                        let raw_html = get_embedded_asset("/index.html")
                            .map(|(_, b)| String::from_utf8_lossy(b).into_owned())
                            .unwrap_or_default();
                        let mut session = load_vk_session(&app_dir_clone);
                        session.tracks.clear();
                        let session_json = serde_json::to_string(&session).unwrap_or_else(|_| "{}".to_string());
                        let session_script = format!("<script>window.__SAVED_SESSION__ = {};</script>", session_json);
                        let rendered = raw_html.replace("</head>", &format!("{}\n</head>", session_script));
                        send_http_response(&mut stream, "text/html; charset=utf-8", rendered.as_bytes());
                    } else if clean_path == "/widget" || clean_path == "/obs_widget.html" {
                        if let Some((mime, bytes)) = get_embedded_asset("/obs_widget.html") {
                            send_http_response(&mut stream, mime, bytes);
                        } else {
                            send_http_response(&mut stream, "text/html; charset=utf-8", b"");
                        }
                    } else if let Some((mime, bytes)) = get_embedded_asset(clean_path) {
                        if clean_path.ends_with(".js") || clean_path.ends_with(".css") || clean_path.ends_with(".html") {
                            send_http_response(&mut stream, mime, bytes);
                        } else {
                            send_http_cached(&mut stream, mime, bytes);
                        }
                    } else if path.starts_with("/api/control") {
                        if let Some(ref p) = proxy_clone {
                            if path.contains("play_radio") {
                                let _ = p.send_event(UserEvent::EvalScript("if (typeof radioStations !== 'undefined' && radioStations.length > 0) { playTrack(radioStations[0], radioStations); }".to_string()));
                            } else if path.contains("play_track") {
                                let _ = p.send_event(UserEvent::EvalScript("if (typeof vkChartTracks !== 'undefined' && vkChartTracks.length > 0) { playTrack(vkChartTracks[0], vkChartTracks); }".to_string()));
                            } else if path.contains("toggle_play") {
                                let _ = p.send_event(UserEvent::EvalScript("togglePlay();".to_string()));
                            }
                        }
                        send_json_ok(&mut stream);
                    } else if path.starts_with("/api/health") {
                        send_http_response(
                            &mut stream,
                            "application/json; charset=utf-8",
                            br#"{"ok":true,"version":3,"features":["vk_search","vk_charts","vk_add","audio_proxy","mp3_download"]}"#,
                        );
                    } else if path.starts_with("/api/radio_metadata") {
                        let body = serde_json::to_vec(&tvoefm_radio_metadata()).unwrap_or_default();
                        send_http_response(&mut stream, "application/json; charset=utf-8", &body);
                    } else if path.starts_with("/api/current") {
                        let track_json = {
                            let lock = state_clone.read().unwrap();
                            serde_json::to_string(&*lock).unwrap_or_else(|_| "{}".to_string())
                        };
                        send_http_response(&mut stream, "application/json; charset=utf-8", track_json.as_bytes());
                    } else if path.starts_with("/api/radio_batch") {
                        send_http_response(&mut stream, "application/json; charset=utf-8", b"{}");
                    } else if path.starts_with("/api/radio_now") {
                        send_http_response(
                            &mut stream,
                            "application/json; charset=utf-8",
                            br#"{"seq":0,"station_id":"","station_title":"","artist":"","title":"","cover":null}"#,
                        );
                    } else if path.starts_with("/api/set_track") {
                        let body_str = if let Some(idx) = request.find("\r\n\r\n") {
                            &request[idx + 4..]
                        } else {
                            ""
                        };
                        if let Ok(val) = serde_json::from_str::<serde_json::Value>(body_str.trim()) {
                            let title = val.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            let artist = val.get("artist").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            let album = val.get("album").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            let cover = val.get("cover").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            let obs_cover = val.get("obs_cover").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            let is_radio = val.get("is_radio").and_then(|v| v.as_bool()).unwrap_or(false);
                            let station_id = val.get("station_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            let quality = val.get("quality").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            let duration = val.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0);
                            let current_time = val.get("current_time").and_then(|v| v.as_f64()).unwrap_or(0.0);
                            let is_playing = val.get("is_playing").and_then(|v| v.as_bool()).unwrap_or(false);

                            {
                                let mut lock = state_clone.write().unwrap();
                                lock.title = title.clone();
                                lock.artist = artist.clone();
                                lock.album = album.clone();
                                lock.cover = cover.clone();
                                lock.obs_cover = obs_cover;
                                lock.is_radio = is_radio || (duration == 0.0 && !title.is_empty());
                                lock.station_id = station_id;
                                lock.quality = quality;
                                lock.duration = duration;
                                lock.current_time = current_time;
                                lock.is_playing = is_playing;
                            }

                            {
                                let mut d_lock = discord_clone.write().unwrap();
                                d_lock.title = title.clone();
                                d_lock.artist = artist.clone();
                                d_lock.album = album.clone();
                                d_lock.cover = cover.clone();
                                d_lock.duration = duration;
                                d_lock.current_time = current_time;
                                d_lock.is_playing = is_playing;
                            }
                            notify_signal(&discord_sig_clone);

                            let txt_content = if title.is_empty() {
                                "Mex Player".to_string()
                            } else if duration == 0.0 {
                                if is_playing {
                                    format!("🔴 [В ЭФИРЕ] {}", title)
                                } else {
                                    format!("[Пауза] 🔴 [В ЭФИРЕ] {}", title)
                                }
                            } else if is_playing {
                                format!("{} — {}", artist, title)
                            } else {
                                format!("[Пауза] {} — {}", artist, title)
                            };
                            let _ = fs::write(app_dir_clone.join("current_track.txt"), txt_content);
                        }
                        send_json_ok(&mut stream);
                    } else if path.starts_with("/api/discord/toggle") && method == "POST" {
                        let body_str = if let Some(idx) = request.find("\r\n\r\n") { &request[idx + 4..] } else { "" };
                        if let Ok(val) = serde_json::from_str::<serde_json::Value>(body_str.trim()) {
                            if let Some(en) = val.get("enabled").and_then(|v| v.as_bool()) {
                                if let Ok(mut lock) = discord_config_clone.write() {
                                    lock.enabled = en;
                                    let _ = fs::write(app_dir_clone.join("discord_config.json"), serde_json::to_string_pretty(&*lock).unwrap_or_default());
                                }
                                notify_signal(&discord_sig_clone);
                            }
                        }
                        send_json_ok(&mut stream);
                    } else if path.starts_with("/api/discord") {
                        let enabled = {
                            let conf = discord_config_clone.read().unwrap();
                            conf.enabled
                        };
                        let connected = discord_connected_clone.load(std::sync::atomic::Ordering::Relaxed);
                        let payload = serde_json::json!({
                            "connected": connected,
                            "enabled": enabled
                        });
                        let body = serde_json::to_string(&payload).unwrap_or_default();
                        send_http_response(&mut stream, "application/json; charset=utf-8", body.as_bytes());
                    } else if path.starts_with("/api/start_radio_metadata") || path.starts_with("/api/stop_radio_metadata") {
                        send_json_ok(&mut stream);
                    } else if path.starts_with("/api/log") {
                        let body_str = if let Some(idx) = request.find("\r\n\r\n") {
                            &request[idx + 4..]
                        } else {
                            ""
                        };
                        log_msg(&format!("[APP LOG] {}", body_str.trim()));
                        send_json_ok(&mut stream);
                    } else if path.starts_with("/api/audio_proxy") {
                        let qs = path.split('?').nth(1).unwrap_or("");
                        let target_url = qs
                            .split('&')
                            .find_map(|kv| kv.strip_prefix("url="))
                            .map(urlencoding_decode)
                            .unwrap_or_default();
                        let range_hdr = request.lines().find_map(|line| {
                            let (k, v) = line.split_once(':')?;
                            if k.trim().eq_ignore_ascii_case("range") {
                                Some(v.trim().to_string())
                            } else {
                                None
                            }
                        });
                        proxy_audio_stream(&mut stream, &target_url, range_hdr.as_deref());
                    } else if path.starts_with("/api/download_mp3") && method == "POST" {
                        let body_str = if let Some(idx) = request.find("\r\n\r\n") { &request[idx + 4..] } else { "" };
                        let payload = if let Ok(val) = serde_json::from_str::<serde_json::Value>(body_str.trim()) {
                            let url = val.get("url").and_then(|v| v.as_str()).unwrap_or("");
                            let artist = val.get("artist").and_then(|v| v.as_str()).unwrap_or("");
                            let title = val.get("title").and_then(|v| v.as_str()).unwrap_or("");
                            let owner_id = json_id_string(&val, "owner_id");
                            let mut audio_id = json_id_string(&val, "id");
                            let collection_folder = val.get("collection_folder").and_then(|v| v.as_str()).unwrap_or("");
                            if audio_id.is_empty() {
                                audio_id = json_id_string(&val, "audio_id");
                            }
                            download_mp3_track(url, artist, title, &owner_id, &audio_id, collection_folder, &app_dir_clone)
                        } else {
                            serde_json::json!({ "ok": false, "error": "Некорректный запрос" })
                        };
                        let body = serde_json::to_string(&payload).unwrap_or_default();
                        send_http_response(&mut stream, "application/json; charset=utf-8", body.as_bytes());
                    } else if path.starts_with("/api/download_folder") && method == "GET" {
                        let body = serde_json::to_string(&download_folder_info(&app_dir_clone)).unwrap_or_default();
                        send_http_response(&mut stream, "application/json; charset=utf-8", body.as_bytes());
                    } else if path.starts_with("/api/select_download_folder") && method == "POST" {
                        let payload = match select_mp3_downloads_dir(&app_dir_clone) {
                            Ok(Some(path)) => serde_json::json!({"ok":true,"path":path.to_string_lossy()}),
                            Ok(None) => {
                                let mut info = download_folder_info(&app_dir_clone);
                                info["cancelled"] = serde_json::Value::Bool(true);
                                info
                            }
                            Err(error) => serde_json::json!({"ok":false,"error":error}),
                        };
                        let body = serde_json::to_string(&payload).unwrap_or_default();
                        send_http_response(&mut stream, "application/json; charset=utf-8", body.as_bytes());
                    } else if path.starts_with("/api/reset_download_folder") && method == "POST" {
                        let payload = match reset_mp3_downloads_dir(&app_dir_clone) {
                            Ok(()) => download_folder_info(&app_dir_clone),
                            Err(error) => serde_json::json!({"ok":false,"error":error}),
                        };
                        let body = serde_json::to_string(&payload).unwrap_or_default();
                        send_http_response(&mut stream, "application/json; charset=utf-8", body.as_bytes());
                    } else if path.starts_with("/api/open_downloads_dir") {
                        let dir = mp3_downloads_dir(&app_dir_clone);
                        let _ = hidden_command("explorer.exe").arg(&dir).spawn();
                        send_json_ok(&mut stream);
                    } else if path.starts_with("/api/open_folder") {
                        let _ = hidden_command("explorer.exe").arg(&app_dir_clone).spawn();
                        send_json_ok(&mut stream);
                    } else if path.starts_with("/api/open_url") {
                        if let Some(pos) = path.find("url=") {
                            let u = &path[pos + 4..];
                            let decoded = urlencoding_decode(u);
                            let _ = hidden_command("cmd.exe").args(["/c", "start", "", &decoded]).spawn();
                        }
                        send_json_ok(&mut stream);
                    } else if path.starts_with("/api/session") {
                        let session_file = app_dir_clone.join("vk_session.json");
                        let content = fs::read_to_string(&session_file).unwrap_or_else(|_| "{}".to_string());
                        send_http_response(&mut stream, "application/json; charset=utf-8", content.as_bytes());
                    } else if path.starts_with("/api/save_token") && method == "POST" {
                        let body_str = if let Some(idx) = request.find("\r\n\r\n") { &request[idx + 4..] } else { "" };
                        if let Ok(val) = serde_json::from_str::<serde_json::Value>(body_str.trim()) {
                            let raw_token = val.get("token").and_then(|v| v.as_str()).unwrap_or("");
                            let user_id = val.get("user_id").and_then(|v| v.as_str());

                            let mut clean = raw_token.trim().to_string();
                            let mut user_id_opt = user_id.map(|s| s.to_string());
                            if clean.contains("user_id=") {
                                if let Some(pos) = clean.find("user_id=") {
                                    let rest = &clean[pos + 8..];
                                    let uid = rest.split('&').next().unwrap_or(rest).to_string();
                                    if !uid.is_empty() {
                                        user_id_opt = Some(uid);
                                    }
                                }
                            }
                            if clean.contains("access_token=") {
                                if let Some(pos) = clean.find("access_token=") {
                                    let rest = &clean[pos + 13..];
                                    clean = rest.split('&').next().unwrap_or(rest).to_string();
                                }
                            }

                            if !clean.is_empty() {
                                let mut session = load_vk_session(&app_dir_clone);
                                session.token = clean;
                                session.connected = true;
                                if let Some(uid) = user_id_opt {
                                    session.user_id = Some(uid);
                                }
                                save_vk_session(&app_dir_clone, &session);
                                if let Some(ref p) = proxy_clone {
                                    fetch_vk_full_data(app_dir_clone.clone(), session, p.clone());
                                }
                            }
                        }
                        send_json_ok(&mut stream);
                    } else if path.starts_with("/api/disconnect_vk") && method == "POST" {
                        let _ = fs::remove_file(app_dir_clone.join("vk_session.json"));
                        let _ = fs::write(app_dir_clone.join("vk_token.txt"), "");
                        send_json_ok(&mut stream);
                    } else if path.starts_with("/api/fetch_vk_tracks") && method == "POST" {
                        let session = load_vk_session(&app_dir_clone);
                        if session.connected && !session.token.is_empty() {
                            if let Some(ref p) = proxy_clone {
                                fetch_vk_full_data(app_dir_clone.clone(), session, p.clone());
                            }
                        }
                        send_json_ok(&mut stream);
                    } else if path.starts_with("/api/vk_playlists") {
                        let session = load_vk_session(&app_dir_clone);
                        if !session.connected || session.token.trim().is_empty() {
                            let body = br#"{"ok":false,"error":"auth_required","playlists":[]}"#;
                            send_http_response(&mut stream, "application/json; charset=utf-8", body);
                        } else {
                            let mut uid = session.user_id.clone().unwrap_or_default();
                            if uid.is_empty() {
                                if let Some(u_val) = vk_api_call("users.get", &[], &session.token) {
                                    if let Some(id_num) = u_val.get("response").and_then(|r| r.as_array()).and_then(|a| a.first()).and_then(|u| u.get("id")).and_then(|v| v.as_i64()) {
                                        uid = id_num.to_string();
                                    }
                                }
                            }
                            let mut params: Vec<(&str, &str)> = vec![("count", "50"), ("extended", "1")];
                            if !uid.is_empty() {
                                params.push(("owner_id", &uid));
                            }
                            let mut playlists_out: Vec<serde_json::Value> = Vec::new();
                            if let Some(val) = vk_api_call("audio.getPlaylists", &params, &session.token) {
                                if let Some(items) = val.get("response").and_then(|r| r.get("items")).and_then(|i| i.as_array()) {
                                    for item in items {
                                        let id = item.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
                                        let owner_id = item.get("owner_id").and_then(|v| v.as_i64()).unwrap_or(0);
                                        if id == 0 { continue; }
                                        let access_key = item.get("access_key").and_then(|v| v.as_str()).unwrap_or("");
                                        let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("Плейлист");
                                        let count = item.get("count").and_then(|v| v.as_i64()).unwrap_or(0);
                                        let year = item.get("year").and_then(|v| v.as_i64()).unwrap_or(0);
                                        let is_album = item.get("type").and_then(|v| v.as_i64()).unwrap_or(0) == 1 || year > 0;
                                        let artist = item.get("main_artists")
                                            .and_then(|a| a.as_array())
                                            .map(|arr| {
                                                arr.iter()
                                                    .filter_map(|x| x.get("name").and_then(|n| n.as_str()))
                                                    .collect::<Vec<&str>>()
                                                    .join(", ")
                                            })
                                            .unwrap_or_default();
                                        let cover = item.get("photo")
                                            .and_then(|p| p.get("photo_300").or_else(|| p.get("photo_600")).or_else(|| p.get("photo_270")))
                                            .and_then(|v| v.as_str())
                                            .or_else(|| {
                                                item.get("thumbs")
                                                    .and_then(|t| t.as_array())
                                                    .and_then(|a| a.first())
                                                    .and_then(|p| p.get("photo_300").or_else(|| p.get("photo_600")).or_else(|| p.get("photo_270")))
                                                    .and_then(|v| v.as_str())
                                            })
                                            .unwrap_or("");
                                        playlists_out.push(serde_json::json!({
                                            "id": id,
                                            "owner_id": owner_id,
                                            "access_key": access_key,
                                            "title": title,
                                            "artist": artist,
                                            "count": count,
                                            "year": year,
                                            "is_album": is_album,
                                            "cover": cover
                                        }));
                                    }
                                }
                            }
                            let payload = serde_json::json!({
                                "ok": true,
                                "playlists": playlists_out
                            });
                            let body = serde_json::to_string(&payload).unwrap_or_default();
                            send_http_response(&mut stream, "application/json; charset=utf-8", body.as_bytes());
                        }
                    } else if path.starts_with("/api/vk_playlist_tracks") {
                        let session = load_vk_session(&app_dir_clone);
                        if !session.connected || session.token.trim().is_empty() {
                            let body = br#"{"ok":false,"error":"auth_required","tracks":[]}"#;
                            send_http_response(&mut stream, "application/json; charset=utf-8", body);
                        } else {
                            let qs = path.split('?').nth(1).unwrap_or("");
                            let mut oid = String::new();
                            let mut aid = String::new();
                            let mut akey = String::new();
                            for kv in qs.split('&') {
                                if let Some(v) = kv.strip_prefix("owner_id=") { oid = urlencoding_decode(v); }
                                else if let Some(v) = kv.strip_prefix("album_id=") { aid = urlencoding_decode(v); }
                                else if let Some(v) = kv.strip_prefix("access_key=") { akey = urlencoding_decode(v); }
                            }
                            let tracks = fetch_vk_playlist_track_pages(
                                &session.token,
                                &oid,
                                &aid,
                                &akey,
                                5000,
                            ).unwrap_or_default();
                            let payload = serde_json::json!({
                                "ok": true,
                                "tracks": tracks
                            });
                            let body = serde_json::to_string(&payload).unwrap_or_default();
                            send_http_response(&mut stream, "application/json; charset=utf-8", body.as_bytes());
                        }
                    } else if path.starts_with("/api/vk_charts") {
                        let session = load_vk_session(&app_dir_clone);
                        if !session.connected || session.token.trim().is_empty() {
                            let body = br#"{"ok":false,"error":"auth_required","tracks":[]}"#;
                            send_http_response(&mut stream, "application/json; charset=utf-8", body);
                        } else {
                            let kind = path
                                .split('?')
                                .nth(1)
                                .and_then(|qs| {
                                    qs.split('&')
                                        .find_map(|p| p.strip_prefix("kind="))
                                })
                                .unwrap_or("top100");
                            let res = match kind {
                                "sng" => fetch_vk_playlist_tracks(
                                    &session.token,
                                    "-147845620",
                                    "2291",
                                    "613736773457edee6c",
                                    "СНГ: Топ-100",
                                    "100",
                                ),
                                "new" => fetch_vk_playlist_tracks(
                                    &session.token,
                                    "-147845620",
                                    "4",
                                    "caedf7f1fdb07f73b3",
                                    "Новинки",
                                    "100",
                                ),
                                "popular" => {
                                    if let Some(pop) = vk_api_call(
                                        "audio.getPopular",
                                        &[("count", "100"), ("only_eng", "0")],
                                        &session.token,
                                    ) {
                                        if let Some(items) = pop.get("response").and_then(|r| r.as_array()) {
                                            Ok(compact_vk_tracks(items))
                                        } else if pop.get("error").is_some() {
                                            Err("auth_required".to_string())
                                        } else {
                                            Err("empty".to_string())
                                        }
                                    } else {
                                        Err("network".to_string())
                                    }
                                }
                                _ => fetch_vk_playlist_tracks(
                                    &session.token,
                                    "-147845620",
                                    "2735",
                                    "c3c868612654f6a991",
                                    "Россия: Топ-100",
                                    "100",
                                ),
                            };
                            let json_bytes = match res {
                                Ok(tracks) => serde_json::to_vec(&serde_json::json!({
                                    "ok": true,
                                    "kind": kind,
                                    "tracks": tracks
                                }))
                                .unwrap_or_default(),
                                Err(err) => serde_json::to_vec(&serde_json::json!({
                                    "ok": false,
                                    "error": err,
                                    "tracks": []
                                }))
                                .unwrap_or_default(),
                            };
                            send_http_response(&mut stream, "application/json; charset=utf-8", &json_bytes);
                        }
                    } else if path.starts_with("/api/vk_search") {
                        let session = load_vk_session(&app_dir_clone);
                        let raw_q = path
                            .split('?')
                            .nth(1)
                            .and_then(|qs| qs.split('&').find_map(|p| p.strip_prefix("q=")))
                            .unwrap_or("");
                        let q = urlencoding_decode(raw_q);
                        if !session.connected || session.token.trim().is_empty() {
                            let body = br#"{"ok":false,"error":"auth_required","tracks":[]}"#;
                            send_http_response(&mut stream, "application/json; charset=utf-8", body);
                        } else if q.trim().is_empty() {
                            let body = br#"{"ok":true,"tracks":[]}"#;
                            send_http_response(&mut stream, "application/json; charset=utf-8", body);
                        } else {
                            let resp_bytes = if let Some(val) = vk_api_call(
                                "audio.search",
                                &[("q", q.trim()), ("auto_complete", "1"), ("sort", "2"), ("count", "60")],
                                &session.token,
                            ) {
                                if let Some(items) = val
                                    .get("response")
                                    .and_then(|r| r.get("items"))
                                    .and_then(|i| i.as_array())
                                {
                                    serde_json::to_vec(&serde_json::json!({
                                        "ok": true,
                                        "tracks": compact_vk_tracks(items)
                                    }))
                                    .unwrap_or_default()
                                } else if let Some(err) = val.get("error") {
                                    let code = err.get("error_code").and_then(|c| c.as_i64()).unwrap_or(0);
                                    let err_key = if code == 5 || code == 15 {
                                        "auth_required"
                                    } else {
                                        err.get("error_msg").and_then(|m| m.as_str()).unwrap_or("api_error")
                                    };
                                    serde_json::to_vec(&serde_json::json!({
                                        "ok": false,
                                        "error": err_key,
                                        "tracks": []
                                    }))
                                    .unwrap_or_default()
                                } else {
                                    serde_json::to_vec(&serde_json::json!({
                                        "ok": false,
                                        "error": "api_error",
                                        "tracks": []
                                    }))
                                    .unwrap_or_default()
                                }
                            } else {
                                br#"{"ok":false,"error":"network","tracks":[]}"#.to_vec()
                            };
                            send_http_response(&mut stream, "application/json; charset=utf-8", &resp_bytes);
                        }
                    } else if path.starts_with("/api/vk_add") && method == "POST" {
                        let mut session = load_vk_session(&app_dir_clone);
                        let body_str = if let Some(idx) = request.find("\r\n\r\n") {
                            &request[idx + 4..]
                        } else {
                            ""
                        };
                        let resp_bytes = if !session.connected || session.token.trim().is_empty() {
                            br#"{"ok":false,"error":"auth_required"}"#.to_vec()
                        } else if let Ok(val) = serde_json::from_str::<serde_json::Value>(body_str.trim()) {
                            let audio_id = val
                                .get("audio_id")
                                .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                                .unwrap_or(0);
                            let owner_id = val
                                .get("owner_id")
                                .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                                .unwrap_or(0);
                            if audio_id == 0 || owner_id == 0 {
                                br#"{"ok":false,"error":"invalid_ids"}"#.to_vec()
                            } else {
                                let aid_s = audio_id.to_string();
                                let oid_s = owner_id.to_string();
                                if let Some(api_res) = vk_api_call(
                                    "audio.add",
                                    &[("audio_id", &aid_s), ("owner_id", &oid_s)],
                                    &session.token,
                                ) {
                                    if let Some(new_id) = api_res.get("response").and_then(|r| r.as_i64()) {
                                        if let Some(mut tr) = val.get("track").cloned() {
                                            if let Some(obj) = tr.as_object_mut() {
                                                obj.insert("id".to_string(), serde_json::json!(new_id));
                                                if let Some(ref uid) = session.user_id {
                                                    if let Ok(uid_num) = uid.parse::<i64>() {
                                                        obj.insert("owner_id".to_string(), serde_json::json!(uid_num));
                                                    }
                                                }
                                            }
                                            session.tracks.insert(0, tr);
                                            save_vk_session(&app_dir_clone, &session);
                                        }
                                        serde_json::to_vec(&serde_json::json!({
                                            "ok": true,
                                            "new_id": new_id
                                        }))
                                        .unwrap_or_default()
                                    } else {
                                        let err_msg = api_res
                                            .get("error")
                                            .and_then(|e| e.get("error_msg"))
                                            .and_then(|m| m.as_str())
                                            .unwrap_or("vk_error");
                                        serde_json::to_vec(&serde_json::json!({
                                            "ok": false,
                                            "error": err_msg
                                        }))
                                        .unwrap_or_default()
                                    }
                                } else {
                                    br#"{"ok":false,"error":"network"}"#.to_vec()
                                }
                            }
                        } else {
                            br#"{"ok":false,"error":"bad_json"}"#.to_vec()
                        };
                        send_http_response(&mut stream, "application/json; charset=utf-8", &resp_bytes);
                    } else if path.starts_with("/api/check_update") {
                        let res = check_github_update();
                        let bytes = serde_json::to_vec(&res).unwrap_or_else(|_| b"{}".to_vec());
                        send_http_response(&mut stream, "application/json; charset=utf-8", &bytes);
                    } else if path.starts_with("/api/install_update") && method == "POST" {
                        let body_str = if let Some(idx) = request.find("\r\n\r\n") { &request[idx + 4..] } else { "" };
                        let dl_url = serde_json::from_str::<serde_json::Value>(body_str.trim())
                            .ok()
                            .and_then(|v| v.get("download_url").and_then(|u| u.as_str()).map(|s| s.to_string()))
                            .unwrap_or_default();
                        let resp = match install_windows_update(&dl_url) {
                            Ok(()) => br#"{"ok":true}"#.to_vec(),
                            Err(e) => serde_json::to_vec(&serde_json::json!({"ok":false,"error":e})).unwrap_or_default(),
                        };
                        send_http_response(&mut stream, "application/json; charset=utf-8", &resp);
                    } else if path.starts_with("/api/local_music") {
                        let tracks = scan_music_directory();
                        let json_bytes = serde_json::to_vec(&serde_json::json!({
                            "type": "local_music_result",
                            "tracks": tracks
                        })).unwrap_or_default();
                        send_http_response(&mut stream, "application/json; charset=utf-8", &json_bytes);
                    } else if path.starts_with("/current_track.txt") {
                        let txt = {
                            let lock = state_clone.read().unwrap();
                            if lock.title.is_empty() {
                                "Mex Player".to_string()
                            } else if lock.duration == 0.0 {
                                format!("🔴 [В ЭФИРЕ] {}", lock.title)
                            } else {
                                format!("{} — {}", lock.artist, lock.title)
                            }
                        };
                        send_http_response(&mut stream, "text/plain; charset=utf-8", txt.as_bytes());
                    } else {
                        if let Some((mime, bytes)) = get_embedded_asset("/obs_widget.html") {
                            send_http_response(&mut stream, mime, bytes);
                        } else {
                            send_http_response(&mut stream, "text/plain; charset=utf-8", b"Not Found");
                        }
                    }
                }
            });
        }
    });
    }

    // Bind IPv4 loopback synchronously before opening the window so http://127.0.0.1:37456/ is ready immediately
    let mut v4_listener = None;
    for _ in 0..15 {
        match TcpListener::bind(format!("127.0.0.1:{}", port)) {
            Ok(l) => {
                log_msg(&format!("OBS server listening on 127.0.0.1:{}", port));
                v4_listener = Some(l);
                break;
            }
            Err(_) => {
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        }
    }
    if let Some(l) = v4_listener {
        spawn_accept_loop(l, ctx.clone());
    } else {
        let ctx_v4 = ctx.clone();
        std::thread::spawn(move || {
            let listener = loop {
                match TcpListener::bind(format!("127.0.0.1:{}", port)) {
                    Ok(l) => {
                        log_msg(&format!("OBS server listening on 127.0.0.1:{}", port));
                        break l;
                    }
                    Err(_) => {
                        std::thread::sleep(std::time::Duration::from_millis(500));
                    }
                }
            };
            spawn_accept_loop(listener, ctx_v4);
        });
    }

    if let Ok(v6_listener) = TcpListener::bind(format!("[::1]:{}", port)) {
        log_msg(&format!("OBS server listening on [::1]:{}", port));
        spawn_accept_loop(v6_listener, ctx);
    }
}

fn fetch_vk_full_data(app_dir: PathBuf, mut session: VkSession, proxy: tao::event_loop::EventLoopProxy<UserEvent>) {
    std::thread::spawn(move || {
        let clean = session.token.trim().to_string();
        if clean.is_empty() {
            return;
        }

        // 1. Fetch User Profile
        let mut user_params = vec![("fields", "photo_100,first_name,last_name")];
        let uid_holder = session.user_id.clone().unwrap_or_default();
        if !uid_holder.is_empty() {
            user_params.push(("user_ids", &uid_holder));
        }
        let chrome_uas = [
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
            "Marusia/1.76.1 (Android 14; ru)",
        ];
        if let Some(val) = vk_api_call_with_uas("users.get", &user_params, &clean, &chrome_uas) {
            if let Some(user) = val.get("response").and_then(|r| r.as_array()).and_then(|arr| arr.first()) {
                let fn_str = user.get("first_name").and_then(|v| v.as_str()).unwrap_or("");
                let ln_str = user.get("last_name").and_then(|v| v.as_str()).unwrap_or("");
                let photo = user.get("photo_100").and_then(|v| v.as_str()).unwrap_or("");
                let uid = user.get("id").map(|v| v.to_string()).unwrap_or_default();

                if !fn_str.is_empty() {
                    session.first_name = Some(fn_str.to_string());
                }
                if !ln_str.is_empty() {
                    session.last_name = Some(ln_str.to_string());
                }
                if !fn_str.is_empty() || !ln_str.is_empty() {
                    session.full_name = Some(format!("{} {}", fn_str, ln_str).trim().to_string());
                }
                if !photo.is_empty() {
                    session.photo_100 = Some(photo.to_string());
                }
                if !uid.is_empty() {
                    session.user_id = Some(uid);
                }
            }
        }

        if session.full_name.is_none() || session.full_name.as_deref() == Some("") {
            if let Some(ref uid) = session.user_id {
                session.full_name = Some(format!("VK ID: {}", uid));
            } else {
                session.full_name = Some("VK ID Активен".to_string());
            }
        }
        session.connected = true;

        // 2. Fetch Audio Tracks
        let mut audio_params = vec![("count", "1000")];
        let owner_holder = session.user_id.clone().unwrap_or_default();
        if !owner_holder.is_empty() {
            audio_params.push(("owner_id", &owner_holder));
        }

        let uas = [
            "Marusia/1.76.1 (Android 14; ru)",
            "VKAndroidApp/8.62-17852 (Android 14; SDK 34; arm64-v8a; Xiaomi 2201116SG; ru; 2400x1080)",
            "KateMobileAndroid/108-542 (Android 13; SDK 33; arm64-v8a; ru)",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        ];

        let mut tracks_found = Vec::new();
        if let Some(val) = vk_api_call_with_uas("audio.get", &audio_params, &clean, &uas) {
            if let Some(err) = val.get("error") {
                let err_code = err.get("error_code").and_then(|c| c.as_i64()).unwrap_or(0);
                let err_sub = err.get("error_subcode").and_then(|c| c.as_i64()).unwrap_or(0);
                let err_msg_str = err.get("error_msg").and_then(|m| m.as_str()).unwrap_or("");
                log_msg(&format!("VK audio.get error {}:{} - {}", err_code, err_sub, err_msg_str));
            }

            let items_opt = if let Some(items) = val.get("response").and_then(|r| r.get("items")).and_then(|i| i.as_array()) {
                Some(items.clone())
            } else {
                val.get("response").and_then(|r| r.as_array()).cloned()
            };

            if let Some(items) = items_opt {
                if !items.is_empty() {
                    log_msg(&format!("Loaded {} audio tracks from VK", items.len()));
                    let compacted: Vec<serde_json::Value> = items.into_iter().map(|it| {
                        serde_json::json!({
                            "id": it.get("id"),
                            "owner_id": it.get("owner_id"),
                            "artist": it.get("artist"),
                            "title": it.get("title"),
                            "duration": it.get("duration"),
                            "url": it.get("url"),
                            "album": it.get("album"),
                        })
                    }).collect();
                    tracks_found = compacted;
                }
            }
        }

        if !tracks_found.is_empty() {
            session.tracks = tracks_found;
        }

        // Save updated session to disk
        save_vk_session(&app_dir, &session);

        // Notify UI so it fetches fresh session via HTTP
        let _ = proxy.send_event(UserEvent::VkSessionUpdated);
    });
}

#[cfg(target_os = "windows")]
fn apply_window_icon(window: &tao::window::Window) {
    use tao::platform::windows::WindowExtWindows;

    const IMAGE_ICON: u32 = 1;
    const WM_SETICON: u32 = 0x0080;
    const ICON_SMALL: usize = 0;
    const ICON_BIG: usize = 1;
    const SM_CXICON: i32 = 11;
    const SM_CYICON: i32 = 12;
    const SM_CXSMICON: i32 = 49;
    const SM_CYSMICON: i32 = 50;
    const LR_DEFAULTCOLOR: u32 = 0x0000;

    extern "system" {
        fn GetModuleHandleW(lp_module_name: *const u16) -> isize;
        fn GetSystemMetrics(n_index: i32) -> i32;
        fn LoadImageW(
            h_inst: isize,
            name: *const u16,
            u_type: u32,
            cx: i32,
            cy: i32,
            fu_load: u32,
        ) -> isize;
        fn SendMessageW(h_wnd: isize, msg: u32, w_param: usize, l_param: isize) -> isize;
    }

    let hwnd = window.hwnd() as isize;
    if hwnd == 0 {
        return;
    }

    unsafe {
        let h_inst = GetModuleHandleW(std::ptr::null());
        if h_inst == 0 {
            return;
        }
        let icon_name = 1usize as *const u16; // MAKEINTRESOURCEW(1) matching build.rs

        let big_w = GetSystemMetrics(SM_CXICON).max(32);
        let big_h = GetSystemMetrics(SM_CYICON).max(32);
        let small_w = GetSystemMetrics(SM_CXSMICON).max(16);
        let small_h = GetSystemMetrics(SM_CYSMICON).max(16);

        let h_big = LoadImageW(h_inst, icon_name, IMAGE_ICON, big_w, big_h, LR_DEFAULTCOLOR);
        if h_big != 0 {
            SendMessageW(hwnd, WM_SETICON, ICON_BIG, h_big);
        }
        let h_small = LoadImageW(h_inst, icon_name, IMAGE_ICON, small_w, small_h, LR_DEFAULTCOLOR);
        if h_small != 0 {
            SendMessageW(hwnd, WM_SETICON, ICON_SMALL, h_small);
        }
    }
}

fn main() {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."));
    let app_dir = if exe_dir.join("vk_session.json").exists() {
        exe_dir
    } else if Path::new("vk_session.json").exists() {
        PathBuf::from(".")
    } else {
        exe_dir
    };

    // Keep temp log compact across restarts (cap at 512 KB)
    let log_file = std::env::temp_dir().join("mexplayer.log");
    if let Ok(meta) = fs::metadata(&log_file) {
        if meta.len() > 512 * 1024 {
            let _ = fs::write(&log_file, "Log rotated.\n");
        }
    }

    let panic_file = std::env::temp_dir().join("mexplayer_panic.log");
    std::panic::set_hook(Box::new(move |info| {
        let _ = fs::write(&panic_file, format!("{:?}", info));
    }));

    let obs_state = Arc::new(RwLock::new(CurrentTrackState {
        title: "Mex Player".to_string(),
        artist: "Mex Player".to_string(),
        album: "Стрим".to_string(),
        cover: "https://cdn.discordapp.com/app-assets/1575029335943946250/1575029411252539552.png".to_string(),
        ..Default::default()
    }));

    // Discord Rich Presence config and state
    let discord_config_file = app_dir.join("discord_config.json");
    let initial_discord_config: DiscordConfig = fs::read_to_string(&discord_config_file)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let discord_config = Arc::new(RwLock::new(initial_discord_config));
    let discord_state = Arc::new(RwLock::new(DiscordActivityState::default()));

    let event_loop: EventLoop<UserEvent> = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let discord_signal = new_wake_signal();

    // Start background Discord RPC worker
    let discord_connected = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let dc_worker = discord_connected.clone();
    let proxy_discord = proxy.clone();
    start_discord_rpc_worker(
        discord_config.clone(),
        discord_state.clone(),
        discord_signal.clone(),
        Box::new(move |connected| {
            dc_worker.store(connected, std::sync::atomic::Ordering::Relaxed);
            let _ = proxy_discord.send_event(UserEvent::DiscordStatus(connected));
        }),
    );

    let track_file = app_dir.join("current_track.txt");
    let trf_ipc = track_file.clone();
    let _app_dir_ipc = app_dir.clone();
    let app_dir_loop = app_dir.clone();

    // Start background HTTP server for OBS widget, session API, and vector fonts on port 37456
    start_obs_server(ObsServerDeps {
        app_dir: app_dir.clone(),
        state: obs_state.clone(),
        port: 37456,
        proxy: Some(proxy.clone()),
        discord_state: discord_state.clone(),
        discord_config: discord_config.clone(),
        discord_connected: discord_connected.clone(),
        discord_signal: discord_signal.clone(),
    });

    // Check command line arguments for headless / daemon mode
    let is_headless = std::env::args().any(|arg| arg == "--core" || arg == "--headless" || arg == "--server" || arg == "-c");

    if is_headless {
        log_msg("Mex Player Core running in background daemon mode on 127.0.0.1:37456");
        println!("Mex Player Core active on 127.0.0.1:37456 (Press Ctrl+C to exit)");
        loop {
            std::thread::sleep(std::time::Duration::from_secs(3600));
        }
    }

    let window = WindowBuilder::new()
        .with_title("Mex Player")
        .with_decorations(false)
        .with_resizable(true)
        .with_inner_size(LogicalSize::new(1240.0, 820.0))
        .with_min_inner_size(LogicalSize::new(360.0, 140.0))
        .build(&event_loop)
        .expect("Failed to create application window");

    #[cfg(target_os = "windows")]
    apply_window_icon(&window);

    let p = proxy.clone();
    let state_ref = obs_state.clone();
    let discord_state_ipc = discord_state.clone();
    let discord_sig_ipc = discord_signal.clone();

    let webview_data_dir = std::env::temp_dir().join("MexPlayerWebView2");
    let mut web_context = WebContext::new(Some(webview_data_dir));

    log_msg("Creating WebView2 instance...");
    let builder = WebViewBuilder::with_web_context(&mut web_context)
        .with_devtools(cfg!(debug_assertions))
        .with_autoplay(true)
        .with_download_started_handler(|_, _| false)
        .with_user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 MexPlayer/1.0")
        .with_ipc_handler(move |req| {
            let body = req.body();
            if let Ok(msg) = serde_json::from_str::<IpcMessage>(body) {
                match msg.action.as_str() {
                    "drag" => {
                        let _ = p.send_event(UserEvent::Drag);
                    }
                    "minimize" => {
                        let _ = p.send_event(UserEvent::Minimize);
                    }
                    "maximize" => {
                        let _ = p.send_event(UserEvent::Maximize);
                    }
                    "close" => {
                        let _ = p.send_event(UserEvent::Close);
                    }
                    "set_title" => {
                        if let Some(t) = msg.title {
                            let _ = p.send_event(UserEvent::SetTitle(t));
                        }
                    }
                    "toggle_mini_player" => {
                        let mini = msg.mini.unwrap_or(false);
                        let _ = p.send_event(UserEvent::ToggleMini(mini));
                    }
                    "get_local_music" => {
                        let _ = p.send_event(UserEvent::ScanLocalMusic);
                    }
                    "open_url" => {
                        if let Some(u) = msg.url {
                            let _ = p.send_event(UserEvent::OpenUrl(u));
                        }
                    }
                    "open_folder" => {
                        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
                        let _ = p.send_event(UserEvent::OpenFolder(cwd.to_string_lossy().to_string()));
                    }
                    "open_vk_login" => {
                        let _ = p.send_event(UserEvent::OpenVkLogin);
                    }
                    "save_token" => {
                        if let Some(raw) = msg.token {
                            let _ = p.send_event(UserEvent::SaveToken {
                                raw_token: raw,
                                user_id: msg.user_id,
                            });
                        }
                    }
                    "disconnect_vk" => {
                        let _ = p.send_event(UserEvent::DisconnectVk);
                    }
                    "fetch_vk_tracks" => {
                        let _ = p.send_event(UserEvent::FetchVkTracks);
                    }
                    "start_radio_metadata" | "stop_radio_metadata" => {}
                    "log" => {
                        if let Some(l) = msg.log {
                            log_msg(&format!("[JS LOG] {}", l));
                        }
                    }
                    "get_saved_token" => {
                        let _ = p.send_event(UserEvent::VkSessionUpdated);
                    }
                    "track_state" => {
                        if let Ok(mut lock) = state_ref.write() {
                            if let Some(ref t) = msg.title { lock.title = t.clone(); }
                            if let Some(ref a) = msg.artist { lock.artist = a.clone(); }
                            if let Some(ref al) = msg.album { lock.album = al.clone(); }
                            if let Some(ref c) = msg.cover { lock.cover = c.clone(); }
                            if let Some(ref oc) = msg.obs_cover { lock.obs_cover = oc.clone(); }
                            if let Some(ir) = msg.is_radio { lock.is_radio = ir; }
                            if let Some(ref sid) = msg.station_id { lock.station_id = sid.clone(); }
                            if let Some(ref q) = msg.quality { lock.quality = q.clone(); }
                            if let Some(d) = msg.duration { lock.duration = d; }
                            if let Some(ct) = msg.current_time { lock.current_time = ct; }
                            if let Some(ip) = msg.is_playing { lock.is_playing = ip; }

                            let text = if lock.title.is_empty() {
                                "Mex Player".to_string()
                            } else if lock.duration == 0.0 {
                                if lock.is_playing {
                                    format!("🔴 [В ЭФИРЕ] {}", lock.title)
                                } else {
                                    format!("[Пауза] 🔴 [В ЭФИРЕ] {}", lock.title)
                                }
                            } else if lock.is_playing {
                                format!("{} — {}", lock.artist, lock.title)
                            } else {
                                format!("[Пауза] {} — {}", lock.artist, lock.title)
                            };
                            let _ = fs::write(&trf_ipc, text);
                        }

                        if let Ok(mut ds) = discord_state_ipc.write() {
                            if let Some(t) = msg.title { ds.title = t; }
                            if let Some(a) = msg.artist { ds.artist = a; }
                            if let Some(al) = msg.album { ds.album = al; }
                            if let Some(c) = msg.cover { ds.cover = c; }
                            if let Some(d) = msg.duration { ds.duration = d; }
                            if let Some(ct) = msg.current_time { ds.current_time = ct; }
                            if let Some(ip) = msg.is_playing { ds.is_playing = ip; }
                        }
                        notify_signal(&discord_sig_ipc);
                    }
                    "toggle_discord_rpc" => {
                        if let Some(en) = msg.enabled {
                            let _ = p.send_event(UserEvent::ToggleDiscordRpc(en));
                        }
                    }
                    "save_track" => {
                        // Handled via /api/download_mp3
                    }
                    _ => {}
                }
            }
        })
        .with_background_color((12, 13, 20, 255))
        .with_url("http://127.0.0.1:37456/");

    #[cfg(target_os = "windows")]
    let builder = builder.with_additional_browser_args(
        "--autoplay-policy=no-user-gesture-required --disable-features=AudioServiceOutOfProcess,AudioServiceSandbox",
    );

    let webview = builder.build(&window);

    let webview = match webview {
        Ok(wv) => {
            log_msg("WebView2 instance created successfully.");
            wv
        }
        Err(e) => {
            log_msg(&format!("Failed to create WebView2 instance: {:?}", e));
            return;
        }
    };

    // Proactively check session on startup
    let initial_session = load_vk_session(&app_dir);
    if initial_session.connected && !initial_session.token.is_empty() {
        let p_init = proxy.clone();
        fetch_vk_full_data(app_dir.clone(), initial_session, p_init);
    }

    let discord_config_loop = discord_config.clone();
    let discord_config_file_loop = discord_config_file.clone();
    let discord_sig_loop = discord_signal.clone();

    log_msg("Starting event loop...");

    event_loop.run(move |event, _event_loop_target, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::UserEvent(ref user_event) => {
                match user_event {
                    UserEvent::VkSessionUpdated => {
                        log_msg("UserEvent: VkSessionUpdated");
                    }
                    _ => {
                        log_msg(&format!("Received UserEvent: {:?}", user_event));
                    }
                }

                match user_event {
                    UserEvent::Drag => {
                        let _ = window.drag_window();
                    }
                    UserEvent::Minimize => {
                        window.set_minimized(true);
                    }
                    UserEvent::Maximize => {
                        let is_max = window.is_maximized();
                        window.set_maximized(!is_max);
                    }
                    UserEvent::Close => {
                        *control_flow = ControlFlow::Exit;
                    }
                    UserEvent::SetTitle(title) => {
                        window.set_title(title);
                    }
                    UserEvent::ToggleMini(mini) => {
                        if *mini {
                            window.set_resizable(false);
                            window.set_inner_size(LogicalSize::new(420.0, 160.0));
                            window.set_always_on_top(true);
                        } else {
                            window.set_resizable(true);
                            window.set_inner_size(LogicalSize::new(1240.0, 820.0));
                            window.set_always_on_top(false);
                        }
                    }
                    UserEvent::ScanLocalMusic => {
                        let tracks = scan_music_directory();
                        if let Ok(json) = serde_json::to_string(&serde_json::json!({
                            "type": "local_music_result",
                            "tracks": tracks
                        })) {
                            let script = format!("if (window.onCoreMessage) {{ window.onCoreMessage({}); }}", json);
                            let _ = webview.evaluate_script(&script);
                        }
                    }
                    UserEvent::OpenUrl(url) => {
                        let _ = hidden_command("cmd.exe")
                            .args(["/C", "start", "", url])
                            .spawn();
                    }
                    UserEvent::OpenFolder(path) => {
                        let _ = hidden_command("explorer.exe")
                            .arg(path)
                            .spawn();
                    }
                    UserEvent::OpenVkLogin => {
                        // Open authorization directly in user's default browser (where VK cookies already exist)
                        let auth_url = "https://oauth.vk.com/authorize?client_id=6463690&scope=1073737727&redirect_uri=https://oauth.vk.com/blank.html&display=page&response_type=token&revoke=1";
                        let _ = hidden_command("cmd.exe")
                            .args(["/C", "start", "", auth_url])
                            .spawn();
                    }
                    UserEvent::SaveToken { raw_token, user_id } => {
                        let mut clean = raw_token.trim().to_string();
                        let mut user_id_opt = user_id.clone();
                        if clean.contains("user_id=") {
                            if let Some(pos) = clean.find("user_id=") {
                                let rest = &clean[pos + 8..];
                                let uid = rest.split('&').next().unwrap_or(rest).to_string();
                                if !uid.is_empty() {
                                    user_id_opt = Some(uid);
                                }
                            }
                        }
                        if clean.contains("access_token=") {
                            if let Some(pos) = clean.find("access_token=") {
                                let rest = &clean[pos + 13..];
                                clean = rest.split('&').next().unwrap_or(rest).to_string();
                            }
                        }

                        if !clean.is_empty() {
                            let mut session = load_vk_session(&app_dir_loop);
                            session.token = clean;
                            session.connected = true;
                            if let Some(uid) = user_id_opt {
                                session.user_id = Some(uid);
                            }
                            save_vk_session(&app_dir_loop, &session);

                            // Send instant UI update
                            let _ = proxy.send_event(UserEvent::VkSessionUpdated);

                            // Background profile & audio query
                            fetch_vk_full_data(app_dir_loop.clone(), session, proxy.clone());
                        }
                    }
                    UserEvent::DisconnectVk => {
                        let _ = fs::remove_file(app_dir_loop.join("vk_session.json"));
                        let _ = fs::write(app_dir_loop.join("vk_token.txt"), "");
                        let _ = webview.evaluate_script("if (window.applySession) { window.applySession({connected:false, token:''}); }");
                    }
                    UserEvent::FetchVkTracks => {
                        let session = load_vk_session(&app_dir_loop);
                        if session.connected && !session.token.is_empty() {
                            let p_fetch = proxy.clone();
                            fetch_vk_full_data(app_dir_loop.clone(), session, p_fetch);
                        }
                    }
                    UserEvent::VkSessionUpdated => {
                        let _ = webview.evaluate_script("if (window.loadSavedSession) { window.loadSavedSession(); }");
                    }
                    UserEvent::DiscordStatus(connected) => {
                        let script = format!("if (window.onDiscordStatus) {{ window.onDiscordStatus({}); }}", connected);
                        let _ = webview.evaluate_script(&script);
                    }
                    UserEvent::ToggleDiscordRpc(enabled) => {
                        if let Ok(mut lock) = discord_config_loop.write() {
                            lock.enabled = *enabled;
                            let _ = fs::write(&discord_config_file_loop, serde_json::to_string_pretty(&*lock).unwrap_or_default());
                        }
                        notify_signal(&discord_sig_loop);
                    }
                    UserEvent::EvalScript(s) => {
                        let _ = webview.evaluate_script(s);
                    }
                }
            }
            Event::WindowEvent { event: WindowEvent::CloseRequested, window_id, .. } => {
                log_msg(&format!("CloseRequested for window {:?}", window_id));
                if window_id == window.id() {
                    log_msg("Exiting main window");
                    *control_flow = ControlFlow::Exit;
                }
            }
            _ => (),
        }
    });
}
