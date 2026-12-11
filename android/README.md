# Mex Player Android build

Build the Android APK without Gradle:

```powershell
powershell -ExecutionPolicy Bypass -File android\build.ps1
```

The build requires the Android SDK and JDK 17+. It compiles the Java bridge,
packages the shared `ui/` assets, aligns and signs the APK, and verifies the
result. The signing key is stored locally under `android/signing/` and is
ignored by Git.

## Android version compatibility

The app supports Android 5.0 (API 21) and newer, including current Android
releases. The APK includes v1, v2, and v3 signatures for older and newer
installers. Android versions older than 5.0 are not supported.

Android treats a different application id as a separate app. Existing app data
and VK sign-in are not transferred automatically.

## Mex Player Next Gradle project

The new Gradle project is in `android-native/`. The `Mex Player Next` build uses
application id `com.mexplayer.next`, starts at
`http://127.0.0.1:37501/mplayer/`, and stores its VK session and offline cache
under the app's `files/mplayer-next/` directory. It has an independent signing
key at `android/signing/mexplayer-next-release.p12`; its password is in the
ignored local file `mexplayer-next.password`. Back up both securely: this key
is required for future updates of this app.

```powershell
cd android-native
gradle --no-daemon :app:assembleRelease
```
