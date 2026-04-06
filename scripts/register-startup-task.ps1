$ErrorActionPreference = "Stop"

$scriptsDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$bridgeRoot = Split-Path -Parent $scriptsDir
$startScript = Join-Path $bridgeRoot "scripts\start-bot.cmd"
$taskName = "Codex Telegram Bridge"

if (-not (Test-Path -LiteralPath $startScript)) {
  throw "Missing start script: $startScript"
}

$trigger = New-ScheduledTaskTrigger -AtLogOn
$action = New-ScheduledTaskAction -Execute $startScript
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask `
  -TaskName $taskName `
  -Trigger $trigger `
  -Action $action `
  -Settings $settings `
  -Description "Run the Codex Telegram bridge at logon." `
  -Force | Out-Null

Write-Output "Registered scheduled task: $taskName"
