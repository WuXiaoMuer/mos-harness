@echo off
chcp 65001 >nul
title MOS 魔思 · Harness - Stop
cd /d "%~dp0"

set FOUND=0
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8787" ^| findstr "LISTENING"') do (
  echo Killing PID %%p
  taskkill /F /PID %%p >nul 2>nul
  set FOUND=1
)

if %FOUND%==0 (
  echo No server running
) else (
  echo Stopped
)

timeout /t 2 /nobreak >nul
exit /b 0
