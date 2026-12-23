@echo off
REM ============================================================
REM  KHOI DONG LAI BOT (ap ban moi nhat)
REM
REM  Chi lam dung 3 viec, KHONG gui gi vao nhom:
REM    1. Tat MOI bot dang chay (tranh chay 2 cai cung luc)
REM    2. Bien dich lai ma nguon
REM    3. Bat lai DUNG MOT bot
REM
REM  Ban moi da chan phat lai tin cu, nen khoi dong lai se KHONG
REM  loi tin nhan cu hang gio truoc ra nua.
REM ============================================================

cd /d "%~dp0"
title Khoi dong lai bot Zalo-TG
chcp 65001 >nul

echo.
echo  === Dang tat bot cu va bat lai bot moi ===
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\restart-bot.ps1"

echo.
echo ============================================================
echo  Doc dong "OK - dung 1 bot dang chay" o tren la thanh cong.
echo  Cua so "Zalo-TG Bridge" vua mo la bot dang chay.
echo  DONG cua so do = tat bot.
echo ============================================================
echo.
pause
