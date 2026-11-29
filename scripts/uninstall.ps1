<#
.SYNOPSIS
  Removes Agent Control Center for the current user: stops the service (ending its
  sessions), removes the sign-in task, firewall rule, Start menu entry, PATH entry and
  program files. Settings, tokens and machine list stay unless -RemoveData is given.
#>
[CmdletBinding()]
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\AgentControlCenter'),
  [switch]$RemoveData
)

$ErrorActionPreference = 'Stop'
$dataDir = if ($env:ACC_HOME) { $env:ACC_HOME } else { Join-Path $env:LOCALAPPDATA 'AgentControlCenter' }
$taskName = 'Agent Control Center'
$ruleName = 'Agent Control Center (Tailscale only)'
$node = Join-Path $InstallDir 'runtime\node.exe'
$main = Join-Path $InstallDir 'app\dist\daemon\main.js'

function Step([string]$m) { Write-Host "==> $m" -ForegroundColor Cyan }

Set-Location $env:TEMP

Step 'Stopping the service'
if ((Test-Path $node) -and (Test-Path $main)) { & $node $main stop | Out-Null }
Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Stop-ScheduledTask -ErrorAction SilentlyContinue
# Anything still running from the install folder (e.g. the desktop window).
Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue

Step 'Removing the sign-in task'
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue

if (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue) {
  Step 'Removing the firewall rule (administrator approval)'
  $cmd = "Remove-NetFirewallRule -DisplayName '$ruleName'"
  try { Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', $cmd } catch { Write-Warning "Remove the firewall rule '$ruleName' manually." }
}

Step 'Removing the Start menu entry and PATH entry'
Remove-Item (Join-Path ([Environment]::GetFolderPath('Programs')) 'Agent Control Center.lnk') -ErrorAction SilentlyContinue
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($userPath) {
  $kept = ($userPath -split ';') | Where-Object { $_ -and ($_ -ne $InstallDir) }
  [Environment]::SetEnvironmentVariable('Path', ($kept -join ';'), 'User')
}

Step "Removing $InstallDir"
if (Test-Path $InstallDir) { Remove-Item -Recurse -Force $InstallDir }

if ($RemoveData) {
  Step "Removing settings and logs in $dataDir"
  if (Test-Path $dataDir) { Remove-Item -Recurse -Force $dataDir }
} else {
  Write-Host "    Kept settings, tokens and the machine list in $dataDir (use -RemoveData to delete them)."
}
Write-Host 'Agent Control Center was removed.' -ForegroundColor Green
