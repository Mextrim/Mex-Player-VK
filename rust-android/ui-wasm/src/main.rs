use dioxus::prelude::*;
use gloo_net::http::Request;
use gloo_timers::future::TimeoutFuture;
use js_sys::{Array, Function, Reflect};
use serde::{Deserialize, Serialize};
use wasm_bindgen::closure::Closure;
use wasm_bindgen::{JsCast, JsValue};
use web_sys::HtmlAudioElement;

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
struct Track {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    owner_id: i64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    artist: String,
    #[serde(default)]
    album: String,
    #[serde(default)]
    duration: u64,
    #[serde(default)]
    url: String,
    #[serde(default)]
    src: String,
    #[serde(default)]
    cover: String,
    #[serde(default)]
    is_local: bool,
    #[serde(default)]
    is_radio: bool,
    #[serde(default)]
    station_id: String,
    #[serde(default)]
    cache_key: String,
    #[serde(default)]
    cached: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
struct RadioStation {
    #[serde(default)]
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    subtitle: String,
    #[serde(default)]
    genre: String,
    #[serde(default)]
    badge: String,
    #[serde(default)]
    cover: String,
    #[serde(default)]
    src: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
struct Playlist {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    owner_id: i64,
    #[serde(default)]
    access_key: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    count: usize,
    #[serde(default)]
    year: i64,
    #[serde(default)]
    is_album: bool,
    #[serde(default)]
    cover: String,
}

#[derive(Debug, Deserialize)]
struct TrackReply {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    error: String,
    #[serde(default)]
    tracks: Vec<Track>,
}

#[derive(Debug, Deserialize)]
struct PlaylistReply {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    error: String,
    #[serde(default)]
    playlists: Vec<Playlist>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
struct UpdateInfo {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    current_version: String,
    #[serde(default)]
    latest_version: String,
    #[serde(default)]
    has_update: bool,
    #[serde(default)]
    download_url: String,
    #[serde(default)]
    release_url: String,
    #[serde(default)]
    notes: String,
}

#[derive(Debug, Deserialize)]
struct CacheReply {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    tracks: Vec<Track>,
}

#[derive(Clone, Copy, PartialEq)]
enum Page {
    Home,
    Radio,
    Favorites,
    Charts,
    Music,
    Files,
    Settings,
}

impl Page {
    fn title(self) -> &'static str {
        match self {
            Self::Home => "Главная",
            Self::Radio => "Радио",
            Self::Favorites => "Любимое",
            Self::Charts => "Чарты",
            Self::Music => "Моя музыка",
            Self::Files => "Файлы",
            Self::Settings => "Настройки",
        }
    }

    fn icon(self) -> &'static str {
        match self {
            Self::Home => "⌂",
            Self::Radio => "◉",
            Self::Favorites => "♥",
            Self::Charts => "♨",
            Self::Music => "♫",
            Self::Files => "▤",
            Self::Settings => "⚙",
        }
    }
}

fn main() {
    dioxus::launch(App);
}

#[component]
fn App() -> Element {
    let mut page = use_signal(|| Page::Home);
    let mut query = use_signal(String::new);
    let tracks = use_signal(Vec::<Track>::new);
    let playlists = use_signal(Vec::<Playlist>::new);
    let mut selected_playlist = use_signal(|| None::<Playlist>);
    let radio_stations = use_signal(Vec::<RadioStation>::new);
    let local_tracks = use_signal(Vec::<Track>::new);
    let cached_tracks = use_signal(Vec::<Track>::new);
    let favorites = use_signal(Vec::<Track>::new);
    let current = use_signal(|| None::<Track>);
    let mut playback_queue = use_signal(Vec::<Track>::new);
    let mut shuffled = use_signal(|| false);
    let mut repeat_mode = use_signal(|| 0u8);
    let mut queue_open = use_signal(|| false);
    let loading = use_signal(|| false);
    let mut notice = use_signal(String::new);
    let mut token = use_signal(String::new);
    let vk_connected = use_signal(|| false);
    let mut showing_cache = use_signal(|| false);
    let mut radio_genre = use_signal(String::new);
    let mut theme = use_signal(|| "midnight".to_owned());
    let mut keep_screen_on = use_signal(|| false);
    let mut shake_to_skip = use_signal(|| false);
    let mut haptics_enabled = use_signal(|| true);
    let mut eq_gains = use_signal(|| vec![0i32; 10]);
    let update_info = use_signal(|| None::<UpdateInfo>);
    let checking_update = use_signal(|| false);
    let mut sleep_minutes = use_signal(|| 30u32);
    let mut sleep_active = use_signal(|| false);
    let mut sleep_generation = use_signal(|| 0u64);

    use_effect(move || {
        let queue = playback_queue;
        let current_track = current;
        let mut page = page;
        let shuffled = shuffled;
        let repeat_mode = repeat_mode;
        let mut queue_open = queue_open;
        let control = Closure::<dyn FnMut(web_sys::Event)>::new(move |event: web_sys::Event| {
            let command = Reflect::get(event.as_ref(), &JsValue::from_str("detail"))
                .ok()
                .and_then(|value| value.as_string())
                .unwrap_or_default();
            match command.as_str() {
                "toggle" | "pause" => {
                    if let Some(audio) = web_sys::window()
                        .and_then(|window| window.document())
                        .and_then(|document| document.get_element_by_id("rust-player"))
                        .and_then(|element| element.dyn_into::<HtmlAudioElement>().ok())
                    {
                        if command == "toggle" && audio.paused() {
                            let _ = audio.play();
                        } else if !audio.paused() {
                            let _ = audio.pause();
                        }
                    }
                }
                "next" => advance_track(queue, current_track, true, shuffled(), repeat_mode() == 1),
                "previous" => advance_track(queue, current_track, false, shuffled(), repeat_mode() == 1),
                _ => {}
            }
        });
        if let Some(window) = web_sys::window() {
            let _ = window.add_event_listener_with_callback(
                "mex-player-control",
                control.as_ref().unchecked_ref(),
            );
            let back = Closure::<dyn FnMut() -> bool>::new(move || {
                if queue_open() {
                    queue_open.set(false);
                    true
                } else if page() == Page::Home {
                    false
                } else {
                    page.set(Page::Home);
                    true
                }
            });
            let _ = Reflect::set(
                window.as_ref(),
                &JsValue::from_str("mexPlayerBack"),
                back.as_ref(),
            );
            back.forget();
        }
        control.forget();
    });

    use_effect(move || {
        let mut tracks = tracks;
        let mut loading = loading;
        let mut favorites = favorites;
        let mut vk_connected = vk_connected;
        let mut theme = theme;
        let mut keep_screen_on = keep_screen_on;
        let mut shake_to_skip = shake_to_skip;
        let mut haptics_enabled = haptics_enabled;
        let mut eq_gains = eq_gains;
        if let Some(storage) =
            web_sys::window().and_then(|window| window.local_storage().ok().flatten())
        {
            if let Ok(Some(saved_theme)) = storage.get_item("mexplayer-rust-theme") {
                theme.set(saved_theme);
            }
            if let Ok(Some(enabled)) = storage.get_item("mexplayer-rust-keep-screen-on") {
                let value = enabled == "true";
                keep_screen_on.set(value);
                let _ = native_call("setKeepScreenOn", &[JsValue::from_bool(value)]);
            }
            if let Ok(Some(enabled)) = storage.get_item("mexplayer-rust-shake-to-skip") {
                let value = enabled == "true";
                shake_to_skip.set(value);
                let _ = native_call("setShakeToSkip", &[JsValue::from_bool(value)]);
            }
            if let Ok(Some(enabled)) = storage.get_item("mexplayer-rust-haptics") {
                let value = enabled == "true";
                haptics_enabled.set(value);
                let _ = native_call("setHapticEnabled", &[JsValue::from_bool(value)]);
            }
            if let Ok(Some(saved_eq)) = storage.get_item("mexplayer-rust-equalizer") {
                if let Ok(values) = serde_json::from_str::<Vec<i32>>(&saved_eq) {
                    if values.len() == 10 {
                        eq_gains.set(values.clone());
                        let native_values = gains_to_native_string(&values);
                        let _ = native_call("setNativeEq", &[JsValue::from_str(&native_values)]);
                    }
                }
            }
            if let Ok(Some(saved)) = storage.get_item("mexplayer-rust-favorites") {
                if let Ok(items) = serde_json::from_str::<Vec<Track>>(&saved) {
                    favorites.set(items);
                }
            }
        }
        spawn(async move {
            loading.set(true);
            vk_connected.set(fetch_vk_connected().await.unwrap_or(false));
            match fetch_tracks("/api/vk_charts?kind=top100".to_owned()).await {
                Ok(items) => tracks.set(items),
                Err(message) => {
                    log_message(&message);
                    notice.set(message);
                }
            }
            loading.set(false);
        });
    });

    let visible_tracks = match page() {
        Page::Favorites => favorites(),
        Page::Files => {
            if showing_cache() {
                cached_tracks()
            } else {
                local_tracks()
            }
        }
        _ => tracks(),
    };
    let search = query().trim().to_lowercase();
    let visible_stations = radio_stations()
        .into_iter()
        .filter(|station| radio_genre().is_empty() || station.genre == radio_genre())
        .filter(|station| {
            search.is_empty()
                || station.title.to_lowercase().contains(&search)
                || station.subtitle.to_lowercase().contains(&search)
                || station.genre.to_lowercase().contains(&search)
        })
        .collect::<Vec<_>>();

    rsx! {
        main { class: "app-shell", "data-theme": "{theme}",
            header { class: "topbar",
                button { class: "brand", onclick: move |_| page.set(Page::Home), "M" }
                div { class: "brand-copy",
                    strong { "Mex Player" }
                    span { "Rust edition · {APP_VERSION}" }
                }
                label { class: "search-box",
                    span { "⌕" }
                    input {
                        value: "{query}",
                        placeholder: "Поиск треков и артистов",
                        oninput: move |event| query.set(event.value()),
                        onkeydown: move |event| {
                            if event.key() == Key::Enter {
                                let q = query().trim().to_owned();
                                if !q.is_empty() {
                                    if page() == Page::Radio {
                                        notice.set(format!("Радио: {q}"));
                                        return;
                                    }
                                    let mut tracks = tracks;
                                    let mut loading = loading;
                                    let mut notice = notice;
                                    spawn(async move {
                                        loading.set(true);
                                        match fetch_tracks(format!("/api/vk_search?q={}", urlencoding::encode(&q))).await {
                                            Ok(items) => { tracks.set(items); notice.set(format!("Результаты поиска: {q}")); }
                                            Err(message) => notice.set(message),
                                        }
                                        loading.set(false);
                                    });
                                    page.set(Page::Charts);
                                }
                            }
                        }
                    }
                    button {
                        class: "search-action",
                        aria_label: "Искать",
                        onclick: move |_| {
                            let q = query().trim().to_owned();
                            if !q.is_empty() {
                                if page() == Page::Radio {
                                    notice.set(format!("Радио: {q}"));
                                    return;
                                }
                                let mut tracks = tracks;
                                let mut loading = loading;
                                let mut notice = notice;
                                spawn(async move {
                                    loading.set(true);
                                    match fetch_tracks(format!("/api/vk_search?q={}", urlencoding::encode(&q))).await {
                                        Ok(items) => { tracks.set(items); notice.set(format!("Результаты поиска: {q}")); }
                                        Err(message) => notice.set(message),
                                    }
                                    loading.set(false);
                                });
                                page.set(Page::Charts);
                            }
                        },
                        "Найти"
                    }
                }
            }

            section { class: "content",
                div { class: "page-heading",
                    div {
                        p { class: "eyebrow", "MEX PLAYER / ANDROID" }
                        h1 { "{page().title()}" }
                        p { class: "page-subtitle", "Управляй музыкой в одном месте" }
                    }
                    button {
                        class: "refresh-button",
                        onclick: move |_| {
                            let mut tracks = tracks;
                            let mut loading = loading;
                            let mut notice = notice;
                            spawn(async move {
                                loading.set(true);
                                match fetch_tracks("/api/vk_charts?kind=top100".to_owned()).await {
                                    Ok(items) => { tracks.set(items); notice.set("Чарт обновлён".to_owned()); }
                                    Err(message) => notice.set(message),
                                }
                                loading.set(false);
                            });
                        },
                        "↻ Обновить"
                    }
                }

                if !notice().is_empty() {
                    div { class: "notice", "{notice()}" }
                }

                if page() == Page::Home {
                    section { class: "hero-card",
                        div { class: "hero-glow" }
                        div { class: "hero-content",
                            p { class: "eyebrow", "НОВОЕ · ТВОЁ ФМ 24/7" }
                            h2 { "Радио, которое точно тебе понравится" }
                            p { "Включай прямой эфир ТВОЁ ФМ одним касанием — музыка всегда с тобой." }
                            button { class: "primary-button radio-cta", onclick: move |_| toggle_station(tvoe_fm_station(), current),
                                if current().as_ref().map(|track| track.is_radio && track.station_id == "tvoefm").unwrap_or(false) { "ТВОЁ ФМ · В ЭФИРЕ" } else { "▶  Слушать ТВОЁ ФМ" }
                            }
                            button { class: "hero-chart-link", onclick: move |_| page.set(Page::Charts), "Перейти к чартам VK →" }
                        }
                        div { class: "hero-station-art",
                            img { src: "https://tvoefm.fun/assets/og-cover.png", alt: "ТВОЁ ФМ" }
                            span { "● LIVE 24/7" }
                        }
                    }
                }

                if page() == Page::Settings {
                    section { class: "settings-panel",
                        div { class: "settings-card-heading",
                            div { class: "settings-icon", "VK" }
                            div { h2 { "Музыка ВКонтакте" } p { "Вход через VK ID откроется в безопасном окне." } }
                        }
                        div { class: if vk_connected() { "connection-state connected" } else { "connection-state" },
                            span { class: "connection-dot" }
                            strong { if vk_connected() { "Аккаунт подключён" } else { "Аккаунт не подключён" } }
                        }
                        if vk_connected() {
                            div { class: "settings-actions",
                                button { class: "primary-button", onclick: move |_| {
                                    let mut loading = loading;
                                    let mut notice = notice;
                                    spawn(async move {
                                        loading.set(true);
                                        match Request::get("/api/fetch_vk_tracks").send().await {
                                            Ok(response) if response.ok() => notice.set("Обновление медиатеки VK запущено".to_owned()),
                                            _ => notice.set("Не удалось обновить медиатеку VK".to_owned()),
                                        }
                                        loading.set(false);
                                    });
                                }, "Обновить медиатеку" }
                                button { class: "secondary-button", onclick: move |_| {
                                    let mut vk_connected = vk_connected;
                                    let mut tracks = tracks;
                                    let mut playlists = playlists;
                                    let mut notice = notice;
                                    spawn(async move {
                                        match Request::get("/api/disconnect_vk").send().await {
                                            Ok(response) if response.ok() => {
                                                vk_connected.set(false);
                                                tracks.set(Vec::new());
                                                playlists.set(Vec::new());
                                                notice.set("Аккаунт VK отключён".to_owned());
                                            }
                                            _ => notice.set("Не удалось отключить VK".to_owned()),
                                        }
                                    });
                                }, "Отключить" }
                            }
                        } else {
                            button {
                                class: "primary-button",
                                onclick: move |_| {
                                    if native_call("openVkLogin", &[]).is_none() {
                                        notice.set("Вход VK ID доступен в приложении на Android".to_owned());
                                    }
                                },
                                "Подключить VK ID"
                            }
                            details { class: "manual-token",
                                summary { "Подключить вручную" }
                                input { class: "token-input", value: "{token}", placeholder: "Токен VK", oninput: move |event| token.set(event.value()) }
                                button { class: "secondary-button", onclick: move |_| {
                                    let value = token().trim().to_owned();
                                    let mut notice = notice;
                                    let mut vk_connected = vk_connected;
                                    if value.is_empty() {
                                        notice.set("Вставь токен VK перед сохранением".to_owned());
                                        return;
                                    }
                                    spawn(async move {
                                        let body = serde_json::json!({"token": value, "connected": true, "tracks": []}).to_string();
                                        match Request::post("/api/save_token").header("Content-Type", "application/json").body(body).unwrap().send().await {
                                            Ok(_) => { vk_connected.set(true); notice.set("Токен сохранён. Загружаем музыку VK…".to_owned()); }
                                            Err(_) => notice.set("Не удалось связаться с приложением".to_owned()),
                                        }
                                    });
                                }, "Сохранить токен" }
                            }
                        }
                    }
                    section { class: "settings-panel",
                        h2 { "Оформление" }
                        p { "Выбери цветовую тему. Настройка сохраняется на телефоне." }
                        div { class: "theme-grid",
                            for (id, name, color) in [("midnight", "Mex Midnight", "#7654e8"), ("cyberpunk", "Cyberpunk", "#ff3e9d"), ("emerald", "Emerald", "#35c990"), ("ocean", "Ocean", "#26c8db")] {
                                button { class: if theme() == id { "theme-option selected" } else { "theme-option" }, onclick: move |_| {
                                    theme.set(id.to_owned());
                                    if let Some(storage) = web_sys::window().and_then(|window| window.local_storage().ok().flatten()) {
                                        let _ = storage.set_item("mexplayer-rust-theme", id);
                                    }
                                    let _ = native_call("setSystemBarColor", &[JsValue::from_str("#101016"), JsValue::from_bool(false)]);
                                },
                                    span { class: "theme-swatch", style: "background:{color}" }
                                    span { "{name}" }
                                    if theme() == id { span { class: "theme-checkmark", "✓" } }
                                }
                            }
                        }
                    }
                    section { class: "settings-panel",
                        h2 { "Эквалайзер" }
                        p { "Настрой звук для этого устройства." }
                        div { class: "equalizer-grid",
                            for (index, band) in ["32", "64", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"].iter().enumerate() {
                                label { class: "equalizer-band",
                                    span { "{band}" }
                                    input { type: "range", min: "-12", max: "12", step: "1", value: "{eq_gains()[index]}", oninput: move |event| {
                                        let mut gains = eq_gains();
                                        gains[index] = event.value().parse::<i32>().unwrap_or(0);
                                        eq_gains.set(gains.clone());
                                        let native_values = gains_to_native_string(&gains);
                                        let _ = native_call("setNativeEq", &[JsValue::from_str(&native_values)]);
                                        if let Some(storage) = web_sys::window().and_then(|window| window.local_storage().ok().flatten()) {
                                            if let Ok(serialized) = serde_json::to_string(&gains) { let _ = storage.set_item("mexplayer-rust-equalizer", &serialized); }
                                        }
                                    } }
                                    strong { "{eq_gains()[index]} dB" }
                                }
                            }
                        }
                        button { class: "secondary-button", onclick: move |_| {
                            let gains = vec![0i32; 10];
                            eq_gains.set(gains.clone());
                            if let Ok(serialized) = serde_json::to_string(&gains) {
                                let native_values = gains_to_native_string(&gains);
                                let _ = native_call("setNativeEq", &[JsValue::from_str(&native_values)]);
                                if let Some(storage) = web_sys::window().and_then(|window| window.local_storage().ok().flatten()) { let _ = storage.set_item("mexplayer-rust-equalizer", &serialized); }
                            }
                        }, "Сбросить эквалайзер" }
                    }
                    section { class: "settings-panel",
                        h2 { "Воспроизведение" }
                        p { "Управление звуком и поведением плеера на Android." }
                        div { class: "settings-toggle-list",
                            button { class: if keep_screen_on() { "settings-toggle on" } else { "settings-toggle" }, onclick: move |_| {
                                let enabled = !keep_screen_on();
                                keep_screen_on.set(enabled);
                                let _ = native_call("setKeepScreenOn", &[JsValue::from_bool(enabled)]);
                                if let Some(storage) = web_sys::window().and_then(|window| window.local_storage().ok().flatten()) { let _ = storage.set_item("mexplayer-rust-keep-screen-on", if enabled { "true" } else { "false" }); }
                            }, span { "Не выключать экран при воспроизведении" } span { class: "toggle-indicator" } }
                            button { class: if shake_to_skip() { "settings-toggle on" } else { "settings-toggle" }, onclick: move |_| {
                                let enabled = !shake_to_skip();
                                shake_to_skip.set(enabled);
                                let _ = native_call("setShakeToSkip", &[JsValue::from_bool(enabled)]);
                                if let Some(storage) = web_sys::window().and_then(|window| window.local_storage().ok().flatten()) { let _ = storage.set_item("mexplayer-rust-shake-to-skip", if enabled { "true" } else { "false" }); }
                            }, span { "Переключать трек встряхиванием" } span { class: "toggle-indicator" } }
                            button { class: if haptics_enabled() { "settings-toggle on" } else { "settings-toggle" }, onclick: move |_| {
                                let enabled = !haptics_enabled();
                                haptics_enabled.set(enabled);
                                let _ = native_call("setHapticEnabled", &[JsValue::from_bool(enabled)]);
                                if let Some(storage) = web_sys::window().and_then(|window| window.local_storage().ok().flatten()) { let _ = storage.set_item("mexplayer-rust-haptics", if enabled { "true" } else { "false" }); }
                            }, span { "Виброотклик" } span { class: "toggle-indicator" } }
                        }
                        button { class: "secondary-button", onclick: move |_| { let _ = native_call("openBatterySettings", &[]); }, "Настроить работу в фоне" }
                    }
                    section { class: "settings-panel",
                        h2 { "Таймер сна" }
                        p { "Плеер остановит музыку по окончании выбранного времени." }
                        div { class: "sleep-timer-controls",
                            select { value: "{sleep_minutes}", disabled: sleep_active(), onchange: move |event| sleep_minutes.set(event.value().parse().unwrap_or(30)),
                                option { value: "15", "15 минут" }
                                option { value: "30", "30 минут" }
                                option { value: "45", "45 минут" }
                                option { value: "60", "1 час" }
                                option { value: "90", "1 ч 30 мин" }
                                option { value: "120", "2 часа" }
                            }
                            if sleep_active() {
                                button { class: "secondary-button", onclick: move |_| {
                                    sleep_generation.set(sleep_generation() + 1);
                                    sleep_active.set(false);
                                    notice.set("Таймер сна остановлен".to_owned());
                                }, "Остановить" }
                            } else {
                                button { class: "primary-button", onclick: move |_| {
                                    let generation = sleep_generation() + 1;
                                    sleep_generation.set(generation);
                                    sleep_active.set(true);
                                    notice.set(format!("Таймер сна: {} мин.", sleep_minutes()));
                                    let minutes = sleep_minutes();
                                    let mut sleep_active = sleep_active;
                                    let sleep_generation = sleep_generation;
                                    let mut notice = notice;
                                    spawn(async move {
                                        TimeoutFuture::new(minutes.saturating_mul(60_000)).await;
                                        if sleep_generation() == generation {
                                            if let Some(audio) = web_sys::window()
                                                .and_then(|window| window.document())
                                                .and_then(|document| document.get_element_by_id("rust-player"))
                                                .and_then(|element| element.dyn_into::<HtmlAudioElement>().ok())
                                            { let _ = audio.pause(); }
                                            sleep_active.set(false);
                                            notice.set("Таймер сна остановил воспроизведение".to_owned());
                                        }
                                    });
                                }, "Запустить" }
                            }
                        }
                    }
                    section { class: "settings-panel update-panel",
                        h2 { "Обновление приложения" }
                        p { "Установленная версия: {APP_VERSION}" }
                        button { class: "secondary-button", disabled: checking_update(), onclick: move |_| {
                            let mut checking_update = checking_update;
                            let mut update_info = update_info;
                            let mut notice = notice;
                            spawn(async move {
                                checking_update.set(true);
                                match fetch_update_info().await {
                                    Ok(info) => {
                                        if info.has_update { notice.set(format!("Доступна версия {}", info.latest_version)); }
                                        else { notice.set("Установлена последняя версия".to_owned()); }
                                        update_info.set(Some(info));
                                    }
                                    Err(message) => notice.set(message),
                                }
                                checking_update.set(false);
                            });
                        }, if checking_update() { "Проверяем…" } else { "Проверить обновления" } }
                        if let Some(info) = update_info() {
                            if info.has_update && !info.download_url.is_empty() {
                                p { "Доступна новая версия {info.latest_version}." }
                                if !info.notes.is_empty() { p { class: "update-notes", "{info.notes}" } }
                                button { class: "primary-button", onclick: move |_| {
                                    if native_call("installApkUpdate", &[JsValue::from_str(&info.download_url)]).is_none() {
                                        notice.set("Скачай APK со страницы релиза GitHub".to_owned());
                                    }
                                }, "Скачать и установить" }
                            } else if !info.release_url.is_empty() {
                                button { class: "secondary-button", onclick: move |_| { let _ = native_call("openExternalUrl", &[JsValue::from_str(&info.release_url)]); }, "Открыть релизы на GitHub" }
                            }
                        }
                    }
                } else if page() == Page::Radio {
                    section { class: "radio-section",
                        div { class: "radio-heading",
                            div { p { class: "eyebrow", "ПРЯМОЙ ЭФИР" } h2 { "Радиостанции" } p { class: "page-subtitle", "Любимые станции и эфиры на каждый момент" } }
                            span { class: "station-count", "{visible_stations.len()} станций" }
                        }
                        div { class: "genre-pills",
                            for (genre, label) in [("", "Все"), ("top", "Хиты"), ("club", "Клубное"), ("bass", "Бас"), ("rock", "Рок"), ("chill", "Спокойное"), ("retro", "Ретро")] {
                                button { class: if radio_genre() == genre { "genre-pill selected" } else { "genre-pill" }, onclick: move |_| radio_genre.set(genre.to_owned()), "{label}" }
                            }
                        }
                        if visible_stations.is_empty() {
                            div { class: "empty-panel compact-empty", h3 { "Станции не найдены" }, p { "Попробуй другой запрос или выбери категорию «Все»." } }
                        } else {
                            div { class: "radio-grid",
                                for station in visible_stations.iter().cloned() {
                                    RadioCard {
                                        key: "{station.id}",
                                        station: station.clone(),
                                        is_current: current().as_ref().map(|track| track.is_radio && track.station_id == station.id && track.url == station.src).unwrap_or(false),
                                        on_play: move |selected: RadioStation| toggle_station(selected, current),
                                        on_favorite: move |selected: RadioStation| toggle_favorite(radio_track(selected), favorites),
                                    }
                                }
                            }
                        }
                    }
                } else if page() == Page::Home || page() == Page::Charts || page() == Page::Music || page() == Page::Favorites || page() == Page::Files {
                    section { class: "track-section",
                        div { class: "list-heading",
                            div {
                                h2 { if page() == Page::Favorites { "Избранное" } else if page() == Page::Music { "Моя музыка VK" } else if page() == Page::Files { "Офлайн-кэш" } else { "VK Музыка · Топ 100" } }
                                p { "{visible_tracks.len()} треков" }
                            }
                            if page() == Page::Files {
                                div { class: "file-switcher",
                                    button { class: if !showing_cache() { "selected" } else { "" }, onclick: move |_| showing_cache.set(false), "На телефоне" }
                                    button { class: if showing_cache() { "selected" } else { "" }, onclick: move |_| showing_cache.set(true), "Офлайн-кэш" }
                                }
                                if showing_cache() {
                                    button {
                                        class: "clear-cache-button",
                                        onclick: move |_| {
                                            let mut cached_tracks = cached_tracks;
                                            let mut notice = notice;
                                            spawn(async move {
                                                match Request::post("/api/cache/clear").send().await {
                                                    Ok(response) if response.ok() => {
                                                        cached_tracks.set(Vec::new());
                                                        notice.set("Офлайн-кэш очищен".to_owned());
                                                    }
                                                    _ => notice.set("Не удалось очистить офлайн-кэш".to_owned()),
                                                }
                                            });
                                        },
                                        "Очистить"
                                    }
                                }
                            }
                            if loading() { span { class: "loading-label", "Загружаем…" } }
                        }
                        if page() == Page::Music {
                            div { class: "playlist-shelf",
                                div { class: "playlist-shelf-heading",
                                    div { strong { "Плейлисты и альбомы VK" } span { "{playlists().len()} подборок" } }
                                    button { class: "refresh-button", onclick: move |_| {
                                        let mut playlists = playlists;
                                        let mut notice = notice;
                                        spawn(async move {
                                            match fetch_playlists().await {
                                                Ok(items) => { playlists.set(items); notice.set(String::new()); }
                                                Err(message) => notice.set(message),
                                            }
                                        });
                                    }, "Обновить" }
                                }
                                if playlists().is_empty() {
                                    p { class: "playlist-empty", "Плейлисты появятся после подключения VK." }
                                } else {
                                    div { class: "playlist-grid",
                                        button { class: if selected_playlist().is_none() { "playlist-card selected" } else { "playlist-card" }, onclick: move |_| {
                                            selected_playlist.set(None);
                                            let mut tracks = tracks;
                                            let mut notice = notice;
                                            spawn(async move {
                                                match fetch_user_tracks().await {
                                                    Ok(items) => { tracks.set(items); notice.set("Моя музыка VK".to_owned()); }
                                                    Err(message) => notice.set(message),
                                                }
                                            });
                                        },
                                            div { class: "playlist-cover playlist-cover-default", "♫" }
                                            strong { "Вся моя музыка" }
                                            span { "Треки VK" }
                                        }
                                        for playlist in playlists().iter().cloned() {
                                            PlaylistCard {
                                                key: "{playlist.owner_id}_{playlist.id}",
                                                playlist: playlist.clone(),
                                                selected: selected_playlist().as_ref() == Some(&playlist),
                                                on_select: move |selected: Playlist| {
                                                    selected_playlist.set(Some(selected.clone()));
                                                    let mut tracks = tracks;
                                                    let mut loading = loading;
                                                    let mut notice = notice;
                                                    spawn(async move {
                                                        loading.set(true);
                                                        match fetch_playlist_tracks(&selected).await {
                                                            Ok(items) => { tracks.set(items); notice.set(selected.title.clone()); }
                                                            Err(message) => notice.set(message),
                                                        }
                                                        loading.set(false);
                                                    });
                                                },
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        if visible_tracks.is_empty() && !loading() {
                            div { class: "empty-panel compact-empty",
                                h3 { if page() == Page::Files { "Музыка не найдена" } else { "Пока нет треков" } }
                                p { if page() == Page::Files && !showing_cache() { "Разреши доступ к аудиофайлам телефона или выбери офлайн-кэш." } else { "Подключи VK в настройках или выполни поиск." } }
                                if page() != Page::Files {
                                    button { class: "secondary-button", onclick: move |_| page.set(Page::Settings), "Подключить VK" }
                                }
                            }
                        } else {
                            div { class: "track-list",
                                for (index, track) in visible_tracks.iter().cloned().enumerate() {
                                    TrackRow {
                                        key: "{track.owner_id}_{track.id}_{index}",
                                        track: track.clone(),
                                        position: index + 1,
                                        is_current: current().as_ref() == Some(&track),
                                        on_play: move |selected: Track| {
                                            let queue = match page() {
                                                Page::Favorites => favorites(),
                                                Page::Files => if showing_cache() { cached_tracks() } else { local_tracks() },
                                                _ => tracks(),
                                            };
                                            playback_queue.set(queue);
                                            play_track(selected, current);
                                        },
                                        on_favorite: move |selected: Track| toggle_favorite(selected, favorites),
                                        on_cache: move |selected: Track| {
                                            let mut notice = notice;
                                            let key = format!("{}_{}", selected.owner_id, selected.id);
                                            let url = if selected.url.is_empty() { selected.src.clone() } else { selected.url.clone() };
                                            spawn(async move {
                                                let body = serde_json::json!({"key": key, "url": url, "title": selected.title, "artist": selected.artist, "album": selected.album, "cover": selected.cover, "duration": selected.duration, "id": selected.id, "owner_id": selected.owner_id}).to_string();
                                                match Request::post("/api/cache/save").header("Content-Type", "application/json").body(body).unwrap().send().await {
                                                    Ok(response) => match response.json::<serde_json::Value>().await {
                                                        Ok(value) if value["ok"].as_bool().unwrap_or(false) => notice.set("Трек сохранён для прослушивания офлайн".to_owned()),
                                                        _ => notice.set("Не удалось сохранить трек в офлайн-кэш".to_owned()),
                                                    },
                                                    Err(_) => notice.set("Не удалось сохранить трек в офлайн-кэш".to_owned()),
                                                }
                                            });
                                        },
                                        on_download: move |selected: Track| {
                                            let url = if selected.url.is_empty() { selected.src.clone() } else { selected.url.clone() };
                                            let filename = format!("{} - {}.mp3", selected.artist, selected.title);
                                            if native_call("downloadTrack", &[JsValue::from_str(&url), JsValue::from_str(&filename)]).is_none() {
                                                notice.set("Скачивание MP3 доступно в Android-приложении".to_owned());
                                            } else {
                                                notice.set("Загрузка MP3 началась".to_owned());
                                            }
                                        },
                                        can_delete_cache: page() == Page::Files && showing_cache(),
                                        on_delete_cache: move |selected: Track| {
                                            let mut cached_tracks = cached_tracks;
                                            let mut notice = notice;
                                            let key = if selected.cache_key.is_empty() { format!("{}_{}", selected.owner_id, selected.id) } else { selected.cache_key.clone() };
                                            spawn(async move {
                                                let body = serde_json::json!({"key": key}).to_string();
                                                match Request::post("/api/cache/delete").header("Content-Type", "application/json").body(body).unwrap().send().await {
                                                    Ok(response) => match response.json::<serde_json::Value>().await {
                                                        Ok(value) if value["ok"].as_bool().unwrap_or(false) => {
                                                            cached_tracks.set(cached_tracks().into_iter().filter(|item| item.cache_key != key).collect());
                                                            notice.set("Трек удалён из офлайн-кэша".to_owned());
                                                        }
                                                        _ => notice.set("Не удалось удалить трек из кэша".to_owned()),
                                                    },
                                                    Err(_) => notice.set("Не удалось удалить трек из кэша".to_owned()),
                                                }
                                            });
                                        },
                                        can_add_to_vk: page() == Page::Charts && !track.is_local && track.id != 0 && track.owner_id != 0,
                                        on_add_to_vk: move |selected: Track| {
                                            let mut notice = notice;
                                            spawn(async move {
                                                match add_track_to_vk(&selected).await {
                                                    Ok(()) => notice.set(format!("Добавлено в музыку VK: {}", selected.title)),
                                                    Err(message) => notice.set(message),
                                                }
                                            });
                                        },
                                    }
                                }
                            }
                        }
                    }
                }
            }

            footer { class: if current().is_some() { "player-bar" } else { "player-bar player-bar-hidden" },
                    div { class: "player-track",
                        if let Some(track) = current() {
                            if track.cover.is_empty() { div { class: "cover-placeholder", "M" } }
                            else { img { class: "cover", src: "{track.cover}", alt: "" } }
                            div { class: "player-meta",
                                strong { "{track.title}" }
                                span { "{track.artist}" }
                            }
                        } else {
                            div { class: "cover-placeholder", "M" }
                            div { class: "player-meta", strong { "Mex Player" } span { "Выбери трек" } }
                        }
                    }
                    audio {
                        id: "rust-player",
                        controls: true,
                        src: current().map(|track| if track.url.is_empty() { track.src } else { track.url }).unwrap_or_default(),
                        onplay: move |_| { if let Some(track) = current() { notify_playback(&track, true); } },
                        onpause: move |_| { if let Some(track) = current() { notify_playback(&track, false); } },
                        onended: move |_| {
                            if repeat_mode() == 2 {
                                if let Some(track) = current() { play_track(track, current); }
                            } else {
                                advance_track(playback_queue, current, true, shuffled(), repeat_mode() == 1);
                            }
                        },
                    }
                    div { class: "player-skip-controls",
                        button { class: if shuffled() { "transport-toggle on" } else { "transport-toggle" }, title: "Перемешать", onclick: move |_| shuffled.set(!shuffled()), "⤨" }
                        button { class: if repeat_mode() > 0 { "transport-toggle on" } else { "transport-toggle" }, title: if repeat_mode() == 2 { "Повтор трека" } else if repeat_mode() == 1 { "Повтор очереди" } else { "Повтор выключен" }, onclick: move |_| repeat_mode.set((repeat_mode() + 1) % 3), if repeat_mode() == 2 { "↻¹" } else { "↻" } }
                        button { title: "Предыдущий трек", onclick: move |_| advance_track(playback_queue, current, false, shuffled(), repeat_mode() == 1), "‹" }
                        button { title: "Следующий трек", onclick: move |_| advance_track(playback_queue, current, true, shuffled(), repeat_mode() == 1), "›" }
                        button { title: "Очередь", onclick: move |_| queue_open.set(true), "☷" }
                    }
            }

            if queue_open() {
                div { class: "queue-overlay",
                    button { class: "queue-scrim", aria_label: "Закрыть очередь", onclick: move |_| queue_open.set(false) }
                    section { class: "queue-drawer",
                        div { class: "queue-heading", div { strong { "Очередь воспроизведения" } span { "{playback_queue().len()} треков" } } button { class: "icon-button", title: "Закрыть", onclick: move |_| queue_open.set(false), "×" } }
                        if playback_queue().is_empty() {
                            p { class: "playlist-empty", "Очередь появится после запуска трека из списка." }
                        } else {
                            for (index, queued_track) in playback_queue().iter().cloned().enumerate() {
                                button { class: if current().as_ref() == Some(&queued_track) { "queue-item playing" } else { "queue-item" }, onclick: move |_| {
                                    play_track(queued_track.clone(), current);
                                    queue_open.set(false);
                                },
                                    span { class: "queue-index", "{index + 1:02}" }
                                    if queued_track.cover.is_empty() { div { class: "cover-placeholder queue-cover", "M" } } else { img { class: "queue-cover", src: "{queued_track.cover}", alt: "" } }
                                    span { class: "queue-track-meta", strong { "{queued_track.title}" } span { "{queued_track.artist}" } }
                                }
                            }
                        }
                    }
                }
            }

            nav { class: "bottom-nav",
                for item in [Page::Home, Page::Radio, Page::Favorites, Page::Charts, Page::Music, Page::Files, Page::Settings] {
                    button {
                        class: if page() == item { "nav-item active" } else { "nav-item" },
                        onclick: move |_| {
                            page.set(item);
                            if item == Page::Radio {
                                let mut radio_stations = radio_stations;
                                let mut notice = notice;
                                radio_stations.set(Vec::new());
                                spawn(async move {
                                    match fetch_radio_stations().await {
                                        Ok(stations) => { radio_stations.set(stations); notice.set(String::new()); }
                                        Err(message) => notice.set(message),
                                    }
                                });
                            } else if item == Page::Music {
                                let mut playlists = playlists;
                                let mut tracks = tracks;
                                let mut notice = notice;
                                let mut loading = loading;
                                let mut selected_playlist = selected_playlist;
                                selected_playlist.set(None);
                                tracks.set(Vec::new());
                                spawn(async move {
                                    loading.set(true);
                                    match fetch_playlists().await {
                                        Ok(items) => playlists.set(items),
                                        Err(message) => notice.set(message),
                                    }
                                    match fetch_user_tracks().await {
                                        Ok(items) => { tracks.set(items); notice.set(String::new()); }
                                        Err(message) => notice.set(message),
                                    }
                                    loading.set(false);
                                });
                            } else if item == Page::Files {
                                let mut cached_tracks = cached_tracks;
                                let mut local_tracks = local_tracks;
                                let mut notice = notice;
                                let mut loading = loading;
                                cached_tracks.set(Vec::new());
                                local_tracks.set(fetch_local_tracks());
                                showing_cache.set(false);
                                spawn(async move {
                                    loading.set(true);
                                    match fetch_cache_tracks().await {
                                        Ok(items) => { cached_tracks.set(items); notice.set(String::new()); }
                                        Err(message) => notice.set(message),
                                    }
                                    loading.set(false);
                                });
                            }
                        },
                        span { class: "nav-icon", "{item.icon()}" }
                        span { "{item.title()}" }
                    }
                }
            }
        }
    }
}

#[component]
fn RadioCard(
    station: RadioStation,
    is_current: bool,
    on_play: EventHandler<RadioStation>,
    on_favorite: EventHandler<RadioStation>,
) -> Element {
    let play_station = station.clone();
    let favorite_station = station.clone();
    rsx! {
        article { class: if is_current { "radio-card playing" } else { "radio-card" },
            button { class: "station-main", onclick: move |_| on_play.call(play_station.clone()),
                img { class: "station-cover", src: "{station.cover}", alt: "" }
                div { class: "station-copy",
                    div { class: "station-tag-row",
                        span { class: "station-badge", "{station.badge}" }
                        if is_current { span { class: "live-dot", "● В ЭФИРЕ" } }
                    }
                    strong { "{station.title}" }
                    span { "{station.subtitle}" }
                }
            }
            div { class: "station-actions",
                button { class: "station-like", title: "Добавить в избранное", onclick: move |_| on_favorite.call(favorite_station.clone()), "♡" }
                button { class: "station-play", title: "Слушать эфир", onclick: move |_| on_play.call(station.clone()), if is_current { "Ⅱ" } else { "▶" } }
            }
        }
    }
}

#[component]
fn PlaylistCard(playlist: Playlist, selected: bool, on_select: EventHandler<Playlist>) -> Element {
    let selected_playlist = playlist.clone();
    rsx! {
        button {
            class: if selected { "playlist-card selected" } else { "playlist-card" },
            onclick: move |_| on_select.call(selected_playlist.clone()),
            if playlist.cover.is_empty() {
                div { class: "playlist-cover playlist-cover-default", "♫" }
            } else {
                img { class: "playlist-cover", src: "{playlist.cover}", alt: "" }
            }
            strong { "{playlist.title}" }
            span { if playlist.year > 0 { "{playlist.count} треков · {playlist.year}" } else { "{playlist.count} треков" } }
        }
    }
}

#[component]
fn TrackRow(
    track: Track,
    position: usize,
    is_current: bool,
    on_play: EventHandler<Track>,
    on_favorite: EventHandler<Track>,
    on_cache: EventHandler<Track>,
    on_download: EventHandler<Track>,
    can_delete_cache: bool,
    on_delete_cache: EventHandler<Track>,
    can_add_to_vk: bool,
    on_add_to_vk: EventHandler<Track>,
) -> Element {
    let selected = track.clone();
    let favorited = track.clone();
    let cache_item = track.clone();
    let download_item = track.clone();
    let play_item = track.clone();
    let delete_item = track.clone();
    let vk_item = track.clone();
    rsx! {
        article { class: if is_current { "track-row playing" } else { "track-row" },
            span { class: "track-number", "{position:02}" }
            if track.cover.is_empty() { div { class: "cover-placeholder small-cover", "M" } }
            else { img { class: "cover small-cover", src: "{track.cover}", alt: "" } }
            button { class: "track-info", onclick: move |_| on_play.call(selected.clone()),
                strong { "{track.title}" }
                span { "{track.artist}" }
            }
            span { class: "track-duration", "{format_duration(track.duration)}" }
            button { class: "icon-button", title: "Добавить или убрать из избранного", onclick: move |_| on_favorite.call(favorited.clone()), "♡" }
            if !track.is_local && !track.is_radio && !track.url.is_empty() {
                if !track.cached { button { class: "icon-button", title: "Сохранить для офлайн", onclick: move |_| on_cache.call(cache_item.clone()), "⇩" } }
                button { class: "icon-button", title: "Скачать MP3", onclick: move |_| on_download.call(download_item.clone()), "↓" }
            }
            if can_delete_cache { button { class: "icon-button cache-delete", title: "Удалить из офлайн-кэша", onclick: move |_| on_delete_cache.call(delete_item.clone()), "×" } }
            if can_add_to_vk { button { class: "icon-button vk-add-button", title: "Добавить в музыку VK", onclick: move |_| on_add_to_vk.call(vk_item.clone()), "+" } }
            button { class: "play-button", title: "Слушать", onclick: move |_| on_play.call(play_item.clone()), "▶" }
        }
    }
}

async fn fetch_tracks(url: String) -> Result<Vec<Track>, String> {
    let response = Request::get(&url)
        .send()
        .await
        .map_err(|_| "Не удалось подключиться к локальному API".to_owned())?;
    let reply: TrackReply = response
        .json()
        .await
        .map_err(|_| "Сервер вернул некорректный ответ".to_owned())?;
    if reply.ok {
        Ok(reply.tracks)
    } else if reply.error == "no_token" {
        Err("Подключи токен VK в настройках, чтобы получить музыку".to_owned())
    } else {
        Err("Не удалось загрузить музыку VK".to_owned())
    }
}

async fn fetch_radio_stations() -> Result<Vec<RadioStation>, String> {
    let response = Request::get("/api/radio_stations")
        .send()
        .await
        .map_err(|_| "Не удалось загрузить каталог радиостанций".to_owned())?;
    response
        .json()
        .await
        .map_err(|_| "Сервер вернул некорректный каталог радиостанций".to_owned())
}

async fn fetch_user_tracks() -> Result<Vec<Track>, String> {
    let response = Request::get("/api/session")
        .send()
        .await
        .map_err(|_| "Не удалось загрузить медиатеку VK".to_owned())?;
    let value: serde_json::Value = response
        .json()
        .await
        .map_err(|_| "Сервер вернул некорректный ответ".to_owned())?;
    if !value["connected"].as_bool().unwrap_or(false) {
        return Err("Сначала подключи токен VK в настройках".to_owned());
    }
    serde_json::from_value(value["tracks"].clone())
        .map_err(|_| "Не удалось прочитать медиатеку VK".to_owned())
}

async fn fetch_vk_connected() -> Result<bool, String> {
    let response = Request::get("/api/session")
        .send()
        .await
        .map_err(|_| "Не удалось проверить подключение VK".to_owned())?;
    let value: serde_json::Value = response
        .json()
        .await
        .map_err(|_| "Сервер вернул некорректный статус VK".to_owned())?;
    Ok(value["connected"].as_bool().unwrap_or(false))
}

async fn fetch_update_info() -> Result<UpdateInfo, String> {
    let response = Request::get("/api/check_update")
        .send()
        .await
        .map_err(|_| "Не удалось проверить обновления".to_owned())?;
    let info: UpdateInfo = response
        .json()
        .await
        .map_err(|_| "GitHub вернул некорректный ответ".to_owned())?;
    if info.ok {
        Ok(info)
    } else {
        Err("Не удалось получить сведения о релизе GitHub".to_owned())
    }
}

async fn add_track_to_vk(track: &Track) -> Result<(), String> {
    let body = serde_json::json!({"owner_id": track.owner_id, "audio_id": track.id}).to_string();
    let response = Request::post("/api/vk_add")
        .header("Content-Type", "application/json")
        .body(body)
        .map_err(|_| "Не удалось подготовить запрос VK".to_owned())?
        .send()
        .await
        .map_err(|_| "Не удалось связаться с VK".to_owned())?;
    let value: serde_json::Value = response
        .json()
        .await
        .map_err(|_| "VK вернул некорректный ответ".to_owned())?;
    if value["ok"].as_bool().unwrap_or(false) {
        Ok(())
    } else if value["error"] == "no_token" {
        Err("Подключи аккаунт VK в настройках, чтобы добавлять треки".to_owned())
    } else {
        Err("VK не удалось добавить этот трек".to_owned())
    }
}

async fn fetch_playlists() -> Result<Vec<Playlist>, String> {
    let response = Request::get("/api/vk_playlists")
        .send()
        .await
        .map_err(|_| "Не удалось загрузить плейлисты VK".to_owned())?;
    let reply: PlaylistReply = response
        .json()
        .await
        .map_err(|_| "Сервер вернул некорректный список плейлистов".to_owned())?;
    if reply.ok {
        Ok(reply.playlists)
    } else if reply.error == "no_token" {
        Err("Подключи VK в настройках, чтобы открыть плейлисты".to_owned())
    } else {
        Err("Не удалось загрузить плейлисты VK".to_owned())
    }
}

async fn fetch_playlist_tracks(playlist: &Playlist) -> Result<Vec<Track>, String> {
    let url = format!(
        "/api/vk_playlist_tracks?owner_id={}&album_id={}&access_key={}",
        playlist.owner_id,
        playlist.id,
        urlencoding::encode(&playlist.access_key)
    );
    fetch_tracks(url).await
}

async fn fetch_cache_tracks() -> Result<Vec<Track>, String> {
    let response = Request::get("/api/cache/list")
        .send()
        .await
        .map_err(|_| "Не удалось открыть офлайн-кэш".to_owned())?;
    let reply: CacheReply = response
        .json()
        .await
        .map_err(|_| "Сервер вернул некорректный ответ".to_owned())?;
    if reply.ok {
        Ok(reply.tracks)
    } else {
        Err("Не удалось открыть офлайн-кэш".to_owned())
    }
}

fn fetch_local_tracks() -> Vec<Track> {
    let json = native_call("getLocalMusic", &[])
        .and_then(|value| value.as_string())
        .unwrap_or_else(|| "[]".to_owned());
    serde_json::from_str(&json).unwrap_or_default()
}

fn native_call(name: &str, args: &[JsValue]) -> Option<JsValue> {
    let global = js_sys::global();
    let bridge = Reflect::get(&global, &JsValue::from_str("MexAndroid")).ok()?;
    if bridge.is_null() || bridge.is_undefined() {
        return None;
    }
    let function = Reflect::get(&bridge, &JsValue::from_str(name))
        .ok()?
        .dyn_into::<Function>()
        .ok()?;
    let arguments = Array::new();
    for arg in args {
        arguments.push(arg);
    }
    function.apply(&bridge, &arguments).ok()
}

fn radio_track(station: RadioStation) -> Track {
    Track {
        title: station.title,
        artist: station.subtitle,
        url: station.src.clone(),
        src: station.src,
        cover: station.cover,
        is_radio: true,
        station_id: station.id,
        ..Track::default()
    }
}

fn tvoe_fm_station() -> RadioStation {
    RadioStation {
        id: "tvoefm".to_owned(),
        title: "ТВОЁ ФМ".to_owned(),
        subtitle: "Твоё радио, которое точно тебе понравится".to_owned(),
        genre: "top".to_owned(),
        badge: "LIVE 24/7".to_owned(),
        cover: "https://tvoefm.fun/assets/og-cover.png".to_owned(),
        src: "https://tvoefm.fun/stream".to_owned(),
    }
}

fn toggle_station(station: RadioStation, current: Signal<Option<Track>>) {
    let selected = radio_track(station);
    if current().as_ref() == Some(&selected) {
        if let Some(audio) = web_sys::window()
            .and_then(|window| window.document())
            .and_then(|document| document.get_element_by_id("rust-player"))
            .and_then(|element| element.dyn_into::<HtmlAudioElement>().ok())
        {
            if audio.paused() {
                let _ = audio.play();
            } else {
                let _ = audio.pause();
            }
        }
    } else {
        play_track(selected, current);
    }
}

fn toggle_favorite(track: Track, mut favorites: Signal<Vec<Track>>) {
    let mut values = favorites();
    let exists = |entry: &Track| {
        if track.is_radio || entry.is_radio {
            track.is_radio && entry.is_radio && track.station_id == entry.station_id
        } else {
            track.id == entry.id && track.owner_id == entry.owner_id
        }
    };
    if values.iter().any(exists) {
        values.retain(|entry| !exists(entry));
    } else {
        values.push(track);
    }
    if let Ok(serialized) = serde_json::to_string(&values) {
        if let Some(storage) =
            web_sys::window().and_then(|window| window.local_storage().ok().flatten())
        {
            let _ = storage.set_item("mexplayer-rust-favorites", &serialized);
        }
    }
    favorites.set(values);
}

fn notify_playback(track: &Track, playing: bool) {
    let _ = native_call(
        "updatePlaybackFull",
        &[
            JsValue::from_str(&track.title),
            JsValue::from_str(&track.artist),
            JsValue::from_bool(playing),
            JsValue::from_bool(track.is_radio),
            JsValue::from_str(&track.cover),
            JsValue::from_f64(track.duration as f64),
        ],
    );
}

fn gains_to_native_string(gains: &[i32]) -> String {
    gains
        .iter()
        .map(i32::to_string)
        .collect::<Vec<_>>()
        .join(",")
}

fn play_track(track: Track, mut current: Signal<Option<Track>>) {
    notify_playback(&track, true);
    current.set(Some(track.clone()));
    let Some(audio) = web_sys::window()
        .and_then(|window| window.document())
        .and_then(|document| document.get_element_by_id("rust-player"))
        .and_then(|element| element.dyn_into::<HtmlAudioElement>().ok())
    else {
        return;
    };
    audio.set_src(if track.url.is_empty() {
        &track.src
    } else {
        &track.url
    });
    let _ = audio.play();
}

fn advance_track(
    queue: Signal<Vec<Track>>,
    current: Signal<Option<Track>>,
    forward: bool,
    shuffle: bool,
    repeat_all: bool,
) {
    let tracks = queue();
    if tracks.is_empty() {
        return;
    }
    let position = current().and_then(|track| tracks.iter().position(|item| item == &track));
    let next = if shuffle && tracks.len() > 1 {
        let current_index = position.unwrap_or(usize::MAX);
        let candidates: Vec<usize> = (0..tracks.len())
            .filter(|index| *index != current_index)
            .collect();
        let choice = (js_sys::Math::random() * candidates.len() as f64) as usize;
        candidates[choice.min(candidates.len() - 1)]
    } else if let Some(position) = position {
        if forward {
            if position + 1 < tracks.len() {
                position + 1
            } else if repeat_all {
                0
            } else {
                return;
            }
        } else if position > 0 {
            position - 1
        } else {
            0
        }
    } else if forward {
        0
    } else {
        tracks.len() - 1
    };
    if let Some(track) = tracks.get(next) {
        play_track(track.clone(), current);
    }
}

fn format_duration(seconds: u64) -> String {
    format!("{}:{:02}", seconds / 60, seconds % 60)
}

fn log_message(message: &str) {
    web_sys::console::warn_1(&message.into());
}
