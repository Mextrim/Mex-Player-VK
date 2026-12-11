# Mex Player Android build

Reproducible APK build without Gradle. Requires the Android SDK
(`ANDROID_HOME`, `ANDROID_SDK_ROOT`, or the default
`%LOCALAPPDATA%\Android\Sdk`) and JDK 17+.

From the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File android\build.ps1
```

The script:

1. copies `android/AndroidManifest.xml`, `android/res`, `android/src` and the
   shared `ui/` folder (as `assets/www`) into a temporary directory;
2. compiles resources with `aapt2` and Java sources with `javac`;
3. converts classes to `classes.dex` with `d8`;
4. aligns the APK with `zipalign` and signs it with
   `android/signing/mexplayer-release.jks`;
5. writes the signed APK to `MexPlayer.apk` in the repository root and
   verifies its signature.

Build tool versions are chosen from the newest installed `build-tools` and
`platforms` directories.

## Signing key

`android/signing/mexplayer-release.jks` is the release signing key for the
Android build (alias `mexplayer`). Its credentials live in
`android/signing/keystore.properties`.

This key differs from the certificate on the public MexPlayer.apk v1.9.5.
The first install of a build signed with this key must remove v1.9.5 first;
future builds from this repository can update over it.

Keep this key: Android only installs an update if it is signed with the same
certificate. If the key is lost, users will have to uninstall the app once
before installing a build signed with a new key.
