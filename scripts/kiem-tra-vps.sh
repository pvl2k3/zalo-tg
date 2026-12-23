#!/usr/bin/env bash
# Xem nhanh tinh trang bot tren VPS (chi doc).
cd "$(dirname "$(readlink -f "$0")")/.."
echo "gio VPS: $(date '+%H:%M:%S %d/%m') | dich vu: $(systemctl is-active zalo-tg) | so lan tu chay lai: $(systemctl show zalo-tg -p NRestarts --value)"
python3 - <<'PY'
import json, time, sqlite3, datetime
s = json.load(open('data/todo-backfill-state.json', encoding='utf-8'))
print('nhip tim: %.1f phut truoc' % ((time.time()*1000 - s['lastAliveTs'])/60000))
con = sqlite3.connect('file:data/messages.db?mode=ro', uri=True)
now = time.time()*1000
for label, mins in (('10 phut', 10), ('60 phut', 60)):
    n = con.execute('select count(*) from quote where created_at >= ?', (now - mins*60000,)).fetchone()[0]
    print('tin Zalo->Telegram trong %s gan day: %d' % (label, n))
m = con.execute('select max(created_at) from quote').fetchone()[0]
print('tin moi nhat vao kho luc:', datetime.datetime.fromtimestamp(m/1000).strftime('%H:%M:%S %d/%m'))
PY
f=$(ls logs/bot-*.log | tail -1)
echo "loi trong log hom nay: $(grep -c '\[ERROR\]' "$f" || true) | canh bao: $(grep -c '\[WARN\]' "$f" || true)"
