@echo off
title Gemini Web CLI
cd /d "%~dp0"
node src\cli.mjs %*
echo.
pause
