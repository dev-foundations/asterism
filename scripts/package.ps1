<#
.SYNOPSIS
  Builds a self-contained release zip for Windows x64:
    release\Asterism-<version>-win-x64.zip
  containing the daemon + web UI, production node_modules (node-pty prebuilt ConPTY
  binaries), a private copy of the official Node.js runtime (SHA-256 verified against
  nodejs.org), the optional desktop app, and install.ps1 / uninstall.ps1.

.PARAMETER NodeMajor
  Node.js major line to bundle (default 24, the current LTS).
.PARAMETER SkipDesktop
  Do not build the WebView2 desktop app (the browser UI still works).
#>
[CmdletBinding()]
param(
  [int]$NodeMajor = 24,
  [switch]$SkipDesktop
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$pkg = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$version = $pkg.version
$name = "Asterism-$version-win-x64"
$releaseDir = Join-Path $root 'release'
$stage = Join-Path $releaseDir $name
$cache = Join-Path $releaseDir '.cache'

function Step($text) { Write-Host "==> $text" -ForegroundColor Cyan }

Step "Building daemon and web UI"
# tsc never deletes outputs, so a removed source file would otherwise ship as a stale .js.
foreach ($d in 'dist\daemon', 'dist\shared') { $p = Join-Path $root $d; if (Test-Path $p) { Remove-Item -Recurse -Force $p } }
npm run build --silent
if ($LASTEXITCODE -ne 0) { throw 'npm run build failed' }

$desktopExe = $null
if (-not $SkipDesktop) {
  if (Get-Command dotnet -ErrorAction SilentlyContinue) {
    Step "Building desktop app"
    & (Join-Path $PSScriptRoot 'build-desktop.ps1')
    $candidate = Join-Path $root 'dist\desktop\Asterism.exe'
    if (Test-Path $candidate) { $desktopExe = $candidate }
  } else {
    Write-Warning 'dotnet not found: skipping the desktop app (the browser UI still works).'
  }
}

Step "Staging $name"
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force (Join-Path $stage 'app'), (Join-Path $stage 'runtime'), $cache | Out-Null

# App: compiled daemon + shared code + built UI, and a minimal package.json.
Copy-Item -Recurse (Join-Path $root 'dist\daemon') (Join-Path $stage 'app\dist\daemon')
Copy-Item -Recurse (Join-Path $root 'dist\shared') (Join-Path $stage 'app\dist\shared')
Copy-Item -Recurse (Join-Path $root 'dist\web') (Join-Path $stage 'app\dist\web')
Get-ChildItem (Join-Path $stage 'app\dist') -Recurse -Filter '*.map' | Remove-Item -Force
$appPkg = [ordered]@{
  name = $pkg.name; version = $version; private = $true; type = 'module'
  dependencies = $pkg.dependencies
}
# No BOM (Windows PowerShell's Set-Content -Encoding utf8 adds one, and the daemon reads its version from this file).
[IO.File]::WriteAllText((Join-Path $stage 'app\package.json'), ($appPkg | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding $false))
Copy-Item (Join-Path $root 'package-lock.json') (Join-Path $stage 'app\package-lock.json')

Step "Installing production dependencies"
Push-Location (Join-Path $stage 'app')
try {
  # node-pty ships prebuilt Windows binaries; its install scripts are not needed.
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent
  if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
} finally { Pop-Location }
Remove-Item (Join-Path $stage 'app\package-lock.json')

# Keep only what node-pty loads on win32-x64.
$pty = Join-Path $stage 'app\node_modules\node-pty'
Get-ChildItem (Join-Path $pty 'prebuilds') -Directory | Where-Object { $_.Name -ne 'win32-x64' } | Remove-Item -Recurse -Force
foreach ($dir in 'src', 'deps', 'third_party', 'scripts', 'typings') { $p = Join-Path $pty $dir; if (Test-Path $p) { Remove-Item -Recurse -Force $p } }
Get-ChildItem $pty -Recurse -Include '*.pdb', '*.test.js' | Remove-Item -Force
# Source maps are never loaded at run time (about 2 MB in the xterm packages alone).
Get-ChildItem (Join-Path $stage 'app\node_modules') -Recurse -Filter '*.map' | Remove-Item -Force

Step "Fetching the official Node.js $NodeMajor runtime"
$base = "https://nodejs.org/dist/latest-v$NodeMajor.x"
$sums = (Invoke-WebRequest "$base/SHASUMS256.txt" -UseBasicParsing).Content
$line = ($sums -split "`n") | Where-Object { $_ -match "node-v[\d.]+-win-x64\.zip$" } | Select-Object -First 1
if (-not $line) { throw "No win-x64 zip listed in $base/SHASUMS256.txt" }
$expected, $zipName = ($line.Trim() -split '\s+')
$zipPath = Join-Path $cache $zipName
if (-not (Test-Path $zipPath) -or (Get-FileHash $zipPath -Algorithm SHA256).Hash.ToLower() -ne $expected) {
  Invoke-WebRequest "$base/$zipName" -OutFile $zipPath -UseBasicParsing
}
$actual = (Get-FileHash $zipPath -Algorithm SHA256).Hash.ToLower()
if ($actual -ne $expected.ToLower()) { Remove-Item $zipPath; throw "Checksum mismatch for $zipName" }
Write-Host "    $zipName  sha256 OK"
$extract = Join-Path $cache ($zipName -replace '\.zip$', '')
if (-not (Test-Path $extract)) { Expand-Archive $zipPath -DestinationPath $cache -Force }
Copy-Item (Join-Path $extract 'node.exe') (Join-Path $stage 'runtime\node.exe')
Copy-Item (Join-Path $extract 'LICENSE') (Join-Path $stage 'runtime\LICENSE.node.txt')

Step "Adding launchers, installer and docs"
Set-Content (Join-Path $stage 'asterism.cmd') "@`"%~dp0runtime\node.exe`" `"%~dp0app\dist\daemon\main.js`" %*`r`n" -Encoding ascii -NoNewline
# The same command in a folder of its own, which is the one install.ps1 puts on the PATH: beside
# Asterism.exe, Windows starts the window for the name `asterism` (.exe comes before .cmd).
New-Item -ItemType Directory -Force (Join-Path $stage 'bin') | Out-Null
Set-Content (Join-Path $stage 'bin\asterism.cmd') "@`"%~dp0..\runtime\node.exe`" `"%~dp0..\app\dist\daemon\main.js`" %*`r`n" -Encoding ascii -NoNewline
Copy-Item (Join-Path $PSScriptRoot 'install.ps1') $stage
Copy-Item (Join-Path $PSScriptRoot 'uninstall.ps1') $stage
New-Item -ItemType Directory -Force (Join-Path $stage 'docs') | Out-Null
foreach ($doc in 'INSTALL.md', 'SECURITY.md', 'ARCHITECTURE.md') {
  $src = Join-Path $root "docs\$doc"
  if (Test-Path $src) { Copy-Item $src (Join-Path $stage "docs\$doc") }
}
Copy-Item (Join-Path $root 'README.md') $stage -ErrorAction SilentlyContinue
if ($desktopExe) { Copy-Item $desktopExe $stage }

Step "Smoke-checking the staged runtime"
$v = & (Join-Path $stage 'runtime\node.exe') (Join-Path $stage 'app\dist\daemon\main.js') version
if ($v -ne $version) { throw "Staged daemon reported version '$v', expected '$version'" }
# And through both launchers, as a terminal runs it.
foreach ($launcher in 'asterism.cmd', 'bin\asterism.cmd') {
  $v = & (Join-Path $stage $launcher) version
  if ($v -ne $version) { throw "$launcher reported version '$v', expected '$version'" }
}
# require('node-pty') alone loads no native code on Windows: load both modules and run a real console.
$smoke = Join-Path ([IO.Path]::GetTempPath()) "asterism-pty-smoke-$PID.cjs"
Set-Content $smoke -Encoding ascii -Value @'
const path = require('path');
const ptyDir = process.argv[2];
const native = path.join(ptyDir, 'prebuilds', 'win32-x64');
require(path.join(native, 'conpty.node'));
require(path.join(native, 'conpty_console_list.node'));
const p = require(ptyDir).spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'exit 3'], { cols: 80, rows: 24, useConptyDll: false });
const timer = setTimeout(() => { console.error('the test console never exited'); process.exit(1); }, 15000);
p.onExit(({ exitCode }) => { clearTimeout(timer); console.log('node-pty ran a console, exit code ' + exitCode); process.exit(exitCode === 3 ? 0 : 1); });
'@
try { & (Join-Path $stage 'runtime\node.exe') $smoke $pty } finally { Remove-Item $smoke -ErrorAction SilentlyContinue }
if ($LASTEXITCODE -ne 0) { throw 'node-pty cannot run a console from the staged app' }

Step "Zipping"
$zip = Join-Path $releaseDir "$name.zip"
if (Test-Path $zip) { Remove-Item $zip }
Compress-Archive -Path $stage -DestinationPath $zip -CompressionLevel Optimal
$size = [math]::Round((Get-Item $zip).Length / 1MB, 1)
Write-Host ""
Write-Host "Release ready: $zip ($size MB)" -ForegroundColor Green
Write-Host "Install on any Windows PC: unzip, then run  powershell -ExecutionPolicy Bypass -File .\install.ps1"
