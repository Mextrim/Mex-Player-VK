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
sed -i 's/<application /<application android:usesCleartextTraffic="true" /' "$manifest_file"

cargo android apk build --release aarch64 armv7
