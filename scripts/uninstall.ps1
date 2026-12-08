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
# A folder given relative to where this is run from is that folder, whatever the current folder is below.
$InstallDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir)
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
# Is this file in that folder, at any depth? A folder that only begins with the same letters
# (Asterism2 beside Asterism) is another folder.
function Test-InFolder([string]$file, [string]$folder) {
  return $file.StartsWith($folder.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)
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

# Run from a session of the service it removes, this script would end with it, halfway. The
# service records its process in daemon.json while it runs.
$service = try { [int](Get-Content (Join-Path $dataDir 'daemon.json') -Raw -Encoding UTF8 | ConvertFrom-Json).pid } catch { 0 }
$serviceProcess = if ($service) { Get-Process -Id $service -ErrorAction SilentlyContinue }
if ($serviceProcess -and $serviceProcess.Path -and (Test-InFolder $serviceProcess.Path $InstallDir) -and (Test-StartedBy $service)) {
  throw 'This runs inside a session of Asterism, which is stopped first, and this script with it. Run it from a terminal that Asterism did not open (PowerShell from the Start menu). Nothing was changed.'
}

# Not in the folder that is about to be removed: Windows does not remove a folder a program is in.
# PowerShell's own place and the process's are two things.
Set-Location $env:TEMP
[Environment]::CurrentDirectory = $env:TEMP

Step 'Stopping the service'
if ((Test-Path $node) -and (Test-Path $main)) { & $node $main stop | Out-Null }
Get-OwnTasks | Stop-ScheduledTask -ErrorAction SilentlyContinue
# Anything still running from the install folder (e.g. the desktop window).
Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and (Test-InFolder $_.Path $InstallDir) } | Stop-Process -Force -ErrorAction SilentlyContinue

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
$userPath = Get-UserPath
$newPath = Get-PathWithoutCommand $userPath.Text $InstallDir
if ($newPath -cne $userPath.Text) {
  Set-UserPath $newPath $userPath.Kind
  Send-EnvironmentChanged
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
