use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub type WakeSignal = Arc<(Mutex<u64>, Condvar)>;

pub fn new_wake_signal() -> WakeSignal {
    Arc::new((Mutex::new(0), Condvar::new()))
}

pub fn notify_signal(sig: &WakeSignal) {
    let (lock, cvar) = &**sig;
    if let Ok(mut seq) = lock.lock() {
        *seq = seq.wrapping_add(1);
        cvar.notify_all();
    }
}

pub fn wait_signal(sig: &WakeSignal, timeout: Duration, last_seq: &mut u64) {
    let (lock, cvar) = &**sig;
    if let Ok(guard) = lock.lock() {
        if *guard != *last_seq {
            *last_seq = *guard;
            return;
        }
        if let Ok((new_guard, _)) = cvar.wait_timeout_while(guard, timeout, |seq| *seq == *last_seq) {
            *last_seq = *new_guard;
        }
    } else {
        std::thread::sleep(timeout);
    }
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct DiscordConfig {
    pub enabled: bool,
    pub client_id: String,
}

impl Default for DiscordConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            // Mex Player Discord Application ID
            client_id: "1575029335943946250".to_string(),
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct DiscordActivityState {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub cover: String,
    pub duration: f64,
    pub current_time: f64,
    pub is_playing: bool,
}

fn try_connect_discord_pipe() -> Option<File> {
    for i in 0..10 {
        let pipe_name = format!(r"\\.\pipe\discord-ipc-{}", i);
        if let Ok(file) = OpenOptions::new().read(true).write(true).open(&pipe_name) {
            return Some(file);
        }
    }
    None
}

fn send_ipc_frame(file: &mut File, opcode: u32, payload: &str) -> Result<(), std::io::Error> {
    let bytes = payload.as_bytes();
    let length = bytes.len() as u32;
    file.write_all(&opcode.to_le_bytes())?;
    file.write_all(&length.to_le_bytes())?;
    file.write_all(bytes)?;
    file.flush()?;
    Ok(())
}

fn read_ipc_frame(file: &mut File) -> Result<(u32, String), std::io::Error> {
    let mut header = [0u8; 8];
    file.read_exact(&mut header)?;
    let opcode = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
    let length = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
    if length > 1024 * 1024 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "IPC frame too large",
        ));
    }
    let mut buf = vec![0u8; length];
    file.read_exact(&mut buf)?;
    let msg = String::from_utf8_lossy(&buf).to_string();
    Ok((opcode, msg))
}

const MEX_LOGO_URL: &str =
    "https://cdn.discordapp.com/app-assets/1575029335943946250/1575029411252539552.png";

/// Discord Rich Presence requires `details` and `state` strings to be between 2 and 128 characters.
fn normalize_rpc_text(raw: &str, fallback: &str) -> String {
    let trimmed = raw.trim();
    let source = if trimmed.is_empty() { fallback } else { trimmed };
    let mut out: String = source.chars().take(125).collect();
    let char_count = out.chars().count();
    if char_count == 0 {
        return fallback.chars().take(125).collect();
    }
    if char_count == 1 {
        out.push(' ');
    }
    out
}

fn get_public_cover_url(cover: &str) -> Option<String> {
    if cover.starts_with("http://") || cover.starts_with("https://") {
        // Skip unreachable/broken third-party placeholders
        if cover.contains("images.unsplash.com") {
            return None;
        }
        return Some(cover.to_string());
    }
    // If cover is a local radio logo path like "radio_logos/rec_rus.png"
    if let Some(filename) = cover.strip_prefix("radio_logos/") {
        let id = filename.split('.').next().unwrap_or("");
        if !id.is_empty() {
            let clean_id = id.strip_prefix("radio-").unwrap_or(id);
            match clean_id {
                "ep" => {
                    return Some(
                        "https://top-radio.ru/assets/image/radio/180/europa-plus.png".to_string(),
                    )
                }
                "dfm" => {
                    return Some("https://top-radio.ru/assets/image/radio/180/dfm.png".to_string())
                }
                "newradio" => {
                    return Some(
                        "https://top-radio.ru/assets/image/radio/180/new-radio.png".to_string(),
                    )
                }
                "rusradio" => {
                    return Some(
                        "https://top-radio.ru/assets/image/radio/180/rusradio.png".to_string(),
                    )
                }
                "hitfm" => {
                    return Some(
                        "https://top-radio.ru/assets/image/radio/180/hit-fm.png".to_string(),
                    )
                }
                "dorognoe" => {
                    return Some(
                        "https://top-radio.ru/assets/image/radio/180/dorojnoe.png".to_string(),
                    )
                }
                "nashe" => {
                    return Some(
                        "https://top-radio.ru/assets/image/radio/180/nashe-radio.png".to_string(),
                    )
                }
                "maximum" => {
                    return Some(
                        "https://top-radio.ru/assets/image/radio/180/maximum.png".to_string(),
                    )
                }
                "ultra" => {
                    return Some(
                        "https://top-radio.ru/assets/image/radio/180/radio-ultra.png".to_string(),
                    )
                }
                "retroclub" => {
                    return Some(
                        "https://top-radio.ru/assets/image/radio/180/retro-fm.png".to_string(),
                    )
                }
                "montecarlo" => {
                    return Some(
                        "https://top-radio.ru/assets/image/radio/180/monte-carlo.png".to_string(),
                    )
                }
                "radiojazz" => {
                    return Some(
                        "https://radiojazzfm.ru/favicons/apple-touch-icon.png".to_string(),
                    )
                }
                "chillhop" => {
                    return Some("https://chillhop.com/apple-touch-icon.png".to_string())
                }
                "record" => {
                    return Some(
                        "https://www.radiorecord.ru/upload/stations_images/record_image600_colored_fill.png"
                            .to_string(),
                    )
                }
                _ => {
                    let prefix = clean_id.strip_prefix("rec_").unwrap_or(clean_id);
                    let actual_prefix = match prefix {
                        "alltimers" => "khity-vsekh-vremen",
                        "chill" => "chil",
                        "2000" => "record00",
                        "rv" => "rv19",
                        "summer" => "summer-dance",
                        "liquid" => "liquidfunk",
                        "hardstyle" => "teo",
                        "ps" => "progr",
                        "fut" => "fbass",
                        "asot" => "armin",
                        other => other,
                    };
                    return Some(format!(
                        "https://www.radiorecord.ru/upload/stations_images/{}_image600_colored_fill.png",
                        actual_prefix
                    ));
                }
            }
        }
    }
    None
}

pub fn start_discord_rpc_worker(
    config_ref: Arc<RwLock<DiscordConfig>>,
    state_ref: Arc<RwLock<DiscordActivityState>>,
    wake_signal: WakeSignal,
    status_callback: Box<dyn Fn(bool) + Send + Sync + 'static>,
) {
    std::thread::spawn(move || {
        let mut pipe_file: Option<File> = None;
        let mut last_activity_key = String::new();
        let mut last_sent_time = SystemTime::now() - Duration::from_secs(60);
        let mut is_discord_connected = false;
        let mut track_start_timestamp: u64 = 0;
        let mut last_track_title = String::new();
        let mut last_track_artist = String::new();
        let mut last_client_id = String::new();
        let mut last_expected_start: Option<u64> = None;
        let mut last_wake_seq: u64 = 0;

        loop {
            let (enabled, client_id) = match config_ref.read() {
                Ok(conf) => (conf.enabled, conf.client_id.clone()),
                Err(poisoned) => {
                    let conf = poisoned.into_inner();
                    (conf.enabled, conf.client_id.clone())
                }
            };

            // Reconnect if user changed Discord Application Client ID
            if !last_client_id.is_empty() && client_id != last_client_id {
                if let Some(mut old_file) = pipe_file.take() {
                    let clear_msg = serde_json::json!({
                        "cmd": "SET_ACTIVITY",
                        "args": {
                            "pid": std::process::id(),
                            "activity": serde_json::Value::Null
                        },
                        "nonce": "clear_switch"
                    })
                    .to_string();
                    let _ = send_ipc_frame(&mut old_file, 1, &clear_msg);
                }
                is_discord_connected = false;
                status_callback(false);
                last_activity_key.clear();
            }

            if !enabled || client_id.trim().is_empty() {
                if let Some(mut file) = pipe_file.take() {
                    let clear_msg = serde_json::json!({
                        "cmd": "SET_ACTIVITY",
                        "args": {
                            "pid": std::process::id(),
                            "activity": serde_json::Value::Null
                        },
                        "nonce": "clear"
                    })
                    .to_string();
                    if send_ipc_frame(&mut file, 1, &clear_msg).is_ok() {
                        let _ = read_ipc_frame(&mut file);
                    }
                }
                if is_discord_connected {
                    is_discord_connected = false;
                    status_callback(false);
                }
                wait_signal(&wake_signal, Duration::from_millis(1500), &mut last_wake_seq);
                continue;
            }

            // Ensure connected to Discord pipe
            if pipe_file.is_none() {
                if let Some(mut file) = try_connect_discord_pipe() {
                    let handshake = serde_json::json!({
                        "v": 1,
                        "client_id": client_id
                    })
                    .to_string();

                    if send_ipc_frame(&mut file, 0, &handshake).is_ok() {
                        if let Ok((_op, _body)) = read_ipc_frame(&mut file) {
                            pipe_file = Some(file);
                            last_client_id = client_id.clone();
                            is_discord_connected = true;
                            status_callback(true);
                            last_activity_key.clear();
                            last_expected_start = None;
                        }
                    }
                } else {
                    if is_discord_connected {
                        is_discord_connected = false;
                        status_callback(false);
                    }
                    std::thread::sleep(Duration::from_secs(4));
                    continue;
                }
            }

            // Active connection exists: check if activity update is needed
            if let Some(ref mut file) = pipe_file {
                let current_state = match state_ref.read() {
                    Ok(lock) => lock.clone(),
                    Err(poisoned) => poisoned.into_inner().clone(),
                };

                let now_sec = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs();

                let cur_start_est = if current_state.is_playing && current_state.duration > 0.0 {
                    let cur = current_state.current_time.max(0.0) as u64;
                    Some(now_sec.saturating_sub(cur))
                } else {
                    None
                };

                let seeked = match (cur_start_est, last_expected_start) {
                    (Some(a), Some(b)) => a.abs_diff(b) > 3,
                    (Some(_), None) | (None, Some(_)) => true,
                    (None, None) => false,
                };

                let current_key = format!(
                    "{}|{}|{}|{}|{}|{}",
                    current_state.title,
                    current_state.artist,
                    current_state.album,
                    current_state.cover,
                    current_state.is_playing,
                    current_state.duration as u64
                );

                let needs_update = current_key != last_activity_key
                    || seeked
                    || last_sent_time.elapsed().unwrap_or_default() >= Duration::from_secs(45);

                if needs_update {
                    last_activity_key = current_key;
                    last_expected_start = cur_start_est;
                    last_sent_time = SystemTime::now();

                    let activity = if current_state.is_playing && !current_state.title.trim().is_empty() {
                        if current_state.title != last_track_title
                            || current_state.artist != last_track_artist
                        {
                            last_track_title = current_state.title.clone();
                            last_track_artist = current_state.artist.clone();
                            track_start_timestamp = now_sec;
                        }

                        let cover_url = get_public_cover_url(&current_state.cover);
                        let details_text = normalize_rpc_text(&current_state.title, "Mex Player");
                        let state_text = normalize_rpc_text(&current_state.artist, "Mex Player");
                        let album_text = normalize_rpc_text(&current_state.album, "Mex Player");

                        let mut act = serde_json::json!({
                            "type": 2, // 2 = Listening
                            "details": details_text,
                            "state": state_text
                        });

                        let (large_img, small_img) = match cover_url {
                            Some(url) if !url.is_empty() => (url, Some(MEX_LOGO_URL.to_string())),
                            _ => (MEX_LOGO_URL.to_string(), None),
                        };

                        let mut assets = serde_json::Map::new();
                        assets.insert("large_image".to_string(), serde_json::json!(large_img));
                        assets.insert("large_text".to_string(), serde_json::json!(album_text));

                        if let Some(s_url) = small_img {
                            assets.insert("small_image".to_string(), serde_json::json!(s_url));
                            assets.insert("small_text".to_string(), serde_json::json!("Mex Player"));
                        }
                        act["assets"] = serde_json::Value::Object(assets);

                        if current_state.duration > 0.0 {
                            let cur = current_state.current_time.max(0.0) as u64;
                            let dur = current_state.duration as u64;
                            let start_ts = now_sec.saturating_sub(cur);
                            let end_ts = start_ts + dur;
                            act["timestamps"] = serde_json::json!({
                                "start": start_ts,
                                "end": end_ts
                            });
                        } else {
                            // Live stream / Radio: retain track_start_timestamp so timer doesn't reset
                            act["timestamps"] = serde_json::json!({
                                "start": if track_start_timestamp > 0 { track_start_timestamp } else { now_sec }
                            });
                        }

                        act["buttons"] = serde_json::json!([
                            {
                                "label": "Слушать в Mex Player",
                                "url": "https://vk.com/audio"
                            }
                        ]);

                        serde_json::Value::Object(act.as_object().unwrap().clone())
                    } else {
                        last_track_title.clear();
                        last_track_artist.clear();
                        track_start_timestamp = 0;
                        serde_json::Value::Null
                    };

                    let packet = serde_json::json!({
                        "cmd": "SET_ACTIVITY",
                        "args": {
                            "pid": std::process::id(),
                            "activity": activity
                        },
                        "nonce": format!("{}", now_sec)
                    })
                    .to_string();

                    let send_ok = send_ipc_frame(file, 1, &packet).is_ok();
                    let read_ok = if send_ok {
                        read_ipc_frame(file).is_ok()
                    } else {
                        false
                    };

                    if !send_ok || !read_ok {
                        // Broken pipe or Discord closed
                        pipe_file = None;
                        is_discord_connected = false;
                        status_callback(false);
                    }
                }
            }

            wait_signal(&wake_signal, Duration::from_secs(5), &mut last_wake_seq);
        }
    });
}
