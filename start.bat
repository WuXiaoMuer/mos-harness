@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title MOS 魔思 · Harness
cd /d "%~dp0"

echo.
echo   ============================================
echo       MOS 魔思  -  Strongest Harness
echo   ============================================
echo.

REM ---- locate node ----
set "NODE_BIN="
where node >nul 2>nul && set "NODE_BIN=node"
if not defined NODE_BIN if exist "D:\nodejs\node.exe" set "NODE_BIN=D:\nodejs\node.exe"
if not defined NODE_BIN if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_BIN if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_BIN=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE_BIN (
  echo   [ERROR] Node.js not found
  echo   Install from https://nodejs.org
  echo.
  pause
  exit /b 1
)

if not exist "server.js" (
  echo   [ERROR] server.js not found
  echo   Run this from the mos-harness folder
  echo.
  pause
  exit /b 1
)

for /f "tokens=*" %%v in ('"%NODE_BIN%" -v') do set NODE_VER=%%v
echo   Node.js : !NODE_VER!
echo   Folder  : %CD%
echo.

REM ---- port ----
set PORT=8787
if exist ".env" (
  for /f "usebackq tokens=1,2 delims==" %%a in (".env") do (
    if /i "%%a"=="PORT" set PORT=%%b
  )
)

REM ---- check port ----
call :CHECK_PORT
if "!BUSY!"=="0" goto PORT_FREE

echo   [!] Port !PORT! already in use
echo.
choice /c YN /m "    Kill it and continue"
if errorlevel 2 goto CANCELLED

echo   Killing process...
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":!PORT! " ^| findstr "LISTENING"') do (
  taskkill /F /PID %%p >nul 2>nul
)

REM wait up to 10s for release
set /a WAIT=0
:WAIT_LOOP
call :SLEEP1
call :CHECK_PORT
if "!BUSY!"=="0" goto PORT_RELEASED
set /a WAIT+=1
if !WAIT! LSS 10 goto WAIT_LOOP

echo   [!] Port still in use after 10s
echo   Close the other program and retry
pause
exit /b 1

:PORT_RELEASED
echo   Port released

:PORT_FREE
echo   Starting... browser opens automatically
echo   Close this window to stop
echo   --------------------------------------------
echo.

set RESTART=0
:RUN
"%NODE_BIN%" server.js --open
set CODE=!errorlevel!

if "!CODE!"=="0" (
  echo.
  echo   Server exited normally
  goto END
)

if "!CODE!"=="2" (
  echo.
  echo   Port conflict - not restarting
  goto END
)

set /a RESTART+=1
echo.
echo   [!] Crashed with code !CODE! attempt !RESTART!
if !RESTART! GEQ 5 (
  echo   Giving up after 5 failures
  goto END
)
echo   Restarting in 3s...
call :SLEEP3
goto RUN

:CANCELLED
echo   Cancelled
pause
exit /b 0

:END
echo.
pause
exit /b 0

REM ---- helpers ----
:CHECK_PORT
set BUSY=0
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":!PORT! " ^| findstr "LISTENING"') do set BUSY=1
exit /b 0

:SLEEP1
ping -n 2 127.0.0.1 >nul 2>nul
exit /b 0

:SLEEP3
ping -n 4 127.0.0.1 >nul 2>nul
exit /b 0
