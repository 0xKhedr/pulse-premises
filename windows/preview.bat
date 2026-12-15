@echo off
cd /d "%~dp0..\web"
call npm.cmd run preview -- %*
