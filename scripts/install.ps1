<#
.SYNOPSIS
  Installs or updates Asterism for the current Windows user.

.DESCRIPTION
  Run it from the extracted release folder:
      powershell -ExecutionPolicy Bypass -File .\install.ps1

  It copies the app and its private Node.js runtime to %LOCALAPPDATA%\Programs,
  registers a sign-in task that starts the service as you (never as SYSTEM, so the
  CLIs keep your login, PATH and settings), adds a Windows Firewall rule that allows
  the service port only from Tailscale addresses (one UAC prompt), adds a Start menu
  entry and the `asterism` command, starts the service and prints the name to add this PC
  with from another one.

.PARAMETER Hub
  Optional. A PC that should list this one right away (its name in Tailscale, e.g. davinci),
  for a machine nobody will sit at. Usually you add machines from the app instead.
.PARAMETER InstallDir
  Program folder (default %LOCALAPPDATA%\Programs\Asterism). Give uninstall.ps1 the same folder.
.PARAMETER LocalOnly
  Do not accept connections from other machines (this PC only manages itself and others).
.PARAMETER Port
  Service port (default 7420, or the one already configured).
.PARAMETER NoFirewall
  Skip the firewall rule (no UAC prompt). Other machines cannot reach this one then.
.PARAMETER NoAutostart
  Do not start the service at sign-in.
.PARAMETER NoShortcuts
  Do not create the Start menu entry.
.PARAMETER NoPath
  Do not add the program folder (the `asterism` command) to your PATH.
.PARAMETER Force
  Do not ask before stopping a running service during an update.
#>
[CmdletBinding()]
param(
  [string]$Hub,
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\Asterism'),
  [int]$Port = 0,
  [switch]$LocalOnly,
  [switch]$NoFirewall,
  [switch]$NoAutostart,
  [switch]$NoShortcuts,
  [switch]$NoPath,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$src = $PSScriptRoot
$dataDir = if ($env:ASTERISM_HOME) { $env:ASTERISM_HOME } else { Join-Path $env:LOCALAPPDATA 'Asterism' }
$taskName = 'Asterism'
$ruleName = 'Asterism (Tailscale only)'
$node = Join-Path $InstallDir 'runtime\node.exe'
$main = Join-Path $InstallDir 'app\dist\daemon\main.js'
$cfgPath = Join-Path $dataDir 'config.json'
$utf8 = New-Object System.Text.UTF8Encoding $false

function Step([string]$m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Info([string]$m) { Write-Host "    $m" }
function Test-Daemon([int]$p) {
  try { return (Invoke-RestMethod "http://127.0.0.1:$p/healthz" -TimeoutSec 2).app -eq 'asterism' } catch { return $false }
}
function Read-Config {
  # -Encoding UTF8: Windows PowerShell 5.1 would read the BOM-less file as ANSI and mangle non-ASCII text.
  if (Test-Path $cfgPath) { try { return Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { } }
  return $null
}

# ------------------------------------------------------------------ checks
if (-not [Environment]::Is64BitOperatingSystem) { throw '64-bit Windows is required.' }
$build = [Environment]::OSVersion.Version.Build
if ($build -lt 17763) { throw "Windows 10 version 1809 (build 17763) or later is required for ConPTY; this PC runs build $build." }
foreach ($p in 'runtime\node.exe', 'app\dist\daemon\main.js', 'asterism.cmd') {
  if (-not (Test-Path (Join-Path $src $p))) { throw "Run install.ps1 from the extracted release folder ($p is missing)." }
}
if ($Hub -and $LocalOnly) { throw '-Hub needs remote access over Tailscale; it cannot be combined with -LocalOnly.' }
# Both would fail halfway through, after the service was stopped, so refuse before changing anything.
if ([IO.Path]::GetFullPath($src).TrimEnd('\') -ieq [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')) {
  throw "Run install.ps1 from the extracted release folder, not from the installed copy in $InstallDir. Nothing was changed."
}
$installRoot = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\') + '\'
if (Get-Process -Name 'Asterism' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($installRoot, [StringComparison]::OrdinalIgnoreCase) }) {
  throw 'Close the Asterism window first (it runs from the folder being updated), then run install.ps1 again. Nothing was changed.'
}

# ------------------------------------------------------------------ replace Agent Control Center 0.1 (Asterism's former name)
# Remove this block once no PC runs 0.1 any more.
$oldInstall = Join-Path $env:LOCALAPPDATA 'Programs\AgentControlCenter'
$oldData = Join-Path $env:LOCALAPPDATA 'AgentControlCenter'
$oldTask = Get-ScheduledTask -TaskName 'Agent Control Center' -ErrorAction SilentlyContinue
if ($oldTask -or (Test-Path $oldInstall)) {
  if (Get-Process -Name 'AgentControlCenter' -ErrorAction SilentlyContinue) {
    throw 'Close the Agent Control Center window first, then run install.ps1 again. Nothing was changed.'
  }
  if (-not $Force) {
    $answer = Read-Host 'Agent Control Center (the former name of Asterism) is installed. Replace it? Its sessions end; settings, tokens and machines move to Asterism. [y/N]'
    if ($answer -notmatch '^(y|yes|s|si)$') { throw 'Cancelled; nothing was changed.' }
  }
  Step 'Replacing Agent Control Center (the former name)'
  $oldNode = Join-Path $oldInstall 'runtime\node.exe'
  $oldMain = Join-Path $oldInstall 'app\dist\daemon\main.js'
  if ((Test-Path $oldNode) -and (Test-Path $oldMain)) { & $oldNode $oldMain stop 2>&1 | Out-Null }
  if ($oldTask) {
    $oldTask | Stop-ScheduledTask -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName 'Agent Control Center' -Confirm:$false
  }
  # Wait for everything started from the old folder to exit (ending its sessions takes up to ~20 s).
  $oldRoot = [IO.Path]::GetFullPath($oldInstall).TrimEnd('\') + '\'
  $deadline = (Get-Date).AddSeconds(30)
  do {
    $left = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($oldRoot, [StringComparison]::OrdinalIgnoreCase) })
    if (-not $left) { break }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  if ($left) { $left | Stop-Process -Force; $left | ForEach-Object { $_.WaitForExit(10000) | Out-Null } }
  Remove-Item (Join-Path ([Environment]::GetFolderPath('Programs')) 'Agent Control Center.lnk') -ErrorAction SilentlyContinue
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if ($userPath -and (($userPath -split ';') -contains $oldInstall)) {
    [Environment]::SetEnvironmentVariable('Path', ((($userPath -split ';') | Where-Object { $_ -and ($_ -ne $oldInstall) }) -join ';'), 'User')
  }
  # Same machine identity, tokens and paired machines under the new name.
  if ((Test-Path $oldData) -and -not (Test-Path $dataDir)) {
    Move-Item $oldData $dataDir
    Info "Moved settings, tokens and machines to $dataDir"
  }
  Remove-Item $oldInstall -Recurse -Force -ErrorAction SilentlyContinue
}

# ------------------------------------------------------------------ stop a running copy (update)
$cfg = Read-Config
$currentPort = if ($cfg -and $cfg.port) { [int]$cfg.port } else { 7420 }
if (Test-Daemon $currentPort) {
  if (-not $Force) {
    $answer = Read-Host 'Asterism is running. Updating restarts it and ends the sessions running on this PC. Continue? [y/N]'
    if ($answer -notmatch '^(y|yes|s|si)$') { throw 'Cancelled; nothing was changed.' }
  }
  Step 'Stopping the running service'
  if ((Test-Path $node) -and (Test-Path $main)) { & $node $main stop 2>&1 | Out-Null }
  # Stopping ends every session first, which takes up to ~20 s when a program is slow to close.
  $deadline = (Get-Date).AddSeconds(30)
  while ((Test-Daemon $currentPort) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  if (Test-Daemon $currentPort) {
    # Still answering: end the service started from this install folder (its sessions end with it,
    # which the person has just agreed to).
    $runtime = [IO.Path]::GetFullPath((Join-Path $InstallDir 'runtime')).TrimEnd('\') + '\'
    $service = Get-Process -Name 'node' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($runtime, [StringComparison]::OrdinalIgnoreCase) }
    if ($service) {
      Info 'The service did not stop in time; ending it.'
      $service | Stop-Process -Force
      $service | ForEach-Object { $_.WaitForExit(10000) | Out-Null }
    }
    for ($i = 0; $i -lt 20 -and (Test-Daemon $currentPort); $i++) { Start-Sleep -Milliseconds 250 }
    if (Test-Daemon $currentPort) { throw "Another Asterism, not started from $InstallDir, is using port $currentPort. Stop it and try again; the installed files were not changed." }
  }
}
Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Stop-ScheduledTask -ErrorAction SilentlyContinue

# ------------------------------------------------------------------ files
Step "Installing to $InstallDir"
New-Item -ItemType Directory -Force $InstallDir | Out-Null
foreach ($dir in 'app', 'runtime', 'docs') {
  if (Test-Path (Join-Path $src $dir)) {
    robocopy (Join-Path $src $dir) (Join-Path $InstallDir $dir) /MIR /NFL /NDL /NJH /NJS /NP /R:2 /W:1 | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Copying $dir failed (robocopy exit code $LASTEXITCODE)" }
  }
}
foreach ($file in 'asterism.cmd', 'install.ps1', 'uninstall.ps1', 'README.md', 'Asterism.exe') {
  $from = Join-Path $src $file
  if (Test-Path $from) { Copy-Item $from (Join-Path $InstallDir $file) -Force }
}
# Files from a downloaded zip carry the "downloaded from the internet" mark.
Get-ChildItem $InstallDir -Recurse -File | Unblock-File -ErrorAction SilentlyContinue
$global:LASTEXITCODE = 0

# ------------------------------------------------------------------ configuration
Step 'Configuring'
New-Item -ItemType Directory -Force $dataDir | Out-Null
# Let the service create config.json with fresh tokens, then apply the options.
& $node $main url | Out-Null
$cfg = Read-Config
if (-not $cfg) { throw "Could not create $cfgPath" }
if ($Port -gt 0) { $cfg.port = $Port }
if ($LocalOnly) { $cfg.bindTailscale = $false }
elseif ($PSBoundParameters.ContainsKey('LocalOnly')) { $cfg.bindTailscale = $true }
[IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json -Depth 8), $utf8)
$port = [int]$cfg.port
Info "Data and logs: $dataDir"
Info "Port: $port; remote access over Tailscale: $(if ($cfg.bindTailscale) { 'on' } else { 'off' })"

if (-not $NoPath) {
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not $userPath) { $userPath = '' }
  if (($userPath -split ';') -notcontains $InstallDir) {
    [Environment]::SetEnvironmentVariable('Path', (($userPath.TrimEnd(';') + ';' + $InstallDir).TrimStart(';')), 'User')
    Info "Added $InstallDir to your PATH (new terminals can run 'asterism')"
  }
}

# ------------------------------------------------------------------ autostart at sign-in
if (-not $NoAutostart) {
  Step 'Registering the sign-in task'
  # conhost --headless gives the service a console without a window, so nothing flashes at
  # sign-in, even when Windows Terminal is the default terminal.
  $action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\conhost.exe') -Argument "--headless `"$node`" `"$main`" serve" -WorkingDirectory $InstallDir
  $user = "$env:USERDOMAIN\$env:USERNAME"
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
  # -Priority 4 = normal. The default (7) runs the service, and so every session and agent, below normal.
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Priority 4 `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description 'Starts the Asterism service for this user. Sessions run as this user, in this sign-in session.' -Force | Out-Null
  Info "Task '$taskName' starts the service when $user signs in"
}

# ------------------------------------------------------------------ firewall (Tailscale only)
if ($cfg.bindTailscale -and -not $NoFirewall) {
  Step 'Allowing the service port from Tailscale addresses only'
  $existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
  $ok = $false
  if ($existing) {
    $portFilter = $existing | Get-NetFirewallPortFilter
    $appFilter = $existing | Get-NetFirewallApplicationFilter
    $ok = ($portFilter.LocalPort -eq "$port") -and ($appFilter.Program -eq $node)
  }
  if ($ok) {
    Info 'Firewall rule already in place'
  } else {
    # Block rules for this node.exe (created when someone clicks Cancel on a Windows
    # firewall alert) would override the allow rule, so they are removed too.
    $nodeQuoted = $node -replace "'", "''" # a profile such as C:\Users\O'Brien
    $cmd = "Get-NetFirewallApplicationFilter -Program '$nodeQuoted' -ErrorAction SilentlyContinue | Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { `$_.Action -eq 'Block' } | Remove-NetFirewallRule; " +
      "Remove-NetFirewallRule -DisplayName '$ruleName' -ErrorAction SilentlyContinue; " +
      "Remove-NetFirewallRule -DisplayName 'Agent Control Center (Tailscale only)' -ErrorAction SilentlyContinue; " +
      "New-NetFirewallRule -DisplayName '$ruleName' -Description 'Asterism: inbound TCP $port from Tailscale (100.64.0.0/10) only.' " +
      "-Direction Inbound -Action Allow -Protocol TCP -LocalPort $port -RemoteAddress 100.64.0.0/10 -Program '$nodeQuoted' -Profile Any | Out-Null"
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    try {
      if ($isAdmin) { Invoke-Expression $cmd }
      else {
        Info 'Windows will ask for administrator approval once (firewall rule).'
        Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', $cmd
      }
    } catch {
      Write-Warning "Firewall rule not created ($($_.Exception.Message))."
    }
    if (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue) { Info "Rule '$ruleName' created" }
    else { Write-Warning "Other machines cannot reach this PC until the rule exists. Re-run install.ps1 and approve the prompt." }
  }
}

# ------------------------------------------------------------------ Start menu
if (-not $NoShortcuts) {
  $lnkPath = Join-Path ([Environment]::GetFolderPath('Programs')) 'Asterism.lnk'
  $shell = New-Object -ComObject WScript.Shell
  $lnk = $shell.CreateShortcut($lnkPath)
  $desktopApp = Join-Path $InstallDir 'Asterism.exe'
  $hasDesktopRuntime = (& { try { (dotnet --list-runtimes 2>$null) -match 'Microsoft\.WindowsDesktop\.App 10\.' } catch { $false } })
  if ((Test-Path $desktopApp) -and $hasDesktopRuntime) {
    $lnk.TargetPath = $desktopApp
    $lnk.IconLocation = "$desktopApp,0"
  } else {
    if (Test-Path $desktopApp) { Write-Warning 'The desktop app needs the .NET 10 Desktop Runtime (winget install Microsoft.DotNet.DesktopRuntime.10); the Start menu entry opens the browser UI instead.' }
    $lnk.TargetPath = $node
    $lnk.Arguments = "`"$main`" open"
    $lnk.WindowStyle = 7
    $lnk.IconLocation = "$node,0"
  }
  $lnk.WorkingDirectory = $InstallDir
  $lnk.Description = 'Asterism'
  $lnk.Save()
  Info "Start menu: Asterism"
}

# ------------------------------------------------------------------ start
Step 'Starting the service'
if (-not $NoAutostart) { Start-ScheduledTask -TaskName $taskName }
else { Start-Process (Join-Path $env:SystemRoot 'System32\conhost.exe') -ArgumentList "--headless `"$node`" `"$main`" serve" -WorkingDirectory $InstallDir }
$up = $false
for ($i = 0; $i -lt 80 -and -not $up; $i++) { Start-Sleep -Milliseconds 250; $up = Test-Daemon $port }
if (-not $up) { throw "The service did not start. See $(Join-Path $dataDir 'logs\daemon.log')" }
Info "Running on http://127.0.0.1:$port"

Write-Host ''
Write-Host 'Asterism is installed.' -ForegroundColor Green
Write-Host '  Open it from the Start menu (Asterism) or run:  asterism open'
if ($Hub -and $cfg.bindTailscale) {
  Write-Host ''
  Step "Joining $Hub"
  & $node $main join $Hub
  if ($LASTEXITCODE -eq 0) { Write-Host "  Done: open Asterism on $Hub and this PC is in its list." -ForegroundColor Green }
  else { Write-Warning "Not joined yet. Fix the reason above, then run in a new terminal:  asterism join $Hub" }
} elseif ($cfg.bindTailscale) {
  # This PC's name in Tailscale, which is what you pick in Add machine on the other PC.
  $tsName = try { ((tailscale status --json 2>$null | ConvertFrom-Json).Self.DNSName -split '\.')[0] } catch { $null }
  if (-not $tsName) { $tsName = $env:COMPUTERNAME.ToLower() }
  Write-Host ''
  Write-Host "To use this PC from another one: open Asterism there, Machines > Add machine, and add '$tsName'." -ForegroundColor Yellow
}
