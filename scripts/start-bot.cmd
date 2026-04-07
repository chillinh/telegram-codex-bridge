@echo off
setlocal

for %%I in ("%~dp0..") do set "ROOT_DIR=%%~fI"
cd /d "%ROOT_DIR%"

if not exist ".run" mkdir ".run"
if "%CODEX_TELEGRAM_BRIDGE_STATE_DIR%"=="" set "CODEX_TELEGRAM_BRIDGE_STATE_DIR=%ROOT_DIR%\.state"
if "%ENABLE_LOCAL_MIRROR%"=="" set "ENABLE_LOCAL_MIRROR=0"
set "MAX_LOG_BYTES=1048576"
set "RESTART_DELAY=5"
set "RESTART_COUNT=0"

if "%TELEGRAM_BOT_TOKEN%"=="" (
  echo [%date% %time%] Missing TELEGRAM_BOT_TOKEN>>".run\bot.err.log"
  exit /b 1
)

call :rotate_log ".run\bot.out.log" ".run\bot.out.log.1"
call :rotate_log ".run\bot.err.log" ".run\bot.err.log.1"

if /I "%ENABLE_LOCAL_MIRROR%"=="1" (
  powershell -NoProfile -Command "$console = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'src[\\/]+console-client\\.js' }; if ($console) { exit 0 } else { exit 1 }"
  if errorlevel 1 start "Codex Mirror" cmd /c ""%ROOT_DIR%\scripts\launch-console.cmd""
)

powershell -NoProfile -Command "$running = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'src[\\/]+index\\.js\"?\\s+run\\b' }; if ($running) { exit 0 } else { exit 1 }"
if "%ERRORLEVEL%"=="0" exit /b 0

:loop
call :rotate_log ".run\bot.out.log" ".run\bot.out.log.1"
call :rotate_log ".run\bot.err.log" ".run\bot.err.log.1"
node .\src\index.js run 1>>".run\bot.out.log" 2>>".run\bot.err.log"
set "EXITCODE=%ERRORLEVEL%"

if exist ".run\paused.flag" exit /b 0
if exist ".run\shutdown.flag" exit /b 0
if "%EXITCODE%"=="0" exit /b 0

set /a RESTART_COUNT+=1
set "RESTART_DELAY=5"
if %RESTART_COUNT% GEQ 3 set "RESTART_DELAY=15"
if %RESTART_COUNT% GEQ 5 set "RESTART_DELAY=30"

echo [%date% %time%] Bot process exited with code %EXITCODE%. Restarting in %RESTART_DELAY% seconds.>>".run\bot.err.log"
timeout /t %RESTART_DELAY% /nobreak >nul
goto loop

:rotate_log
set "LOG_FILE=%~1"
set "LOG_BACKUP=%~2"
if not exist "%LOG_FILE%" exit /b 0
for %%F in ("%LOG_FILE%") do (
  if %%~zF GEQ %MAX_LOG_BYTES% (
    if exist "%LOG_BACKUP%" del /f /q "%LOG_BACKUP%" >nul 2>nul
    move /y "%LOG_FILE%" "%LOG_BACKUP%" >nul
  )
)
exit /b 0
