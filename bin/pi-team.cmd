@echo off
call "%~dp0pi.cmd" --model openai-codex/gpt-6.2-sol --pi-team %*
exit /b %ERRORLEVEL%
