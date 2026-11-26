@echo off
title MOSS Chat - Background
cd /d "%~dp0"

REM ---- locate node ----
set "NODE_BIN="
where node >nul 2>nul && set "NODE_BIN=node"
if not defined NODE_BIN if exist "D:\nodejs\node.exe" set "NODE_BIN=D:\nodejs\node.exe"
if not defined NODE_BIN if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"

if not defined NODE_BIN (
  echo [ERROR] Node.js not found. Install from https://nodejs.org
  timeout /t 5 /nobreak >nul
  exit /b 1
)

if not exist "server.js" (
  echo [ERROR] server.js not found. Run from moss-chat folder.
  timeout /t 5 /nobreak >nul
  exit /b 1
)

REM ---- check if already listening on 8787 (exact port match) ----
set RUNNING=0
for /f "tokens=2" %%a in ('netstat -ano ^| findstr "LISTENING" ^| findstr ":8787 "') do set RUNNING=1

if "%RUNNING%"=="1" (
  echo Server already running on port 8787
  start "" "http://127.0.0.1:8787"
  timeout /t 2 /nobreak >nul
  exit /b 0
)

echo Starting MOSS Chat...
start "moss-chat-server" /MIN "%NODE_BIN%" server.js

REM ---- wait for port to come up ----
set /a WAIT=0
:WAITLOOP
timeout /t 1 /nobreak >nul
set /a WAIT+=1

set UP=0
for /f "tokens=2" %%a in ('netstat -ano ^| findstr "LISTENING" ^| findstr ":8787 "') do set UP=1

if "%UP%"=="1" goto READY
if %WAIT% LSS 25 goto WAITLOOP

echo [WARN] Port not detected after 25s. Opening browser anyway.
start "" "http://127.0.0.1:8787"
timeout /t 3 /nobreak >nul
exit /b 1

:READY
echo Server ready on http://127.0.0.1:8787
start "" "http://127.0.0.1:8787"
timeout /t 2 /nobreak >nul
exit /b 0
