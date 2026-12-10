# Mex Player Android — Rust edition

New application identity: `com.mexplayer.android`, version `0.0.1`. It installs
alongside the previous Mex Player package and targets Android 17 (API 37), with
Android 7.0 (API 24) as the current minimum supported version. The universal
APK includes 64-bit and 32-bit ARM support.

The Android entry point, embedded asset server, session handling, and API
transport are implemented in Rust. The existing player interface and its
media artwork are bundled from `assets/www`. Android-specific playback
controls, local library access, download/cache operations, and VK API methods
are still being ported; endpoints not implemented yet return an explicit
`503` response instead of a blank screen or fake success.

## Build

Requires Rust Android targets, cargo-mobile2, JDK 21+, Android SDK platform
37.0, build-tools 37.0.0, and NDK 30.0.16248370.

```sh
cargo android apk build --release aarch64 armv7
```

The GitHub Actions workflow builds, signs, verifies, and uploads the APK as a
workflow artifact.
