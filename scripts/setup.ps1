$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot

function Require-Command([string]$name) {
  if (-not (Get-Command $name -ErrorAction SilentlyContinue)) {
    throw "Missing required command: $name"
  }
}

function Confirm-Yes([string]$prompt, [bool]$defaultYes = $false) {
  $suffix = if ($defaultYes) { "[Y/n]" } else { "[y/N]" }
  $answer = Read-Host "$prompt $suffix"
  if ([string]::IsNullOrWhiteSpace($answer)) {
    return $defaultYes
  }

  return $answer.Trim().ToLowerInvariant() -in @("y", "yes")
}

Require-Command "node"
Require-Command "npm"
Require-Command "codex"

$nodeVersionText = (& node -v).Trim()
$nodeVersion = [version]($nodeVersionText.TrimStart("v"))
if ($nodeVersion.Major -lt 22) {
  throw "Node.js 22+ is required. Current version: $nodeVersionText"
}

Push-Location $repoRoot
try {
  Write-Host "Installing npm dependencies..."
  npm install
  if ($LASTEXITCODE -ne 0) {
    throw "npm install failed."
  }
} finally {
  Pop-Location
}

$existingToken = [Environment]::GetEnvironmentVariable("TELEGRAM_BOT_TOKEN", "User")
$shouldUpdateToken = $true

if (-not [string]::IsNullOrWhiteSpace($existingToken)) {
  $shouldUpdateToken = Confirm-Yes "A user-level TELEGRAM_BOT_TOKEN already exists. Replace it?"
}

if ($shouldUpdateToken) {
  do {
    $token = Read-Host "Enter your Telegram bot token"
  } while ([string]::IsNullOrWhiteSpace($token))

  $token = $token.Trim()
  [Environment]::SetEnvironmentVariable("TELEGRAM_BOT_TOKEN", $token, "User")
  $env:TELEGRAM_BOT_TOKEN = $token
  Write-Host "Saved TELEGRAM_BOT_TOKEN to the current user environment."
} else {
  $env:TELEGRAM_BOT_TOKEN = $existingToken
  Write-Host "Keeping the existing TELEGRAM_BOT_TOKEN."
}

$defaultStateDir = Join-Path $repoRoot ".state"
if ([string]::IsNullOrWhiteSpace($env:CODEX_TELEGRAM_BRIDGE_STATE_DIR)) {
  $env:CODEX_TELEGRAM_BRIDGE_STATE_DIR = $defaultStateDir
}

if ([string]::IsNullOrWhiteSpace($env:ENABLE_LOCAL_MIRROR)) {
  $env:ENABLE_LOCAL_MIRROR = "0"
}

if (Confirm-Yes "Start the Telegram bridge now?" $true) {
  Start-Process -FilePath (Join-Path $repoRoot "start.cmd") -WorkingDirectory $repoRoot | Out-Null
  Write-Host "Started the bridge in a new console window."
}

Write-Host ""
Write-Host "Next steps:"
Write-Host "1. Open your bot in Telegram and send /pair"
Write-Host "2. Run approve-pair.cmd and paste the pairing code"
Write-Host "3. Send /menu in Telegram and start chatting"
Write-Host ""
Write-Host "Optional:"
Write-Host "- Default local state folder: $defaultStateDir"
Write-Host "- Mirror console auto-open is disabled by default (ENABLE_LOCAL_MIRROR=0)"
Write-Host "- Set CODEX_MIRROR_PORT if you run multiple bridge bots on one machine"
Write-Host "- Run .\\scripts\\register-startup-task.ps1 to auto-start at Windows logon"
