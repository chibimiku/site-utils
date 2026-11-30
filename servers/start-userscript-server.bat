@echo off
chcp 65001 >nul 2>&1
pushd "%~dp0"
echo Starting userscript server...
echo Address: http://127.0.0.1:8766
echo Install: http://127.0.0.1:8766/goofish-bought-collector.user.js
echo.
python userscript_server.py
popd
pause
