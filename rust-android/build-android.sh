#!/usr/bin/env bash
set -euo pipefail

# Generate the Wry Android project once. The upstream template currently has
# versionName 1.0 and denies local HTTP by default; this app serves its
# bundled assets and API from loopback, so prepare those two Android settings.
cargo mobile init --skip-targets-install --skip-dev-tools -y

app_dir="gen/android/app"
gradle_file="${app_dir}/build.gradle.kts"
manifest_file="${app_dir}/src/main/AndroidManifest.xml"
test -f "$gradle_file"
test -f "$manifest_file"

sed -i 's/versionName = "1\.0"/versionName = "0.0.1"/' "$gradle_file"
sed -i 's/versionCode = 1/versionCode = 16/' "$gradle_file"
sed -i 's/<application /<application android:usesCleartextTraffic="true" /' "$manifest_file"

# Lifecycle 2.10 raises its minSdk to 23. Keep all Lifecycle modules on 2.9.4
# so the app and Wry's process observer remain compatible with Android 5.0.
python3 - "$gradle_file" <<'PY'
from pathlib import Path
import sys

p = Path(sys.argv[1])
s = p.read_text(encoding="utf-8")
marker = "android {"
block = '''configurations.configureEach {
    resolutionStrategy.eachDependency {
        if (requested.group == "androidx.lifecycle") {
            useVersion("2.9.4")
        }
    }
}

'''
if "resolutionStrategy.eachDependency" not in s:
    if marker not in s:
        raise SystemExit("Android Gradle android block not found")
    s = s.replace(marker, block + marker, 1)
p.write_text(s, encoding="utf-8")
PY

# Attach the native Android bridge and media notification service to Wry. Rust
# owns the API and the new Rust/WASM interface; Kotlin provides Android system
# capabilities until their Rust replacements are available.
kotlin_dir="${app_dir}/src/main/kotlin/com/mexplayer/android"
java_dir="${app_dir}/src/main/java/com/mexplayer/android"
xml_dir="${app_dir}/src/main/res/xml"
mkdir -p "$kotlin_dir" "$java_dir"
mkdir -p "$xml_dir"
cp native-android/MainActivity.kt "$kotlin_dir/MainActivity.kt"
cp native-android/AudioService.java "$java_dir/AudioService.java"
cp native-android/MexMediaBrowserService.java "$java_dir/MexMediaBrowserService.java"
cp native-android/automotive_app_desc.xml "$xml_dir/automotive_app_desc.xml"

python3 - "$manifest_file" <<'PY'
from pathlib import Path
import sys

p = Path(sys.argv[1])
s = p.read_text(encoding="utf-8")
permissions = [
    '    <uses-permission android:name="android.permission.WAKE_LOCK" />',
    '    <uses-permission android:name="android.permission.VIBRATE" />',
    '    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />',
    '    <uses-permission android:name="android.permission.READ_MEDIA_AUDIO" />',
    '    <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />',
    '    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28" />',
    '    <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />',
    '    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK" />',
    '    <uses-permission android:name="android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS" />',
    '    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />',
]
marker = '    <application '
if marker not in s:
    raise SystemExit("Android manifest application tag not found")
s = s.replace(marker, "\n".join(permissions) + "\n\n" + marker, 1)
service = '''
        <meta-data
            android:name="com.google.android.gms.car.application"
            android:resource="@xml/automotive_app_desc" />
        <meta-data
            android:name="com.google.android.gms.car.notification.SmallIcon"
            android:resource="@mipmap/ic_launcher" />
        <service
            android:name=".MexMediaBrowserService"
            android:exported="true"
            android:foregroundServiceType="mediaPlayback">
            <intent-filter>
                <action android:name="android.media.browse.MediaBrowserService" />
            </intent-filter>
        </service>
        <service
            android:name=".AudioService"
            android:exported="false"
            android:foregroundServiceType="mediaPlayback" />
'''
closing = "    </application>"
if closing not in s:
    raise SystemExit("Android manifest application closing tag not found")
s = s.replace(closing, service + closing, 1)
p.write_text(s, encoding="utf-8")
PY

(
    cd ui-wasm
    trunk build --release
)

cargo android apk build --release aarch64 armv7
