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
4. aligns the APK with the local PKCS#12 signing file in `android/signing/`;
5. writes the signed APK to `MexPlayer.apk` in the repository root and
   verifies its signature.

Build tool versions are chosen from the newest installed `build-tools` and
`platforms` directories.

## Signing key

`mexplayer-release.p12` is the local release signing key. It is ignored by Git
and its file permissions are restricted to the current Windows user. Never
commit signing keys, keystores, or passwords.

If the private key is rotated or lost, Android requires users to uninstall the
old app before installing a build signed with the replacement key. Uninstalling
removes the app's local data and offline cache.

Keep the private key backed up securely. Android only installs an update when
it is signed with the same certificate.
