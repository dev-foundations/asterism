<#
.SYNOPSIS
Builds the Agent Control Center desktop window into dist/desktop/AgentControlCenter.exe.

.NOTES
The exe is a framework-dependent single file: the machine that runs it needs the .NET 10 Desktop Runtime
(Microsoft.WindowsDesktop.App 10.x) and the Microsoft Edge WebView2 Runtime. Building needs the .NET 10 SDK.
Paths resolve from the repository root, so the script works from any current directory.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$project = Join-Path $repoRoot 'desktop/AgentControlCenter.Desktop'
$output = Join-Path $repoRoot 'dist/desktop'

$publishArgs = @(
    'publish', $project,
    '-c', 'Release',
    '-r', 'win-x64',
    '--self-contained', 'false',
    '-p:PublishSingleFile=true',
    '-p:IncludeNativeLibrariesForSelfExtract=true',
    '-o', $output
)
& dotnet @publishArgs
if ($LASTEXITCODE -ne 0) {
    throw "dotnet publish failed with exit code $LASTEXITCODE"
}

$exe = Get-Item (Join-Path $output 'AgentControlCenter.exe')
Write-Host ("Built {0} ({1:N1} MB)" -f $exe.FullName, ($exe.Length / 1MB))
