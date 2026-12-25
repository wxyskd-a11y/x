@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo [X-Auto-Echo] 正在以“电脑 + 手机局域网安全模式”启动随手记工作台...
echo 提示：手机连同一 Wi-Fi 后，打开下方带 token 的局域网地址即可访问，也可添加到主屏幕。
echo.
node src/studio.js --lan --open
pause
