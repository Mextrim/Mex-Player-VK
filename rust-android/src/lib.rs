use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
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

const API_PORT: u16 = 37456;
static SESSION: OnceLock<Mutex<serde_json::Value>> = OnceLock::new();
static CURRENT: OnceLock<Mutex<serde_json::Value>> = OnceLock::new();

fn session() -> &'static Mutex<serde_json::Value> {
    SESSION.get_or_init(|| {
        let path = std::env::temp_dir().join("mexplayer-session.json");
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
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((key, value)) = line.split_once(':') {
            if key.eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse().unwrap_or(0);
            }
        }
    }
    let mut body = vec![0u8; content_length.min(2 * 1024 * 1024)];
    reader.read_exact(&mut body)?;
    let mut request = first.split_whitespace();
    let method = request.next().unwrap_or("GET");
    let raw_path = request.next().unwrap_or("/");
    let path = raw_path.split('?').next().unwrap_or("/");

    if path == "/" {
        if let Some((_, query)) = raw_path.split_once('?') {
            let params: std::collections::HashMap<String, String> =
                url::form_urlencoded::parse(query.as_bytes())
                    .into_owned()
                    .collect();
            if let Some(token) = params.get("vk_token") {
                let value = serde_json::json!({"connected":true,"token":token,"user_id":params.get("vk_user_id").cloned().unwrap_or_default(),"tracks":[]});
                *session().lock().unwrap() = value.clone();
                let _ = fs::write(
                    std::env::temp_dir().join("mexplayer-session.json"),
                    value.to_string(),
                );
            }
        }
    }

    if path.starts_with("/api/") {
        let (status, content_type, response) = api_response(method, path, &body);
        return write_response(&mut stream, status, content_type, response.as_bytes());
    }

    let asset_path = if path == "/" { "/index.html" } else { path };
    if let Some((mime, bytes)) = get_embedded_asset(asset_path) {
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

fn api_response(method: &str, path: &str, body: &[u8]) -> (u16, &'static str, String) {
    let json_type = "application/json; charset=utf-8";
    match path {
        "/api/health" => (200, json_type, r#"{"ok":true,"version":"0.0.1","platform":"android-rust"}"#.into()),
        "/api/current" => (200, json_type, current().lock().unwrap().to_string()),
        "/api/set_track" if method == "POST" => {
            if let Ok(value) = serde_json::from_slice(body) { *current().lock().unwrap() = value; }
            (200, json_type, r#"{"status":"ok"}"#.into())
        }
        "/api/session" => (200, json_type, session().lock().unwrap().to_string()),
        "/api/save_token" if method == "POST" => {
            if let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(body) {
                if let Some(obj) = value.as_object_mut() { obj.insert("connected".into(), true.into()); }
                *session().lock().unwrap() = value.clone();
                let path = std::env::temp_dir().join("mexplayer-session.json");
                let _ = fs::write(path, value.to_string());
            }
            (200, json_type, r#"{"status":"ok"}"#.into())
        }
        "/api/disconnect_vk" => {
            let value = serde_json::json!({"connected":false,"token":"","tracks":[]});
            *session().lock().unwrap() = value.clone();
            let _ = fs::remove_file(std::env::temp_dir().join("mexplayer-session.json"));
            (200, json_type, r#"{"status":"ok"}"#.into())
        }
        "/api/local_music" => (200, json_type, "[]".into()),
        "/api/check_update" => (200, json_type, r#"{"update_available":false,"version":"0.0.1"}"#.into()),
        "/api/fetch_vk_tracks" => (200, json_type, r#"{"status":"ok"}"#.into()),
        _ => (503, json_type, r#"{"status":"unavailable","message":"This feature is being ported to the Rust Android edition."}"#.into()),
    }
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
        .with_url(&format!("http://127.0.0.1:{API_PORT}/"))
        .with_initialization_script(r#"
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
