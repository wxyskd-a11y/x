@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo [X-Auto-Echo] 正在启动手机外网安全访问（Cloudflare Tunnel / Tailscale）...
echo.
node src/remote.js start
pause
