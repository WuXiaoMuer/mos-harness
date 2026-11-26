@echo off
title MOSS Chat
cd /d "%~dp0"

echo.
echo   ============================================
echo       MOSS Chat  -  Local AI Chat
echo   ============================================
echo.

REM locate node
set "NODE_BIN="
where node >nul 2>nul && set "NODE_BIN=node"
if not defined NODE_BIN if exist "D:\nodejs\node.exe" set "NODE_BIN=D:\nodejs\node.exe"
if not defined NODE_BIN if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"

if not defined NODE_BIN (
  echo   [ERROR] Node.js not found
  echo   Install from https://nodejs.org
  echo.
  pause
  exit /b 1
)

if not exist "server.js" (
  echo   [ERROR] server.js not found
  echo   Run this from the moss-chat folder
  echo.
  pause
  exit /b 1
)

for /f "tokens=*" %%v in ('"%NODE_BIN%" -v') do set NODE_VER=%%v
echo   Node.js : %NODE_VER%
echo   Folder  : %CD%
echo.

REM check port 8787
set PORT=8787
netstat -ano | findstr ":%PORT%" | findstr "LISTENING" >nul 2>nul
if not errorlevel 1 (
  echo   [!] Port %PORT% already in use
  echo.
  choice /c YN /m "    Kill it and continue"
  if errorlevel 2 (
    echo   Cancelled
    pause
    exit /b 0
  )
  for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":%PORT%" ^| findstr "LISTENING"') do (
    taskkill /F /PID %%p >nul 2>nul
  )
  timeout /t 2 /nobreak >nul
)

echo   Starting... browser opens automatically
echo   Close this window to stop
echo   --------------------------------------------
echo.

set RESTART=0
:RUN
"%NODE_BIN%" server.js --open
set CODE=%errorlevel%

if "%CODE%"=="0" (
  echo.
  echo   Server exited normally
  goto END
)

set /a RESTART+=1
echo.
echo   [!] Crashed with code %CODE% (attempt %RESTART%)
if %RESTART% GEQ 5 (
  echo   Giving up after 5 failures
  goto END
)
echo   Restarting in 3s...
timeout /t 3 /nobreak >nul
goto RUN

:END
echo.
pause
