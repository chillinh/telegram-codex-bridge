@echo off
setlocal
cd /d "%~dp0"

set "PAIR_CODE=%~1"
if "%PAIR_CODE%"=="" (
  set /p PAIR_CODE=Enter pairing code: 
)

if "%PAIR_CODE%"=="" (
  echo Pairing code is required.
  exit /b 1
)

node .\src\index.js approve "%PAIR_CODE%"
if errorlevel 1 pause
