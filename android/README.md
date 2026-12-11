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

To make a clean-install build that can coexist with an older copy signed with a
different key, use a unique application id and version:

```powershell
powershell -ExecutionPolicy Bypass -File android\build.ps1 `
  -ApplicationId com.mexplayer.app.compat `
  -VersionName 2.0.0 -VersionCode 1 `
  -MinSdkVersion 21 -TargetSdkVersion 35 `
  -Output artifacts\android-universal-v2.0.0\MexPlayer-Android-Universal.apk
```

Android treats a different application id as a separate app. Existing app data
and VK sign-in are not transferred automatically.
