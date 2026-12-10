@echo off
chcp 65001 >nul 2>&1
pushd "%~dp0"
echo Starting Pixiv debug collector...
echo Status page: http://127.0.0.1:8799/
echo Data folder: ..\debug\pixiv-live-like\collector
echo.
python pixiv_debug_server.py
popd
pause
