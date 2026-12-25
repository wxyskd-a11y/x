@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ===================================================
echo   X-Auto-Echo 快速记一条素材（直接回车退出）
echo ===================================================
set /p IDEA=输入大白话想法：
if "%IDEA%"=="" exit /b 0
echo.
echo 可选分类：1=踩坑避雷(默认)  2=开发实录  3=AI 工作流  4=日常吐槽  5=个人观点
set /p CATNUM=选分类编号（回车默认1）：
set CAT=踩坑避雷
if "%CATNUM%"=="2" set CAT=开发实录
if "%CATNUM%"=="3" set CAT=AI 工作流
if "%CATNUM%"=="4" set CAT=日常吐槽
if "%CATNUM%"=="5" set CAT=个人观点
echo.
node src/run.js --add "%IDEA%" --category "%CAT%"
echo.
pause
