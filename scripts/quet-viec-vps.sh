#!/usr/bin/env bash
# Quét việc Zalo + trả lời /hoi bằng Claude Code, chạy trên máy đang chạy bot. Lời dặn: data/todo-prompt.md nếu có,
# không thì scripts/todo-prompt.md. Muốn sửa thì chép sang data/ rồi sửa bản đó, để git pull không đụng.
# Đặt lịch (crontab -e), mỗi giờ từ 07:50 tới 18:50, khớp src/hoi/lich.ts:
#   50 7-18 * * * /đường/dẫn/zalo-tg/scripts/quet-viec-vps.sh
# Cần Claude Code đã đăng nhập bằng tài khoản CỦA BẠN. Mỗi lượt quét tính vào hạn mức tài khoản đó.
set -uo pipefail
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
export TZ=Asia/Ho_Chi_Minh
cd "$(dirname "$(readlink -f "$0")")/.."
mkdir -p logs/quet tmp/claude
# Mỗi lúc chỉ 1 lượt quét
exec 9> tmp/quet-viec.lock
flock -n 9 || { echo "$(date '+%F %T') lượt trước chưa xong — bỏ qua" >> logs/quet/bo-qua.log; exit 0; }
find tmp/claude -type f -delete 2>/dev/null
log="logs/quet/quet-$(date +%Y%m%d-%H%M).log"
# Đặt QUET_MODEL để chọn mô hình khác mặc định của Claude Code
MODEL=(); [ -n "${QUET_MODEL:-}" ] && MODEL=(--model "$QUET_MODEL")

# Mã đăng nhập Claude dài hạn (tạo bằng: claude setup-token), nếu có đặt ở ~/.config/zalo-tg/claude-token (chmod 600)
if [ -r "$HOME/.config/zalo-tg/claude-token" ]; then
  CLAUDE_CODE_OAUTH_TOKEN="$(tr -d '\r\n ' < "$HOME/.config/zalo-tg/claude-token")"; export CLAUDE_CODE_OAUTH_TOKEN
fi

# LƯỢT KHÔNG CÓ GÌ MỚI THÌ KHÔNG GỌI CLAUDE (đỡ tốn hạn mức gói): không có câu /hoi chờ, xuất ra 0 tin,
# không có ảnh cần xem, không có cảnh báo ⚠ → tự nộp kết quả rỗng để bot ghi nhận mốc quét rồi thôi.
hoi=$(python3 scripts/hoi-tra-loi.py list 2>/dev/null | sed -n 's/^Số câu hỏi đang chờ: //p' | sed -n 1p)
python3 scripts/todo-export.py > /dev/null 2>&1; erc=$?
f=data/todo-export-latest.txt
if [ $erc -eq 0 ] && [ -f "$f" ] && [ "${hoi:-x}" = "0" ] && grep -q '^Số tin: 0 ' "$f" && ! grep -q '^⚠\|=== ẢNH CẦN XEM' "$f"; then
  { echo "Không có tin mới, không có câu /hoi → KHÔNG gọi Claude. $(sed -n 3p "$f")"
    echo '{"add": []}' | python3 scripts/todo-submit.py
    echo "--- kết thúc $(date '+%F %T') mã=0 (không gọi Claude)"; } > "$log" 2>&1
  find logs/quet -type f -name 'quet-*.log' -mtime +14 -delete 2>/dev/null
  exit 0
fi
# Có việc cho Claude: đánh dấu là đã xuất rồi, để `scripts/cc export` dùng lại bản này thay vì xuất lần hai
[ $erc -eq 0 ] && touch tmp/claude/.da-export

# Quyền của Claude: chỉ chạy scripts/cc, chỉ đọc data/ và tmp/claude, chỉ ghi vào tmp/claude (thay @GOC@ bằng thư mục thật)
sed "s#@GOC@#$PWD#g" scripts/quet-settings.json > tmp/quet-settings.json

loi_dan=scripts/todo-prompt.md; [ -s data/todo-prompt.md ] && loi_dan=data/todo-prompt.md

timeout 45m claude -p "$(cat "$loi_dan")" "${MODEL[@]}" \
  --tools "Bash,Read,Write" \
  --settings tmp/quet-settings.json \
  --safe-mode --strict-mcp-config \
  --permission-mode dontAsk \
  --output-format text < /dev/null > "$log" 2>&1
rc=$?
echo "--- kết thúc $(date '+%F %T') mã=$rc" >> "$log"
if [ $rc -ne 0 ]; then
  printf 'Lượt quét %s KHÔNG chạy được (mã %s). 3 dòng cuối log: %s' "$(date '+%H:%M %d/%m')" "$rc" "$(tail -4 "$log" | head -3 | tr '\n' ' ')" | python3 scripts/bao-chu.py >> "$log" 2>&1
fi
find logs/quet -type f -name 'quet-*.log' -mtime +14 -delete 2>/dev/null
exit 0
