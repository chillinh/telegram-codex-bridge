@echo off
setlocal
for %%I in ("%~dp0..") do set "ROOT_DIR=%%~fI"
cd /d "%ROOT_DIR%"
title Codex Mirror Console
node .\src\console-client.js
