@echo off
chcp 65001 >nul

echo 正在启动 Edge（已禁用后台标签页节流）...
echo 请在此窗口打开 x.com 进行采集，不要最小化此窗口。
echo.

start msedge --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --new-window https://x.com/

echo 已启动。
pause
