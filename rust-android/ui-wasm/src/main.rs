use dioxus::prelude::*;
use gloo_net::http::Request;
use js_sys::{Array, Function, Reflect};
use serde::{Deserialize, Serialize};
use wasm_bindgen::{JsCast, JsValue};
use web_sys::HtmlAudioElement;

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
    let radio_stations = use_signal(Vec::<RadioStation>::new);
    let local_tracks = use_signal(Vec::<Track>::new);
    let cached_tracks = use_signal(Vec::<Track>::new);
    let favorites = use_signal(Vec::<Track>::new);
    let current = use_signal(|| None::<Track>);
    let loading = use_signal(|| false);
    let mut notice = use_signal(String::new);
    let mut token = use_signal(String::new);
    let mut showing_cache = use_signal(|| false);
    let mut radio_genre = use_signal(String::new);

    use_effect(move || {
        let mut tracks = tracks;
        let mut loading = loading;
        let mut favorites = favorites;
        if let Some(storage) =
            web_sys::window().and_then(|window| window.local_storage().ok().flatten())
        {
            if let Ok(Some(saved)) = storage.get_item("mexplayer-rust-favorites") {
                if let Ok(items) = serde_json::from_str::<Vec<Track>>(&saved) {
                    favorites.set(items);
                }
            }
        }
        spawn(async move {
            loading.set(true);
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
        main { class: "app-shell",
            header { class: "topbar",
                a { class: "brand", href: "/", "M" }
                div { class: "brand-copy",
                    strong { "Mex Player" }
                    span { "Rust edition · 0.0.1" }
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
                            p { class: "eyebrow", "ТВОЯ МУЗЫКА — ТВОИ ПРАВИЛА" }
                            h2 { "Слушай то, что любишь" }
                            p { "Найди трек, запусти чарт или подключи свою медиатеку VK." }
                            button { class: "primary-button", onclick: move |_| page.set(Page::Charts), "Открыть чарт" }
                        }
                        div { class: "hero-disc", "M" }
                    }
                }

                if page() == Page::Settings {
                    section { class: "settings-panel",
                        h2 { "Подключение VK" }
                        p { "Вставь токен VK, чтобы искать музыку и загружать свою медиатеку." }
                        button {
                            class: "secondary-button",
                            onclick: move |_| {
                                if native_call("openVkLogin", &[]).is_none() {
                                    notice.set("Вход VK доступен в Android-приложении".to_owned());
                                }
                            },
                            "Войти через VK ID"
                        }
                        input {
                            class: "token-input",
                            value: "{token}",
                            placeholder: "Токен VK",
                            oninput: move |event| token.set(event.value()),
                        }
                        button {
                            class: "primary-button",
                            onclick: move |_| {
                                let value = token().trim().to_owned();
                                let mut notice = notice;
                                if value.is_empty() {
                                    notice.set("Вставь токен VK перед сохранением".to_owned());
                                    return;
                                }
                                spawn(async move {
                                    let body = serde_json::json!({"token": value, "connected": true, "tracks": []}).to_string();
                                    match Request::post("/api/save_token").header("Content-Type", "application/json").body(body).unwrap().send().await {
                                        Ok(_) => notice.set("Токен сохранён. Загружаем музыку VK…".to_owned()),
                                        Err(_) => notice.set("Не удалось связаться с приложением".to_owned()),
                                    }
                                });
                            },
                            "Сохранить токен"
                        }
                        a { class: "legacy-link", href: "/", "Вернуться к полной текущей версии" }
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
                                        on_play: move |selected: Track| play_track(selected, current),
                                        on_favorite: move |selected: Track| toggle_favorite(selected, favorites),
                                        on_cache: move |selected: Track| {
                                            let mut notice = notice;
                                            let key = format!("{}_{}", selected.owner_id, selected.id);
                                            let url = if selected.url.is_empty() { selected.src.clone() } else { selected.url.clone() };
                                            spawn(async move {
                                                let body = serde_json::json!({"key": key, "url": url, "title": selected.title, "artist": selected.artist, "album": selected.album, "cover": selected.cover, "duration": selected.duration, "id": selected.id, "owner_id": selected.owner_id}).to_string();
                                                match Request::post("/api/cache/save").header("Content-Type", "application/json").body(body).unwrap().send().await {
                                                    Ok(response) if response.ok() => notice.set("Трек сохранён для прослушивания офлайн".to_owned()),
                                                    _ => notice.set("Не удалось сохранить трек в офлайн-кэш".to_owned()),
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
                                let mut tracks = tracks;
                                let mut notice = notice;
                                let mut loading = loading;
                                tracks.set(Vec::new());
                                spawn(async move {
                                    loading.set(true);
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
fn TrackRow(
    track: Track,
    position: usize,
    is_current: bool,
    on_play: EventHandler<Track>,
    on_favorite: EventHandler<Track>,
    on_cache: EventHandler<Track>,
    on_download: EventHandler<Track>,
) -> Element {
    let selected = track.clone();
    let favorited = track.clone();
    let cache_item = track.clone();
    let download_item = track.clone();
    let play_item = track.clone();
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
            if !track.is_local && !track.url.is_empty() {
                button { class: "icon-button", title: "Сохранить для офлайн", onclick: move |_| on_cache.call(cache_item.clone()), "⇩" }
                button { class: "icon-button", title: "Скачать MP3", onclick: move |_| on_download.call(download_item.clone()), "↓" }
            }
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

fn format_duration(seconds: u64) -> String {
    format!("{}:{:02}", seconds / 60, seconds % 60)
}

fn log_message(message: &str) {
    web_sys::console::warn_1(&message.into());
}
