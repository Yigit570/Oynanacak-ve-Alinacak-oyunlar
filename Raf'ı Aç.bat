@echo off
chcp 65001 >nul
title Raf
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js bulunamadi. https://nodejs.org adresinden kurup tekrar deneyin.
  pause
  exit /b
)
start "" /b cmd /c "timeout /t 1 /nobreak >nul & start "" http://localhost:4321"
node server.js
pause
