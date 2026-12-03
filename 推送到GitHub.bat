@echo off
title PUSH_TO_GITHUB
cd /d "%~dp0"

echo.
echo [1/3] Pending changes:
git status --short
echo.
echo [2/3] Target remote:
git remote -v | findstr "mine"
echo.
echo [3/3] Pushing to GitHub - a browser window will open for authorization...
echo.
git push mine main

if errorlevel 1 (
    echo.
    echo [ERROR] Push failed. Common causes:
    echo        - Not authorized: run "git credential-manager github login" then retry
    echo        - Wrong remote URL: run "git remote set-url mine https://github.com/Ostkakah/hb-qq-farm-cheat-tool.git"
    echo        - No network: make sure Clash is running and a working node is selected
    echo.
) else (
    echo.
    echo [OK] Push completed.
)
echo.
pause
