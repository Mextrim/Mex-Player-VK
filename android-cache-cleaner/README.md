# Mex Cache Cleaner for Android

Small standalone utility that opens Android's own storage and cache controls. It never scans or deletes photos, music, documents, app data, or downloaded APKs.

On Android 11 and newer, clearing cache for all apps requires the system's special “manage all files” access. The utility explains the request, opens Android Settings, and then invokes `StorageManager.ACTION_CLEAR_APP_CACHE`; Android presents its confirmation dialog and performs the clear. On older Android versions, the utility opens the system storage page. The second button opens Mex Player's app settings so its cache can be cleared directly.

The system cache-clean action can affect device battery life and Android may remove cache files for any app; review the confirmation screen before accepting. This utility is intended for direct distribution through GitHub Releases.

## Build

Requires Android SDK build-tools, an Android platform, JDK 17+, and the local release key described in `../android/signing/README.md`.

```powershell
powershell -ExecutionPolicy Bypass -File android-cache-cleaner\build.ps1 -Output artifacts\MexPlayer-Cache-Cleaner-v1.0.0.apk
```
