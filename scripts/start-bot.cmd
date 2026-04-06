@echo off
setlocal

for %%I in ("%~dp0..") do set "ROOT_DIR=%%~fI"
cd /d "%ROOT_DIR%"

if not exist ".run" mkdir ".run"

if "%TELEGRAM_BOT_TOKEN%"=="" (
  echo [%date% %time%] Missing TELEGRAM_BOT_TOKEN>>".run\bot.err.log"
  exit /b 1
)

powershell -NoProfile -Command "$console = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'src[\\/]+console-client\\.js' }; if ($console) { exit 0 } else { exit 1 }"
if not "%ERRORLEVEL%"=="0" start "Codex Mirror" cmd /k ""%ROOT_DIR%\scripts\launch-console.cmd""

powershell -NoProfile -Command "$running = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'src[\\/]+index\\.js\"?\\s+run\\b' }; if ($running) { exit 0 } else { exit 1 }"
if "%ERRORLEVEL%"=="0" exit /b 0

:loop
node .\src\index.js run 1>>".run\bot.out.log" 2>>".run\bot.err.log"
echo [%date% %time%] Bot process exited with code %ERRORLEVEL%. Restarting in 5 seconds.>>".run\bot.err.log"
timeout /t 5 /nobreak >nul
goto loop
