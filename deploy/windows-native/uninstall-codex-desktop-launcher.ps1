<#
Undoes install-codex-desktop-launcher.ps1: restores CODEX_CLI_PATH (only while it still names the
launcher), removes copies of the launcher path that Codex wrote into config.toml MCP server env
tables, and turns CODEX_DESKTOP_SHARED off in the Bridge env file. The launcher files stay unless
-RemoveFiles. Restart Codex Desktop and the Bridge afterwards.
#>
param(
    [string]$InstallDirectory = "$env:LOCALAPPDATA\agent-bridge\codex-desktop",
    [string]$EnvFile = "$env:LOCALAPPDATA\agent-bridge\bridge.env",
    [string]$CodexHome = $(if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }),
    [switch]$RemoveFiles
)
$ErrorActionPreference = 'Stop'
$executable = Join-Path $InstallDirectory 'codex.exe'
$previousFile = Join-Path $InstallDirectory 'previous-codex-cli-path.txt'

$current = [Environment]::GetEnvironmentVariable('CODEX_CLI_PATH', 'User')
if ($current -ieq $executable) {
    $previous = if (Test-Path -LiteralPath $previousFile) { (Get-Content -Raw -LiteralPath $previousFile).Trim() } else { '' }
    [Environment]::SetEnvironmentVariable('CODEX_CLI_PATH', $(if ($previous) { $previous } else { $null }), 'User')
    Write-Output $(if ($previous) { "Restored CODEX_CLI_PATH to $previous" } else { 'Removed CODEX_CLI_PATH' })
} elseif ($current) {
    Write-Output "CODEX_CLI_PATH now names $current; left unchanged"
}

$config = Join-Path $CodexHome 'config.toml'
if (Test-Path -LiteralPath $config) {
    $lines = @([IO.File]::ReadAllLines($config))
    $escaped = [regex]::Escape($executable.Replace('\', '\\'))
    $plain = [regex]::Escape($executable)
    $kept = @($lines | Where-Object { $_ -notmatch "^\s*CODEX_CLI_PATH\s*=\s*['""]($escaped|$plain)['""]\s*$" })
    if ($kept.Count -ne $lines.Count) {
        Copy-Item -LiteralPath $config -Destination "$config.agent-bridge.bak" -Force
        [IO.File]::WriteAllLines($config, [string[]]$kept)
        Write-Output "Removed $($lines.Count - $kept.Count) launcher path(s) from $config (backup: $config.agent-bridge.bak)"
    }
}

if (Test-Path -LiteralPath $EnvFile) {
    $lines = @([IO.File]::ReadAllLines($EnvFile) | Where-Object { $_ -notmatch '^\s*CODEX_DESKTOP_SHARED\s*=' })
    [IO.File]::WriteAllLines($EnvFile, [string[]]$lines)
}

if ($RemoveFiles -and (Test-Path -LiteralPath $InstallDirectory)) {
    Remove-Item -LiteralPath $InstallDirectory -Recurse -Force
    Write-Output "Removed $InstallDirectory"
}
Write-Output 'Restart Codex Desktop and the Bridge.'
