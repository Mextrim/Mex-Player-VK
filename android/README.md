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

## MexPlayer M profile

The fresh-install `MexPlayer M` build uses application id
`com.mexplayer.mplayer`, starts from `http://127.0.0.1:37457/mplayer/`, and
stores its VK session and offline cache under the app's `files/mplayer/`
directory. It has a dedicated signing key at
`android/signing/mexplayer-mplayer-release.p12`; its local password is stored
in the ignored `mexplayer-mplayer.password` file. Back up both securely: the
private key is required to publish future updates for this application id.

```powershell
$keyPassword = Get-Content android\signing\mexplayer-mplayer.password -Raw
powershell -ExecutionPolicy Bypass -File android\build.ps1 `
  -ApplicationId com.mexplayer.mplayer -AppLabel 'MexPlayer M' `
  -VersionName 1.9.17 -VersionCode 1 `
  -MinSdkVersion 21 -TargetSdkVersion 35 `
  -KeyStorePath android\signing\mexplayer-mplayer-release.p12 `
  -KeyAlias mplayer -KeyStorePassword $keyPassword `
  -Output artifacts\android-mplayer-v1.9.17\MexPlayer-Android-MPlayer.apk
Remove-Variable keyPassword
```
