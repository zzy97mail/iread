@echo off
setlocal
cd /d "%~dp0"
echo Open http://127.0.0.1:8787 in your browser after startup.
echo Keep this window open. Press Ctrl+C to stop.
"%~dp0iread-windows-amd64.exe" -addr 127.0.0.1:8787 -data "%~dp0data"
if errorlevel 1 pause
