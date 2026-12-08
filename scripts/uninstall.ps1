<#
.SYNOPSIS
  Removes Asterism for the current user: stops the service (ending its
  sessions), removes the sign-in task, firewall rule, Start menu entry, PATH entry and
  program files. Settings, tokens and machine list stay unless -RemoveData is given.
  Other Windows accounts' Asterism on this PC is left alone.
#>
[CmdletBinding()]
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\Asterism'),
  [switch]$RemoveData
)

$ErrorActionPreference = 'Stop'
$dataDir = if ($env:ASTERISM_HOME) { $env:ASTERISM_HOME } else { Join-Path $env:LOCALAPPDATA 'Asterism' }
$taskName = "Asterism ($env:USERNAME)"
$legacyTaskName = 'Asterism' # 0.8.0 and earlier: one name for every account
$node = Join-Path $InstallDir 'runtime\node.exe'
$main = Join-Path $InstallDir 'app\dist\daemon\main.js'
$me = [Security.Principal.WindowsIdentity]::GetCurrent()

function Step([string]$m) { Write-Host "==> $m" -ForegroundColor Cyan }
# The user PATH without this install's folders: <InstallDir>\bin (the `asterism` command) and
# <InstallDir> itself, which 0.8.1 and earlier put there. The other entries keep their order and
# spelling.
function Get-PathWithoutCommand([string]$path, [string]$installDir) {
  $root = $installDir.TrimEnd('\')
  $entries = @(($path -split ';') | Where-Object { $_ })
  $kept = @($entries | Where-Object { ($_.TrimEnd('\') -ine $root) -and ($_.TrimEnd('\') -ine "$root\bin") })
  if ($kept.Count -eq $entries.Count) { return $path } # nothing of ours on it: not a character changes
  return $kept -join ';'
}
# This account's sign-in tasks: the one named for it, and one from 0.8.0 or earlier ('Asterism')
# that runs as this account. Another account's task is left alone.
function Get-OwnTasks {
  @(Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) +
  @(Get-ScheduledTask -TaskName $legacyTaskName -ErrorAction SilentlyContinue | Where-Object {
      $id = $_.Principal.UserId
      $id -and ($id -ieq $env:USERNAME -or $id -ieq "$env:USERDOMAIN\$env:USERNAME" -or $id -ieq $me.User.Value)
    })
}

Set-Location $env:TEMP

Step 'Stopping the service'
if ((Test-Path $node) -and (Test-Path $main)) { & $node $main stop | Out-Null }
Get-OwnTasks | Stop-ScheduledTask -ErrorAction SilentlyContinue
# Anything still running from the install folder (e.g. the desktop window).
Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue

Step 'Removing the sign-in task'
Get-OwnTasks | Unregister-ScheduledTask -Confirm:$false -ErrorAction SilentlyContinue

# This account's firewall rules are the ones for its own node.exe, whatever their name; another
# account's rule admits that account's node.exe and stays.
$rules = @(Get-NetFirewallApplicationFilter -Program $node -ErrorAction SilentlyContinue | Get-NetFirewallRule -ErrorAction SilentlyContinue)
if ($rules) {
  Step 'Removing the firewall rule (administrator approval)'
  $nodeQuoted = $node -replace "'", "''" # a profile such as C:\Users\O'Brien
  $cmd = "Get-NetFirewallApplicationFilter -Program '$nodeQuoted' -ErrorAction SilentlyContinue | Get-NetFirewallRule -ErrorAction SilentlyContinue | Remove-NetFirewallRule"
  try { Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', $cmd }
  catch { Write-Warning "Remove the firewall rule '$($rules[0].DisplayName)' manually." }
}

Step 'Removing the Start menu entry and PATH entry'
Remove-Item (Join-Path ([Environment]::GetFolderPath('Programs')) 'Asterism.lnk') -ErrorAction SilentlyContinue
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($userPath) {
  $newPath = Get-PathWithoutCommand $userPath $InstallDir
  if ($newPath -cne $userPath) { [Environment]::SetEnvironmentVariable('Path', $newPath, 'User') }
}

Step "Removing $InstallDir"
if (Test-Path $InstallDir) { Remove-Item -Recurse -Force $InstallDir }

if ($RemoveData) {
  Step "Removing settings and logs in $dataDir"
  if (Test-Path $dataDir) { Remove-Item -Recurse -Force $dataDir }
} else {
  Write-Host "    Kept settings, tokens and the machine list in $dataDir (use -RemoveData to delete them)."
}
Write-Host 'Asterism was removed.' -ForegroundColor Green
