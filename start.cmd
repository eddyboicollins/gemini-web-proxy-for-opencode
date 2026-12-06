@echo off
title Gemini Web Client
cd /d "%~dp0"
node src\server.mjs
echo.
echo Server stopped.
pause
