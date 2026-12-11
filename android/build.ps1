# Builds MexPlayer.apk without Gradle.
#
# Usage (from the repository root):
#   powershell -ExecutionPolicy Bypass -File android\build.ps1
#   powershell -ExecutionPolicy Bypass -File android\build.ps1 -Output C:\temp\MexPlayer.apk

param(
    [string]$Output = '',
    [string]$SdkRoot = ''
)

$ErrorActionPreference = 'Continue'
$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $Output) { $Output = Join-Path $repoRoot 'MexPlayer.apk' }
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
$propsPath = Join-Path $signingDir 'keystore.properties'
if (-not (Test-Path $propsPath)) { throw "Missing $propsPath" }

$props = @{}
Get-Content $propsPath | Where-Object { $_ -match '=' -and $_ -notmatch '^\s*#' } | ForEach-Object {
    $key, $value = $_ -split '=', 2
    $props[$key.Trim()] = $value.Trim()
}
$ksPath = Join-Path $signingDir $props['storeFile']
if (-not (Test-Path $ksPath)) { throw "Missing signing key $ksPath" }
$indexPath = Join-Path $repoRoot 'ui\index.html'
if (-not (Test-Path $indexPath -PathType Leaf)) { throw "Missing Android web app entry point: $indexPath" }

$work = Join-Path $env:TEMP ('mexplayer_apk_' + [guid]::NewGuid().ToString('N'))
Write-Host "Building with $($buildTools.Name) / $($platform.Name)"

function Invoke-Native {
    param([string]$Exe, [string[]]$Arguments, [string]$Step)
    & $Exe @Arguments 2>&1 | ForEach-Object { Write-Host $_ }
    if ($LASTEXITCODE -ne 0) { throw "$Step failed (exit $LASTEXITCODE)" }
}

try {
    New-Item -ItemType Directory -Path $work | Out-Null
    Copy-Item (Join-Path $PSScriptRoot 'AndroidManifest.xml') $work
    Copy-Item (Join-Path $PSScriptRoot 'res') $work -Recurse
    Copy-Item (Join-Path $PSScriptRoot 'src') $work -Recurse
    $webAssets = Join-Path $work 'assets\www'
    New-Item -ItemType Directory -Path $webAssets -Force | Out-Null
    Copy-Item (Join-Path $repoRoot 'ui\*') $webAssets -Recurse -Force

    Invoke-Native "$($buildTools.FullName)\aapt2.exe" @(
        'compile', '--dir', (Join-Path $work 'res'), '-o', (Join-Path $work 'compiled.zip')
    ) 'aapt2 compile'
    Invoke-Native "$($buildTools.FullName)\aapt2.exe" @(
        'link', '-o', (Join-Path $work 'unsigned.apk'),
        '-I', $androidJar,
        '--manifest', (Join-Path $work 'AndroidManifest.xml'),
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
    $sources += Join-Path $work 'gen\com\mexplayer\app\R.java'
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
        '--lib', $androidJar, '--min-api', '21',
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
        '--ks', $ksPath,
        '--ks-key-alias', $props['keyAlias'],
        '--ks-pass', ('pass:' + $props['storePassword']),
        '--key-pass', ('pass:' + $props['keyPassword']),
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
