# Builds MexPlayer.apk without Gradle.
#
# Usage (from the repository root):
#   powershell -ExecutionPolicy Bypass -File android\build.ps1
#   powershell -ExecutionPolicy Bypass -File android\build.ps1 -Output C:\temp\MexPlayer.apk

param(
    [string]$Output = '',
    [string]$SdkRoot = '',
    [string]$ApplicationId = 'com.mexplayer.app',
    [string]$AppLabel = 'Mex Player',
    [string]$VersionName = '1.9.17',
    [int]$VersionCode = 35,
    [int]$MinSdkVersion = 21,
    [int]$TargetSdkVersion = 35,
    [string]$KeyStorePath = '',
    [string]$KeyAlias = 'mexplayer',
    [string]$KeyStorePassword = ''
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $Output) { $Output = Join-Path $repoRoot 'MexPlayer.apk' }
if ($ApplicationId -notmatch '^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$') {
    throw "Invalid Android application id: $ApplicationId"
}
if ($VersionCode -lt 1 -or $MinSdkVersion -lt 21 -or $TargetSdkVersion -lt $MinSdkVersion) {
    throw 'VersionCode must be positive, minSdkVersion must be 21 or newer, and targetSdkVersion must not be below minSdkVersion.'
}
$outputDirectory = Split-Path -Parent $Output
if ($outputDirectory) { New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null }

if (-not $SdkRoot) {
    foreach ($candidate in @($env:ANDROID_HOME, $env:ANDROID_SDK_ROOT, (Join-Path $env:LOCALAPPDATA 'Android\Sdk'))) {
        if ($candidate -and (Test-Path $candidate)) { $SdkRoot = $candidate; break }
    }
}
if (-not $SdkRoot -or -not (Test-Path $SdkRoot)) { throw "Android SDK not found. Set ANDROID_HOME or pass -SdkRoot." }

$buildTools = Get-ChildItem (Join-Path $SdkRoot 'build-tools') -Directory |
    Sort-Object { try { [version]$_.Name } catch { [version]'0.0.0' } } -Descending |
    Select-Object -First 1
$platform = Get-ChildItem (Join-Path $SdkRoot 'platforms') -Directory |
    Where-Object { Test-Path (Join-Path $_.FullName 'android.jar') -PathType Leaf } |
    Sort-Object Name -Descending |
    Select-Object -First 1
if (-not $buildTools -or -not $platform) { throw "build-tools or platforms not found in $SdkRoot" }

$androidJar = Join-Path $platform.FullName 'android.jar'
$signingDir = Join-Path $PSScriptRoot 'signing'
$keystorePath = if ($KeyStorePath) { $KeyStorePath } else { Join-Path $signingDir 'mexplayer-release.p12' }
if (-not [System.IO.Path]::IsPathRooted($keystorePath)) { $keystorePath = Join-Path $repoRoot $keystorePath }
if (-not (Test-Path $keystorePath)) { throw "Missing local signing key $keystorePath" }
$indexPath = Join-Path $repoRoot 'ui\index.html'
if (-not (Test-Path $indexPath -PathType Leaf)) { throw "Missing Android web app entry point: $indexPath" }

$work = Join-Path $env:TEMP ('mexplayer_apk_' + [guid]::NewGuid().ToString('N'))
Write-Host "Building with $($buildTools.Name) / $($platform.Name)"

function Invoke-Native {
    param([string]$Exe, [string[]]$Arguments, [string]$Step)
    $previousErrorAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & $Exe @Arguments 2>&1 | ForEach-Object { Write-Host $_ } }
    finally { $ErrorActionPreference = $previousErrorAction }
    if ($LASTEXITCODE -ne 0) { throw "$Step failed (exit $LASTEXITCODE)" }
}

try {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    New-Item -ItemType Directory -Path $work | Out-Null
    Copy-Item (Join-Path $PSScriptRoot 'AndroidManifest.xml') $work
    Copy-Item (Join-Path $PSScriptRoot 'res') $work -Recurse
    Copy-Item (Join-Path $PSScriptRoot 'src') $work -Recurse
    $manifestPath = Join-Path $work 'AndroidManifest.xml'
    $manifest = Get-Content -LiteralPath $manifestPath -Raw
    $manifest = [regex]::Replace($manifest, 'package="[^"]+"', "package=`"$ApplicationId`"", 1)
    $manifest = [regex]::Replace($manifest, 'android:versionCode="\d+"', "android:versionCode=`"$VersionCode`"", 1)
    $manifest = [regex]::Replace($manifest, 'android:versionName="[^"]+"', "android:versionName=`"$VersionName`"", 1)
    $manifest = [regex]::Replace($manifest, 'android:label="[^"]+"', "android:label=`"$AppLabel`"", 1)
    $manifest = [regex]::Replace($manifest, 'android:minSdkVersion="\d+"', "android:minSdkVersion=`"$MinSdkVersion`"", 1)
    $manifest = [regex]::Replace($manifest, 'android:targetSdkVersion="\d+"', "android:targetSdkVersion=`"$TargetSdkVersion`"", 1)
    if ($ApplicationId -ne 'com.mexplayer.app') {
        # A new application id gives users a clean install path when Android
        # rejects an in-place update signed by a different historical key.
        Get-ChildItem (Join-Path $work 'src') -Recurse -Filter *.java | ForEach-Object {
            $source = Get-Content -LiteralPath $_.FullName -Raw
            $source = $source.Replace('com.mexplayer.app', $ApplicationId)
            [System.IO.File]::WriteAllText($_.FullName, $source, $utf8NoBom)
        }
    }
    Get-ChildItem (Join-Path $work 'src') -Recurse -Filter LocalServer.java | ForEach-Object {
        $source = Get-Content -LiteralPath $_.FullName -Raw
        $source = [regex]::Replace($source, 'APP_VERSION = "[^"]+"', "APP_VERSION = `"$VersionName`"", 1)
        [System.IO.File]::WriteAllText($_.FullName, $source, $utf8NoBom)
    }
    [System.IO.File]::WriteAllText($manifestPath, $manifest, $utf8NoBom)
    $webAssets = Join-Path $work 'assets\www'
    New-Item -ItemType Directory -Path $webAssets -Force | Out-Null
    Copy-Item (Join-Path $repoRoot 'ui\*') $webAssets -Recurse -Force
    if ($AppLabel -ne 'Mex Player') {
        foreach ($assetName in @('index.html', 'app.js')) {
            $assetPath = Join-Path $webAssets $assetName
            $assetText = [System.IO.File]::ReadAllText($assetPath)
            $assetText = $assetText.Replace('Mex Player', $AppLabel)
            [System.IO.File]::WriteAllText($assetPath, $assetText, $utf8NoBom)
        }
    }

    Invoke-Native "$($buildTools.FullName)\aapt2.exe" @(
        'compile', '--dir', (Join-Path $work 'res'), '-o', (Join-Path $work 'compiled.zip')
    ) 'aapt2 compile'
    Invoke-Native "$($buildTools.FullName)\aapt2.exe" @(
        'link', '-o', (Join-Path $work 'unsigned.apk'),
        '-I', $androidJar,
        '--manifest', $manifestPath,
        '-A', (Join-Path $work 'assets'),
        '--java', (Join-Path $work 'gen'),
        '--auto-add-overlay',
        (Join-Path $work 'compiled.zip')
    ) 'aapt2 link'

    # aapt2 on Windows can write backslashes into APK asset entry names.
    # Android's AssetManager expects forward-slash paths such as www/index.html.
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $unsignedApk = [System.IO.Compression.ZipFile]::OpenRead((Join-Path $work 'unsigned.apk'))
    $normalizedApk = Join-Path $work 'normalized.apk'
    $normalizedStream = [System.IO.File]::Create($normalizedApk)
    $normalizedZip = [System.IO.Compression.ZipArchive]::new(
        $normalizedStream, [System.IO.Compression.ZipArchiveMode]::Create
    )
    try {
        $normalizedNames = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        foreach ($entry in $unsignedApk.Entries) {
            $entryName = $entry.FullName.Replace('\', '/')
            if (-not $normalizedNames.Add($entryName)) { throw "Duplicate APK entry after path normalization: $entryName" }
            $newEntry = $normalizedZip.CreateEntry($entryName, [System.IO.Compression.CompressionLevel]::Optimal)
            $inputStream = $entry.Open()
            $outputStream = $newEntry.Open()
            try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose(); $inputStream.Dispose() }
        }
    } finally {
        $normalizedZip.Dispose()
        $unsignedApk.Dispose()
    }

    $sources = @(Get-ChildItem (Join-Path $work 'src') -Recurse -Filter *.java | ForEach-Object { $_.FullName })
    $rPath = Join-Path $work ('gen\' + $ApplicationId.Replace('.', '\') + '\R.java')
    $sources += $rPath
    New-Item -ItemType Directory -Path (Join-Path $work 'classes') | Out-Null
    $javacArgs = @(
        '-encoding', 'UTF-8', '-source', '8', '-target', '8',
        '-classpath', $androidJar,
        '-d', (Join-Path $work 'classes')
    ) + $sources
    Invoke-Native 'javac' $javacArgs 'javac'

    $classFiles = @(Get-ChildItem (Join-Path $work 'classes') -Recurse -Filter *.class | ForEach-Object { $_.FullName })
    New-Item -ItemType Directory -Path (Join-Path $work 'dex') | Out-Null
    $d8Args = @(
        '--lib', $androidJar, '--min-api', "$MinSdkVersion",
        '--output', (Join-Path $work 'dex')
    ) + $classFiles
    Invoke-Native "$($buildTools.FullName)\d8.bat" $d8Args 'd8'

    $withDex = Join-Path $work 'withdex.apk'
    Copy-Item $normalizedApk $withDex
    $zip = [System.IO.Compression.ZipFile]::Open($withDex, [System.IO.Compression.ZipArchiveMode]::Update)
    try {
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip,
            (Join-Path $work 'dex\classes.dex'),
            'classes.dex',
            [System.IO.Compression.CompressionLevel]::Optimal
        ) | Out-Null
    } finally { $zip.Dispose() }

    Invoke-Native "$($buildTools.FullName)\zipalign.exe" @(
        '-f', '-p', '4', $withDex, (Join-Path $work 'aligned.apk')
    ) 'zipalign'
    Invoke-Native "$($buildTools.FullName)\apksigner.bat" @(
        'sign',
        '--v1-signing-enabled', 'true',
        '--v2-signing-enabled', 'true',
        '--v3-signing-enabled', 'true',
        '--ks', $keystorePath,
        '--ks-pass', ('pass:' + $KeyStorePassword),
        '--ks-key-alias', $KeyAlias,
        '--key-pass', ('pass:' + $KeyStorePassword),
        '--out', (Join-Path $work 'signed.apk'),
        (Join-Path $work 'aligned.apk')
    ) 'apksigner sign'
    Invoke-Native "$($buildTools.FullName)\apksigner.bat" @(
        'verify', '--verbose', '--print-certs', (Join-Path $work 'signed.apk')
    ) 'apksigner verify'

    $signedApk = [System.IO.Compression.ZipFile]::OpenRead((Join-Path $work 'signed.apk'))
    try {
        if (-not $signedApk.GetEntry('assets/www/index.html')) {
            $assetEntries = ($signedApk.Entries | Where-Object FullName -Like 'assets/*' | Select-Object -First 12 -ExpandProperty FullName) -join ', '
            throw "APK is missing assets/www/index.html; found: $assetEntries"
        }
    } finally { $signedApk.Dispose() }

    Copy-Item (Join-Path $work 'signed.apk') $Output -Force
    $hash = (Get-FileHash $Output -Algorithm SHA256).Hash
    Write-Host "APK: $Output"
    Write-Host "SHA-256: $hash"
} finally {
    if (Test-Path $work) { Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue }
}
