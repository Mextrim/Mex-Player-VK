param(
    [string]$Output = '',
    [string]$SdkRoot = ''
)

$ErrorActionPreference = 'Continue'
$projectRoot = $PSScriptRoot
$repoRoot = Split-Path -Parent $projectRoot
if (-not $Output) { $Output = Join-Path $repoRoot 'MexPlayer-Cache-Cleaner-v1.0.0.apk' }
if (Test-Path -LiteralPath $Output) { throw "Refusing to overwrite existing output $Output" }
$outputDirectory = Split-Path -Parent $Output
if ($outputDirectory) { New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null }

if (-not $SdkRoot) {
    foreach ($candidate in @($env:ANDROID_HOME, $env:ANDROID_SDK_ROOT, (Join-Path $env:LOCALAPPDATA 'Android\Sdk'))) {
        if ($candidate -and (Test-Path $candidate)) { $SdkRoot = $candidate; break }
    }
}
if (-not $SdkRoot -or -not (Test-Path $SdkRoot)) { throw "Android SDK not found. Set ANDROID_HOME or pass -SdkRoot." }

$buildTools = Get-ChildItem (Join-Path $SdkRoot 'build-tools') -Directory |
    Sort-Object { try { [version]$_.Name } catch { [version]'0.0.0' } } -Descending | Select-Object -First 1
$platform = Get-ChildItem (Join-Path $SdkRoot 'platforms') -Directory |
    Where-Object { Test-Path (Join-Path $_.FullName 'android.jar') -PathType Leaf } |
    Sort-Object Name -Descending | Select-Object -First 1
if (-not $buildTools -or -not $platform) { throw "build-tools or platforms not found in $SdkRoot" }

$keystorePath = Join-Path $repoRoot 'android\signing\mexplayer-release.p12'
if (-not (Test-Path $keystorePath)) { throw "Missing local signing key $keystorePath" }
$work = Join-Path $env:TEMP ('mex_cache_cleaner_' + [guid]::NewGuid().ToString('N'))
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Invoke-Native {
    param([string]$Exe, [string[]]$Arguments, [string]$Step)
    & $Exe @Arguments 2>&1 | ForEach-Object { Write-Host $_ }
    if ($LASTEXITCODE -ne 0) { throw "$Step failed (exit $LASTEXITCODE)" }
}

try {
    New-Item -ItemType Directory -Path $work | Out-Null
    $compiled = Join-Path $work 'compiled.zip'
    $unsigned = Join-Path $work 'unsigned.apk'
    $withDex = Join-Path $work 'with-dex.apk'
    $aligned = Join-Path $work 'aligned.apk'
    $classes = Join-Path $work 'classes'
    $dex = Join-Path $work 'dex'
    Invoke-Native (Join-Path $buildTools.FullName 'aapt2.exe') @('compile','--dir',(Join-Path $projectRoot 'res'),'-o',$compiled) 'aapt2 compile'
    Invoke-Native (Join-Path $buildTools.FullName 'aapt2.exe') @('link','-o',$unsigned,'-I',(Join-Path $platform.FullName 'android.jar'),'--manifest',(Join-Path $projectRoot 'AndroidManifest.xml'),'--java',(Join-Path $work 'gen'),'--auto-add-overlay',$compiled) 'aapt2 link'
    New-Item -ItemType Directory -Path $classes,$dex | Out-Null
    $source = Join-Path $projectRoot 'src\com\mexplayer\cachecleaner\MainActivity.java'
    $rJava = Join-Path $work 'gen\com\mexplayer\cachecleaner\R.java'
    Invoke-Native 'javac' @('-encoding','UTF-8','-source','8','-target','8','-classpath',(Join-Path $platform.FullName 'android.jar'),'-d',$classes,$source,$rJava) 'javac'
    $classFiles = @(Get-ChildItem $classes -Recurse -Filter *.class | ForEach-Object { $_.FullName })
    Invoke-Native (Join-Path $buildTools.FullName 'd8.bat') (@('--lib',(Join-Path $platform.FullName 'android.jar'),'--min-api','21','--output',$dex) + $classFiles) 'd8'
    Copy-Item -LiteralPath $unsigned -Destination $withDex
    $zip = [System.IO.Compression.ZipFile]::Open($withDex, [System.IO.Compression.ZipArchiveMode]::Update)
    try {
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip,
            (Join-Path $dex 'classes.dex'),
            'classes.dex',
            [System.IO.Compression.CompressionLevel]::Optimal
        ) | Out-Null
    } finally { $zip.Dispose() }
    Invoke-Native (Join-Path $buildTools.FullName 'zipalign.exe') @('-f','-p','4',$withDex,$aligned) 'zipalign'
    Invoke-Native (Join-Path $buildTools.FullName 'apksigner.bat') @('sign','--v1-signing-enabled','true','--v2-signing-enabled','true','--v3-signing-enabled','true','--ks',$keystorePath,'--ks-pass','pass:','--ks-key-alias','mexplayer','--key-pass','pass:','--out',$Output,$aligned) 'apksigner sign'
    Invoke-Native (Join-Path $buildTools.FullName 'apksigner.bat') @('verify','--verbose','--print-certs',$Output) 'apksigner verify'
    $apk = [System.IO.Compression.ZipFile]::OpenRead($Output)
    try { if (-not $apk.GetEntry('classes.dex')) { throw 'APK is missing classes.dex.' } } finally { $apk.Dispose() }
    Write-Host "APK: $Output"
    Write-Host "SHA-256: $((Get-FileHash -LiteralPath $Output -Algorithm SHA256).Hash)"
} finally {
    if (Test-Path $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
}
