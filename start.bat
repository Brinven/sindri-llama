@echo off
title Sindri
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js was not found on PATH. Install Node 22 ^(https://nodejs.org^) and run this again.
  pause
  exit /b 1
)
if not exist node_modules (
  echo Installing dependencies...
  rem npm ci installs exactly what package-lock.json pins; npm install may not.
  call npm ci --no-audit --no-fund
  if errorlevel 1 (
    echo npm ci failed. See the messages above.
    pause
    exit /b 1
  )
)
echo Starting Sindri dev...
call npm run dev
pause
