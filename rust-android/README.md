# Mex Player Android — Rust edition

New application identity: `com.mexplayer.android`, version `0.0.1`. It installs
alongside the previous Mex Player package and targets Android 17 (API 37), with
Android 5.0 (API 21) as the current minimum supported version. The universal
APK includes 64-bit and 32-bit ARM support.

The Android entry point, embedded asset server, session handling, VK API
transport, audio cache, track search, charts, playlists, and playlist actions
are implemented in Rust. The new mobile interface is also written in Rust
(Dioxus compiled to WebAssembly) and is available as a preview from Settings;
its home, VK search, favorites, local music, offline cache, and radio catalog
screens are implemented, including 60 radio stations and genre filters. The
existing interface remains available while the remaining screens are
migrated. Artwork and both interfaces are bundled in the APK. A small Kotlin/Java Android adapter provides the WebView bridge, local
music access, Downloads-folder export, media notification and lock-screen
controls, Android Auto browsing/playback, ten-band native equalizer, VK
sign-in, and device settings hooks. VK sessions and offline tracks are stored in the app's private files
directory and survive restarts. Unimplemented backend endpoints return an
explicit `503` response instead of fake success.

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
workflow artifact.
