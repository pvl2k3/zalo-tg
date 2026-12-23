@echo off
REM ============================================================
REM  Zalo <-> Telegram Bridge - script chay chinh thuc
REM
REM  Khac voi "npm run dev" (che do lap trinh):
REM   - Chay ban da build san (nhanh hon, khong tu khoi dong lai khi sua file)
REM   - Bot chet vi bat cu ly do gi -> tu chay lai sau 10 giay
REM   - Toan bo log duoc bot ghi vao thu muc logs\ (giu 14 ngay)
REM
REM  Dong cua so nay = tat bot.
REM ============================================================

cd /d "%~dp0"
title Zalo-TG Bridge

echo.
echo  === Dang bien dich ma nguon (npm run build) ===
call npm run build
if errorlevel 1 (
    echo.
    echo  !! BIEN DICH THAT BAI - bot KHONG khoi dong.
    echo  !! Loi o tren, sua xong chay lai file nay.
    echo.
    pause
    exit /b 1
)

echo.
echo  === Khoi dong bot ===
echo  Log luu tai: %~dp0logs
echo.

:loop
node dist\index.js

REM Thoat ma 0 = nguoi dung chu dong tat (Ctrl+C) -> khong chay lai
if "%ERRORLEVEL%"=="0" (
    echo.
    echo  Bot da dung binh thuong. Thoat.
    goto :eof
)

echo.
echo  ############################################################
echo  #  Bot bi dung dot ngot (ma loi %ERRORLEVEL%)
echo  #  Tu dong chay lai sau 10 giay...  (Ctrl+C de dung han)
echo  ############################################################
echo.
timeout /t 10 /nobreak >nul
goto loop
