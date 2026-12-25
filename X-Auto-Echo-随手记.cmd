@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo [X-Auto-Echo] 正在打开本地随手记与选稿工作台 (http://127.0.0.1:3847)...
node src/studio.js --open
pause
