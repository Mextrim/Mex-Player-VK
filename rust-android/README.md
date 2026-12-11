# Mex Player Android — Rust edition

Application identity: `com.mexplayer.android`, version `0.0.2` (build 17). It installs
alongside the previous Mex Player package and targets Android 17 (API 37), with
Android 5.0 (API 21) as the current minimum supported version. The universal
APK includes 64-bit and 32-bit ARM support.

The Android entry point, embedded asset server, session handling, VK API
transport, audio cache, search, charts, playlists, and playlist actions are
implemented in Rust. Android now opens the Rust mobile interface by default;
it is written in Dioxus and compiled to WebAssembly. The interface includes
VK login and library, VK playlists and track import, local music, favorites,
charts, offline cache management, MP3 downloads, GitHub update/install, and 61
radio stations with genre filters, including Tvoe FM. Playback includes a sleep timer,
next/previous controls, and media notification and lock-screen integration.
Appearance, the ten-band equalizer, shake-to-skip, vibration, and keep-screen-on
options are available in Settings. Theme and audio settings are saved on the
device. A small Kotlin/Java Android adapter supplies Android
system capabilities, including local music access, Downloads-folder export,
media controls, VK sign-in, and native equalizer. VK sessions and offline
tracks are stored in the app's private files directory and survive restarts.
Unimplemented backend endpoints return an explicit `503` response instead
of fake success.

Build-time Android glue lives in `native-android/` and is copied into the
generated Wry project by `build-android.sh`. The app requests media and
notification permissions at runtime where Android requires them.

## Build

Requires Rust Android targets, cargo-mobile2, JDK 21+, Android SDK platform
37.0, build-tools 37.0.0, and NDK 30.0.16248370.

```sh
cargo android apk build --release aarch64 armv7
```

The GitHub Actions workflow builds, signs, verifies, and uploads the APK as a
workflow artifact. Release notes must include these exact lines so the in-app
updater can identify the Android APK and compare its version independently from
Windows release tags:

```text
Android-Package: com.mexplayer.android
Android-Version: 0.0.2
```
