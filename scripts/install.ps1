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

  Each Windows account installs its own copy: the task and the firewall rule are this
  account's, and other accounts' are left alone. One account at a time can run it on a port.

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
  Do not add the `asterism` command (the bin folder in the program folder) to your PATH.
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
# A folder given relative to where this is run from is that folder, also for the programs started below.
$InstallDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir)
$src = $PSScriptRoot
$dataDir = if ($env:ASTERISM_HOME) { $env:ASTERISM_HOME } else { Join-Path $env:LOCALAPPDATA 'Asterism' }
# Named for this account, so that every account on the PC can install its own.
$taskName = "Asterism ($env:USERNAME)"
$legacyTaskName = 'Asterism' # 0.8.0 and earlier: one name for every account
$ruleName = "Asterism ($env:USERNAME, Tailscale only)"
$node = Join-Path $InstallDir 'runtime\node.exe'
$main = Join-Path $InstallDir 'app\dist\daemon\main.js'
$runtimeRoot = [IO.Path]::GetFullPath((Join-Path $InstallDir 'runtime')).TrimEnd('\') + '\'
$cfgPath = Join-Path $dataDir 'config.json'
$utf8 = New-Object System.Text.UTF8Encoding $false
$me = [Security.Principal.WindowsIdentity]::GetCurrent()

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
# This account's sign-in tasks: the one named for it, and one from 0.8.0 or earlier ('Asterism')
# that runs as this account. Another account's task is left alone (a standard token does not even
# see it).
function Get-OwnTasks {
  @(Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) +
  @(Get-ScheduledTask -TaskName $legacyTaskName -ErrorAction SilentlyContinue | Where-Object {
      $id = $_.Principal.UserId
      $id -and ($id -ieq $env:USERNAME -or $id -ieq "$env:USERDOMAIN\$env:USERNAME" -or $id -ieq $me.User.Value)
    })
}
# The user PATH with the `asterism` command on it: <InstallDir>\bin is added, and <InstallDir>
# itself, which 0.8.1 and earlier put there, is taken off. That folder also holds Asterism.exe,
# and Windows starts an .exe before a .cmd of the same name: `asterism status` opened the window.
# The other entries keep their order and spelling.
function Get-PathWithCommand([string]$path, [string]$installDir) {
  $root = $installDir.TrimEnd('\')
  $bin = "$root\bin"
  $entries = @(($path -split ';') | Where-Object { $_ })
  $kept = @($entries | Where-Object { $_.TrimEnd('\') -ine $root })
  $hasBin = @($kept | Where-Object { $_.TrimEnd('\') -ieq $bin }).Count -gt 0
  if ($hasBin -and $kept.Count -eq $entries.Count) { return $path } # as it should be: not a character changes
  if (-not $hasBin) { $kept += $bin }
  return $kept -join ';'
}
# The user PATH as the registry holds it, and the kind of value it is. Not through
# [Environment]::GetEnvironmentVariable and SetEnvironmentVariable: the first gives the text with
# every %NAME% already replaced, the second saves it as plain text (REG_SZ). Writing back what was
# read that way freezes %USERPROFILE%\tools and the like at today's value, for every program of
# this account. So the entry is read as it is written, and saved with the kind it had.
function Get-UserPath([string]$key = 'HKCU:\Environment') {
  $k = Get-Item -LiteralPath $key
  $name = @($k.GetValueNames()) | Where-Object { $_ -ieq 'Path' } | Select-Object -First 1
  # None yet: the kind Windows itself gives it.
  if (-not $name) { return [pscustomobject]@{ Text = ''; Kind = [Microsoft.Win32.RegistryValueKind]::ExpandString } }
  return [pscustomobject]@{
    Text = [string]$k.GetValue($name, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    Kind = $k.GetValueKind($name)
  }
}
function Set-UserPath([string]$text, [Microsoft.Win32.RegistryValueKind]$kind, [string]$key = 'HKCU:\Environment') {
  if ($kind -ne 'String' -and $kind -ne 'ExpandString') { throw "The user PATH is stored as $kind, not as text: it was left as it is." }
  Set-ItemProperty -LiteralPath $key -Name 'Path' -Value $text -Type $kind
}
# Tells the programs that are running (Explorer, and so the terminals opened from now on) that
# the environment changed. SetEnvironmentVariable does that at every call; asked to remove a
# variable that does not exist, it changes nothing else.
function Send-EnvironmentChanged {
  [Environment]::SetEnvironmentVariable("AsterismInstall$PID", $null, 'User')
}
# Runs a program and shows nothing of what it prints. Windows PowerShell 5.1 turns what a program
# writes to stderr into an error as soon as it is redirected, and with $ErrorActionPreference
# 'Stop' that error ends the script: the preference is 'Continue' for the length of the call.
function Invoke-Quietly([string]$program, [string[]]$arguments) {
  $ErrorActionPreference = 'Continue'
  & $program @arguments 2>&1 | Out-Null
}
# Was this process started, however many steps back, by the process with that id? Windows keeps
# the id of a parent that has ended and may give it to a new process: a "parent" that started
# after its child is not its parent.
function Test-StartedBy([int]$ancestor, [int]$from = $PID) {
  $child = Get-CimInstance Win32_Process -Filter "ProcessId = $from" -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 64 -and $child; $i++) {
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($child.ParentProcessId)" -ErrorAction SilentlyContinue
    if (-not $parent -or $parent.CreationDate -gt $child.CreationDate) { return $false }
    if ($parent.ProcessId -eq $ancestor) { return $true }
    $child = $parent
  }
  return $false
}
# This account's firewall rules: the ones for its own node.exe, whatever their name.
function Get-OwnFirewallRules {
  @(Get-NetFirewallApplicationFilter -Program $node -ErrorAction SilentlyContinue | Get-NetFirewallRule -ErrorAction SilentlyContinue)
}
# Is the Asterism answering on this port another one than this account's (most likely another
# Windows account signed in on this PC)? Each service records its process in daemon.json once it
# listens, so the process holding the port tells.
function Test-ForeignService([int]$p) {
  if (-not (Test-Daemon $p)) { return $false }
  $listener = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $listener) { return $false }
  $recorded = try { [int](Get-Content (Join-Path $dataDir 'daemon.json') -Raw -Encoding UTF8 | ConvertFrom-Json).pid } catch { 0 }
  if ($recorded) { return $listener.OwningProcess -ne $recorded }
  $proc = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
  return -not ($proc -and $proc.Path -and $proc.Path.StartsWith($runtimeRoot, [StringComparison]::OrdinalIgnoreCase))
}

# ------------------------------------------------------------------ checks
if (-not [Environment]::Is64BitOperatingSystem) { throw '64-bit Windows is required.' }
$build = [Environment]::OSVersion.Version.Build
if ($build -lt 17763) { throw "Windows 10 version 1809 (build 17763) or later is required for ConPTY; this PC runs build $build." }
foreach ($p in 'runtime\node.exe', 'app\dist\daemon\main.js', 'asterism.cmd', 'bin\asterism.cmd') {
  if (-not (Test-Path (Join-Path $src $p))) { throw "Run install.ps1 from the extracted release folder ($p is missing)." }
}
if ($Hub -and $LocalOnly) { throw '-Hub needs remote access over Tailscale; it cannot be combined with -LocalOnly.' }
if ($Port -ne 0 -and ($Port -lt 1024 -or $Port -gt 65534)) { throw '-Port must be between 1024 and 65534 (the next port is used for previews). Nothing was changed.' }
# These would fail halfway through, after the service was stopped, so refuse before changing anything.
if ((Test-Path $cfgPath) -and -not (Read-Config)) {
  throw "$cfgPath cannot be read as JSON. It holds this PC's identity and tokens: correct it, or move it away to start with new ones, then run install.ps1 again. Nothing was changed."
}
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
  if ((Test-Path $oldNode) -and (Test-Path $oldMain)) { Invoke-Quietly $oldNode @($oldMain, 'stop') }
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
  $userPath = Get-UserPath
  if (($userPath.Text -split ';') -contains $oldInstall) {
    Set-UserPath ((($userPath.Text -split ';') | Where-Object { $_ -and ($_ -ne $oldInstall) }) -join ';') $userPath.Kind
    Send-EnvironmentChanged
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
# Another account's service is not ours to stop, and this one could not listen beside it.
$newPort = if ($Port -gt 0) { $Port } else { $currentPort }
if (Test-ForeignService $newPort) {
  $other = if ($newPort -eq 7430) { 7440 } else { 7430 }
  throw "Port $newPort is used by an Asterism that is not this account's, most likely another Windows account's signed in on this PC. One account at a time can use a port: sign that account out and run install.ps1 again, or give this account its own port (install.ps1 -Port $other). Nothing was changed."
}
if ((Test-Daemon $currentPort) -and -not (Test-ForeignService $currentPort)) {
  # Run from a session of the service it updates, this installer would end with it, halfway.
  $running = Get-NetTCPConnection -LocalPort $currentPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($running -and (Test-StartedBy $running.OwningProcess)) {
    throw 'This runs inside a session of Asterism, which the update stops, and this installer with it. Run it from a terminal that Asterism did not open (PowerShell from the Start menu). Nothing was changed.'
  }
  if (-not $Force) {
    $answer = Read-Host 'Asterism is running. Updating restarts it and ends the sessions running on this PC. Continue? [y/N]'
    if ($answer -notmatch '^(y|yes|s|si)$') { throw 'Cancelled; nothing was changed.' }
  }
  Step 'Stopping the running service'
  if ((Test-Path $node) -and (Test-Path $main)) { Invoke-Quietly $node @($main, 'stop') }
  # Stopping ends every session first, which takes up to ~20 s when a program is slow to close.
  $deadline = (Get-Date).AddSeconds(30)
  while ((Test-Daemon $currentPort) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  if (Test-Daemon $currentPort) {
    # Still answering: end the service started from this install folder (its sessions end with it,
    # which the person has just agreed to).
    $service = Get-Process -Name 'node' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($runtimeRoot, [StringComparison]::OrdinalIgnoreCase) }
    if ($service) {
      Info 'The service did not stop in time; ending it.'
      $service | Stop-Process -Force
      $service | ForEach-Object { $_.WaitForExit(10000) | Out-Null }
    }
    for ($i = 0; $i -lt 20 -and (Test-Daemon $currentPort); $i++) { Start-Sleep -Milliseconds 250 }
    if (Test-Daemon $currentPort) { throw "Another Asterism, not started from $InstallDir, is using port $currentPort. Stop it and try again; the installed files were not changed." }
  }
}
Get-OwnTasks | Stop-ScheduledTask -ErrorAction SilentlyContinue

# ------------------------------------------------------------------ files
Step "Installing to $InstallDir"
New-Item -ItemType Directory -Force $InstallDir | Out-Null
foreach ($dir in 'app', 'runtime', 'docs', 'bin') {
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
# Let the service create config.json with fresh tokens, then apply the options. url writes it
# before it looks at the port. When an Asterism that is not this account's holds the port the file
# names (the one an install moving to -Port leaves), url refuses to print the sign-in link, which
# is not needed here: what it says on stderr is shown only if config.json is still not there.
$said = & { $ErrorActionPreference = 'Continue'; & $node $main url 2>&1 } | Where-Object { $_ -is [Management.Automation.ErrorRecord] }
$cfg = Read-Config
if (-not $cfg) { throw "Could not create $cfgPath. $($said -join ' ')" }
if ($Port -gt 0) { $cfg.port = $Port }
if ($LocalOnly) { $cfg.bindTailscale = $false }
elseif ($PSBoundParameters.ContainsKey('LocalOnly')) { $cfg.bindTailscale = $true }
[IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json -Depth 8), $utf8)
$port = [int]$cfg.port
Info "Data and logs: $dataDir"
Info "Port: $port; remote access over Tailscale: $(if ($cfg.bindTailscale) { 'on' } else { 'off' })"

if (-not $NoPath) {
  $userPath = Get-UserPath
  $newPath = Get-PathWithCommand $userPath.Text $InstallDir
  if ($newPath -cne $userPath.Text) {
    Set-UserPath $newPath $userPath.Kind
    Send-EnvironmentChanged
    Info "Added $(Join-Path $InstallDir 'bin') to your PATH (new terminals can run 'asterism')"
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
  # Once the task under this account's name is in place, the one from 0.8.0 or earlier goes.
  Get-OwnTasks | Where-Object { $_.TaskName -eq $legacyTaskName } | Unregister-ScheduledTask -Confirm:$false
  Info "Task '$taskName' starts the service when $user signs in"
}

# ------------------------------------------------------------------ firewall (Tailscale only)
if ($cfg.bindTailscale -and -not $NoFirewall) {
  Step 'Allowing the service port from Tailscale addresses only'
  # Rules are found by the program they admit, never by name: every account on this PC has its
  # own node.exe and its own rule. A correct one is kept whatever its name (0.8.0 and earlier
  # named it 'Asterism (Tailscale only)'), so an update asks for nothing.
  $own = @(Get-OwnFirewallRules)
  $ok = ($own.Count -eq 1) -and ("$($own[0].Action)" -eq 'Allow') -and ("$($own[0].Direction)" -eq 'Inbound') -and
    ("$($own[0].Enabled)" -eq 'True') -and ((($own[0] | Get-NetFirewallPortFilter).LocalPort) -eq "$port")
  if ($ok) {
    Info "Firewall rule already in place ('$($own[0].DisplayName)')"
  } else {
    # Every rule for this node.exe is replaced: one with another port, and block rules (created
    # when someone clicks Cancel on a Windows firewall alert), which would override the allow
    # rule. So is the rule of Agent Control Center (the former name) for its own node.exe.
    $q = { param($s) $s -replace "'", "''" } # a profile such as C:\Users\O'Brien
    $nodeQuoted = & $q $node
    $oldNodeQuoted = & $q (Join-Path $oldInstall 'runtime\node.exe')
    $cmd = "Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object { `$_.Program -in @('$nodeQuoted', '$oldNodeQuoted') } | Get-NetFirewallRule -ErrorAction SilentlyContinue | Remove-NetFirewallRule; " +
      "New-NetFirewallRule -DisplayName '$(& $q $ruleName)' -Description 'Asterism of $(& $q $env:USERNAME): inbound TCP $port from Tailscale (100.64.0.0/10) only.' " +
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
    if (Get-OwnFirewallRules | Where-Object { "$($_.Action)" -eq 'Allow' }) { Info "Rule '$ruleName' created" }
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
  # This PC's name in Tailscale, which is what you pick in Add machine on the other PC. The
  # preference is 'Continue' for the length of the call, as in Invoke-Quietly: under Windows
  # PowerShell 5.1 a warning tailscale writes to stderr would otherwise cost the whole answer.
  $tsName = try { ((& { $ErrorActionPreference = 'Continue'; tailscale status --json 2>$null } | ConvertFrom-Json).Self.DNSName -split '\.')[0] } catch { $null }
  if (-not $tsName) { $tsName = $env:COMPUTERNAME.ToLower() }
  Write-Host ''
  Write-Host "To use this PC from another one: open Asterism there, Machines > Add machine, and add '$tsName'." -ForegroundColor Yellow
}
