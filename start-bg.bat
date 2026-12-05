@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title MOS 魔思 · Harness - Background
cd /d "%~dp0"

set "NODE_BIN="
where node >nul 2>nul && set "NODE_BIN=node"
if not defined NODE_BIN if exist "D:\nodejs\node.exe" set "NODE_BIN=D:\nodejs\node.exe"
if not defined NODE_BIN if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"

if not defined NODE_BIN (
  echo Node.js not found. Install from https://nodejs.org
  timeout /t 5 /nobreak >nul
  exit /b 1
)

if not exist "server.js" (
  echo server.js not found. Run from mos-harness folder.
  timeout /t 5 /nobreak >nul
  exit /b 1
)

set PORT=8787
if exist ".env" (
  for /f "usebackq tokens=1,2 delims==" %%a in (".env") do (
    if /i "%%a"=="PORT" set PORT=%%b
  )
)

REM already running?
set RUNNING=0
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":!PORT! " ^| findstr "LISTENING"') do set RUNNING=1

if "!RUNNING!"=="1" (
  echo Already running on port !PORT!
  start "" "http://127.0.0.1:!PORT!"
  timeout /t 2 /nobreak >nul
  exit /b 0
)

echo Starting MOS 魔思...
start "mos-harness-server" /MIN "%NODE_BIN%" server.js

set /a WAIT=0
:WAITLOOP
timeout /t 1 /nobreak >nul
set /a WAIT+=1

set UP=0
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":!PORT! " ^| findstr "LISTENING"') do set UP=1

if "!UP!"=="1" goto READY
if !WAIT! LSS 25 goto WAITLOOP

echo [WARN] Port not detected after 25s. Opening browser anyway.
start "" "http://127.0.0.1:!PORT!"
timeout /t 3 /nobreak >nul
exit /b 1

:READY
echo Ready: http://127.0.0.1:!PORT!
start "" "http://127.0.0.1:!PORT!"
timeout /t 2 /nobreak >nul
exit /b 0
