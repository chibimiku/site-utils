@echo off
chcp 65001 >nul 2>&1
pushd "%~dp0"
echo Starting Twitter collect server...
echo Address: http://127.0.0.1:8765
echo.
python twitter_data_server.py
popd
pause
