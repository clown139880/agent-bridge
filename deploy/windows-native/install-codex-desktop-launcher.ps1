<#
Makes Codex Desktop host its App Server through the Agent Bridge launcher, so the Desktop stays the
only writer of its threads and the Bridge drives the same App Server (CODEX_DESKTOP_SHARED=true).

- Compiles codex-desktop-launcher.cs into <InstallDirectory>\codex.exe and points it at Node and
  <BridgeRoot>\apps\bridge\dist\codex-desktop-launcher.js. Run it from the Bridge's `current`
  release so later releases are picked up without reinstalling.
- Sets the user variable CODEX_CLI_PATH to that executable. An existing value set by something
  else is left alone unless -Force; the previous value is kept for the uninstaller.
- Sets CODEX_DESKTOP_SHARED=true in the Bridge env file.

Restart Codex Desktop once afterwards (it reads CODEX_CLI_PATH at start), then restart the Bridge.
Undo with uninstall-codex-desktop-launcher.ps1.
#>
param(
    [string]$BridgeRoot = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)),
    [string]$InstallDirectory = "$env:LOCALAPPDATA\agent-bridge\codex-desktop",
    [string]$NodePath,
    [string]$EnvFile = "$env:LOCALAPPDATA\agent-bridge\bridge.env",
    [switch]$SkipEnvFile,
    [switch]$Force
)
$ErrorActionPreference = 'Stop'
$script = Join-Path $BridgeRoot 'apps\bridge\dist\codex-desktop-launcher.js'
if (-not (Test-Path -LiteralPath $script -PathType Leaf)) { throw "Bridge release has no launcher: $script" }
if (-not $NodePath) { $NodePath = (Get-Command node.exe -ErrorAction Stop).Source }
$executable = Join-Path $InstallDirectory 'codex.exe'
$previousFile = Join-Path $InstallDirectory 'previous-codex-cli-path.txt'

$current = [Environment]::GetEnvironmentVariable('CODEX_CLI_PATH', 'User')
if ($current -and $current -ine $executable -and -not $Force) {
    throw "CODEX_CLI_PATH is already set to $current; rerun with -Force to replace it (the uninstaller restores it)"
}

New-Item -ItemType Directory -Path $InstallDirectory -Force | Out-Null
# A running Desktop holds the old executable open; Windows allows renaming it out of the way.
$build = Join-Path $InstallDirectory "codex.$PID.new.exe"
Add-Type -TypeDefinition (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'codex-desktop-launcher.cs')) `
    -OutputAssembly $build -OutputType ConsoleApplication
foreach ($stale in Get-ChildItem -LiteralPath $InstallDirectory -Filter 'codex.*.old.exe' -ErrorAction SilentlyContinue) {
    Remove-Item -LiteralPath $stale.FullName -Force -ErrorAction SilentlyContinue
}
if (Test-Path -LiteralPath $executable) {
    Move-Item -LiteralPath $executable -Destination (Join-Path $InstallDirectory "codex.$PID.old.exe") -Force
}
Move-Item -LiteralPath $build -Destination $executable -Force
[IO.File]::WriteAllLines((Join-Path $InstallDirectory 'codex-desktop-launcher.cfg'), [string[]]@("node=$NodePath", "script=$script"))

if ($current -ine $executable) {
    [IO.File]::WriteAllText($previousFile, [string]$current)
    # Setting a User variable through .NET broadcasts WM_SETTINGCHANGE, so a newly started Desktop sees it.
    [Environment]::SetEnvironmentVariable('CODEX_CLI_PATH', $executable, 'User')
}

if (-not $SkipEnvFile) {
    $lines = @()
    if (Test-Path -LiteralPath $EnvFile) { $lines = @([IO.File]::ReadAllLines($EnvFile) | Where-Object { $_ -notmatch '^\s*CODEX_DESKTOP_SHARED\s*=' }) }
    [IO.File]::WriteAllLines($EnvFile, [string[]]($lines + 'CODEX_DESKTOP_SHARED=true'))
}

Write-Output "Installed $executable -> $script"
Write-Output 'Restart Codex Desktop once, then restart the Bridge.'
