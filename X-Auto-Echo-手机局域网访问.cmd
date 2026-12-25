@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo [X-Auto-Echo] 正在以“电脑 + 手机局域网账号登录模式”启动随手记工作台...
echo 提示：手机连同一 Wi-Fi 后，直接打开下方地址，用你设置的账号密码登录一次即可 30 天免重登。
echo.
node src/studio.js --lan --open
pause
