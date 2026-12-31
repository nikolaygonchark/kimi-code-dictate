param(
    [string]$Version = "",
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot

if (-not $Version) {
    $manifest = Get-Content (Join-Path $Root 'kimi.plugin.json') -Raw | ConvertFrom-Json
    $Version = $manifest.version
}

$cargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
if (($env:PATH -notlike "*$cargoBin*") -and (Test-Path $cargoBin)) {
    $env:PATH = "$cargoBin;$env:PATH"
}

if (-not $SkipBuild) {
    if (-not $env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER) {
        $vsRoots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}) | Where-Object { $_ -and (Test-Path (Join-Path $_ 'Microsoft Visual Studio')) }
        $link = $null
        foreach ($r in $vsRoots) {
            $link = Get-ChildItem (Join-Path $r 'Microsoft Visual Studio') -Recurse -Filter link.exe -ErrorAction SilentlyContinue |
                Where-Object { $_.FullName -match 'Hostx64\\x64\\link\.exe$' } |
                Select-Object -First 1
            if ($link) { break }
        }
        if ($link) {
            $env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER = $link.FullName
        }
    }

    Write-Output "Building Rust engine (release)..."
    & cargo build --release --manifest-path (Join-Path $Root 'engine\Cargo.toml')
    if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE" }
}

$builtExe = Join-Path $Root 'engine\target\release\tinyasr-dictate-engine.exe'
$localBin = Join-Path $Root 'bin'
$localExe = Join-Path $localBin 'tinyasr-dictate-engine.exe'
if (-not (Test-Path $builtExe)) {
    if ($SkipBuild -and (Test-Path $localExe)) { $builtExe = $localExe }
    else { throw "Built engine not found at $builtExe" }
}

New-Item -ItemType Directory -Force -Path $localBin | Out-Null
if (([System.IO.Path]::GetFullPath($builtExe)) -ne ([System.IO.Path]::GetFullPath($localExe))) {
    Copy-Item -Force $builtExe $localExe
}

$outDir = Join-Path $Root 'out'
$stage = Join-Path $outDir 'stage'
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force -Path $stage | Out-Null

foreach ($item in @('kimi.plugin.json', 'icon.svg', 'LICENSE', 'README.md')) {
    Copy-Item (Join-Path $Root $item) (Join-Path $stage $item)
}
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'dist'), (Join-Path $stage 'backend'), (Join-Path $stage 'bin'), (Join-Path $stage 'scripts') | Out-Null

Copy-Item (Join-Path $Root 'dist\index.js') (Join-Path $stage 'dist\index.js')
Copy-Item (Join-Path $Root 'backend\index.mjs') (Join-Path $stage 'backend\index.mjs')
Copy-Item (Join-Path $Root 'backend\widget.js') (Join-Path $stage 'backend\widget.js')
Copy-Item (Join-Path $Root 'backend\models-catalog.json') (Join-Path $stage 'backend\models-catalog.json')
Copy-Item $builtExe (Join-Path $stage 'bin\tinyasr-dictate-engine.exe')
Copy-Item (Join-Path $Root 'scripts\setup.ps1') (Join-Path $stage 'scripts\setup.ps1')

$zipPath = Join-Path $outDir 'kimi-code-dictate.zip'
if (Test-Path $zipPath) { Remove-Item -Force $zipPath }

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$fs = [System.IO.File]::Open($zipPath, [System.IO.FileMode]::CreateNew)
try {
    $zip = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($f in (Get-ChildItem $stage -File -Recurse)) {
            $rel = $f.FullName.Substring($stage.Length).TrimStart('\') -replace '\\', '/'
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $f.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
        }
    } finally {
        $zip.Dispose()
    }
} finally {
    $fs.Dispose()
}

if (-not (Test-Path $zipPath)) { throw "Failed to create zip archive" }

$readZip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
try {
    $names = $readZip.Entries | ForEach-Object { $_.FullName }
    if ($names -notcontains 'kimi.plugin.json' -or $names -notcontains 'bin/tinyasr-dictate-engine.exe') {
        throw "Zip validation failed: required entries missing in archive"
    }
} finally {
    $readZip.Dispose()
}

Remove-Item -Recurse -Force $stage

$hash = (Get-FileHash -Algorithm SHA256 $zipPath).Hash
$sizeMb = [math]::Round((Get-Item $zipPath).Length / 1MB, 2)
Write-Output ""
Write-Output "Release zip ready: $zipPath ($sizeMb MB)"
Write-Output "SHA256: $hash"
