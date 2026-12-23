@echo off
REM ============================================================
REM  BAT TINH NANG GUI/NHAN FILE LON (toi 2 GB)
REM  Chi can bam dup file nay MOT LAN duy nhat.
REM
REM  Truoc khi chay, mo https://my.telegram.org de lay 2 ma:
REM    - App api_id
REM    - App api_hash
REM  (Xem huong dan day du: README.md, muc "File lon")
REM ============================================================

cd /d "%~dp0"
title Dang nhap Telegram - file lon

call npm run login-tg

echo.
echo ============================================================
echo  Neu thay dong "XONG" o tren thi da bat thanh cong.
echo  Buoc cuoi: khoi dong lai bot.
echo    - Dong cua so "Zalo-TG Bridge" (neu dang mo)
echo    - Bam dup run-bot.bat
echo ============================================================
echo.
pause
