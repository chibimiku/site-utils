@echo off
chcp 65001 >nul 2>&1
pushd "%~dp0"
echo Re-linking userscripts into DSH web dist (port 3080)...
powershell -NoProfile -ExecutionPolicy Bypass -File "link-userscripts-to-dsh.ps1"
popd
pause
