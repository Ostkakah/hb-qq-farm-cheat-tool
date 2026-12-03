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
echo [3/3] Pushing to GitHub...
echo      If GitHub asks for a password, paste a Personal Access Token
echo      (NOT your account password). Create one at:
echo      https://github.com/settings/tokens
echo      Fine-grained token, select this repo, permission: Contents = Read and write
echo.
git push mine main

if errorlevel 1 (
    echo.
    echo [ERROR] Push failed. Common causes:
    echo        - "Password authentication is not supported": you typed your account
    echo          password. Paste a Personal Access Token at the Password prompt instead.
    echo        - No token yet: create one at https://github.com/settings/tokens
    echo        - Wrong remote URL: run "git remote set-url mine https://github.com/Ostkakah/hb-qq-farm-cheat-tool.git"
    echo        - No network: make sure Clash is running and a working node is selected
    echo.
) else (
    echo.
    echo [OK] Push completed.
)
echo.
pause
