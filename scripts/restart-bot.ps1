# Dừng MỌI bot đang chạy rồi mở lại ĐÚNG MỘT cửa sổ.
#
# Chạy hai bot cùng lúc là mỗi tin nhắn Zalo bị chuyển sang Telegram hai lần,
# nên bước dừng bên dưới cố tình quét sạch trước khi mở lại.
$ErrorActionPreference = 'SilentlyContinue'
$Goc = Split-Path -Parent $PSScriptRoot   # thư mục gốc của bot

function Get-BotProcesses {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $_.CommandLine -like '*dist\index.js*' -and $_.CommandLine -notlike '*desktop-commander*'
    }
}

Write-Output '=== Dung MOI bot dang chay ==='
$n = 0
foreach ($p in Get-BotProcesses) {
    Write-Output ("  dung PID {0}" -f $p.ProcessId)
    Stop-Process -Id $p.ProcessId -Force
    $n++
}
if ($n -eq 0) { Write-Output '  (khong co bot nao dang chay)' }

# Đóng luôn các cửa sổ run-bot.bat còn treo, nếu không vòng lặp trong đó sẽ
# tự mở lại bot và ta lại có hai cái.
Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" |
    Where-Object { $_.CommandLine -like '*run-bot.bat*' } |
    ForEach-Object { Write-Output ("  dong cua so run-bot.bat PID {0}" -f $_.ProcessId); Stop-Process -Id $_.ProcessId -Force }

Start-Sleep -Seconds 3
$left = @(Get-BotProcesses).Count
if ($left -gt 0) { Write-Output "  !! van con $left tien trinh, thu lai..."; Get-BotProcesses | Stop-Process -Force; Start-Sleep -Seconds 2 }

Write-Output ''
Write-Output '=== Mo lai DUNG MOT bot ==='
Start-Process -FilePath 'cmd.exe' `
              -ArgumentList '/k', "`"$Goc\run-bot.bat`"" `
              -WorkingDirectory $Goc
Write-Output '  da mo cua so "Zalo-TG Bridge"'

Start-Sleep -Seconds 25

Write-Output ''
Write-Output '=== Kiem tra lai ==='
$p = @(Get-BotProcesses)
if ($p.Count -eq 1) {
    Write-Output ("  OK - dung 1 bot dang chay, PID {0}" -f $p[0].ProcessId)
} elseif ($p.Count -eq 0) {
    Write-Output '  !! bot chua len - xem cua so vua mo de biet loi'
} else {
    Write-Output ("  !! CANH BAO: co {0} bot dang chay - tin nhan se bi nhan doi!" -f $p.Count)
    $p | ForEach-Object { Write-Output ("     PID {0}" -f $_.ProcessId) }
}
