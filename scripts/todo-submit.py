#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
NỘP KẾT QUẢ NHẮC VIỆC — bước 2, chạy SAU todo-export.py.

Claude đưa JSON vào stdin:
  python3 scripts/todo-submit.py <<'JSON'
  {
    "add":    [{"title": "...", "due": "2026-10-02" | null, "dueNote": "trước 10h",
                "from": "Anh Bình", "conv": "Nhóm dự án A", "quote": "câu gốc"}],
    "update": [{"id": 12, "due": "2026-10-05", "dueNote": "...", "title": "..."}],
    "close":  [{"id": 7, "note": "TAO nhắn 'đã gửi' lúc 09:12 trong nhóm X"}],
    "merge":  [{"id": 9, "into": 4, "note": "cùng một đơn hàng"}],
    "note":   "ghi chú ngắn cho chủ (tuỳ chọn)"
  }
  JSON

Script tự lấy mốc quét từ data/todo-scan-pending.json (do todo-export.py ghi),
kiểm tra kỹ rồi thả file vào data/todo-inbox/. Bot nhặt trong ≤30 giây và gửi
bảng nhắc lên Telegram.

Có lỗi → in lỗi, KHÔNG ghi gì, thoát mã 1. Sửa JSON rồi chạy lại.
  --dry-run   chỉ kiểm tra, không ghi
"""
import json
import os
import re
import sys
from datetime import date, datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
VN = timezone(timedelta(hours=7))


def iso_ok(s):
    if not isinstance(s, str) or not re.match(r"^\d{4}-\d{2}-\d{2}$", s):
        return False
    try:
        date.fromisoformat(s)
        return True
    except ValueError:
        return False


def main():
    dry = "--dry-run" in sys.argv
    raw = sys.stdin.read().strip()
    try:
        payload = json.loads(raw)
    except ValueError as e:
        print("LỖI: không đọc được JSON: %s" % e)
        sys.exit(1)
    if not isinstance(payload, dict):
        print("LỖI: JSON phải là object {...}")
        sys.exit(1)

    pend_path = os.path.join(DATA, "todo-scan-pending.json")
    if not os.path.exists(pend_path):
        print("LỖI: chưa chạy scripts/todo-export.py (không thấy data/todo-scan-pending.json).")
        sys.exit(1)
    with open(pend_path, "r", encoding="utf-8") as f:
        pend = json.load(f)

    todos_path = os.path.join(DATA, "todos.json")
    open_ids = set()
    if os.path.exists(todos_path):
        with open(todos_path, "r", encoding="utf-8-sig") as f:
            open_ids = {it["id"] for it in json.load(f).get("items", []) if it.get("status") == "open"}

    today = datetime.now(VN).date()
    errors = []
    for k in payload:
        if k not in ("add", "update", "close", "merge", "note"):
            errors.append("khoá lạ '%s' (chỉ nhận add/update/close/merge/note)" % k)

    def check_due(where, due):
        if due is None:
            return
        if not iso_ok(due):
            errors.append("%s: due '%s' phải là YYYY-MM-DD hoặc null" % (where, due))
            return
        d = date.fromisoformat(due)
        if d < today - timedelta(days=60) or d > today + timedelta(days=400):
            errors.append("%s: due %s quá xa hôm nay (%s) — kiểm tra lại năm/tháng" % (where, due, today))

    for i, a in enumerate(payload.get("add", []) or []):
        w = "add[%d]" % i
        if not isinstance(a, dict):
            errors.append(w + ": phải là object")
            continue
        if not isinstance(a.get("title"), str) or not a["title"].strip():
            errors.append(w + ": thiếu title")
        elif len(a["title"]) > 300:
            errors.append(w + ": title dài quá 300 ký tự")
        if "due" not in a:
            errors.append(w + ": thiếu 'due' (ghi null nếu không rõ hạn)")
        else:
            check_due(w, a["due"])
        for k in a:
            if k not in ("title", "due", "dueNote", "from", "conv", "quote"):
                errors.append("%s: khoá lạ '%s'" % (w, k))

    for i, u in enumerate(payload.get("update", []) or []):
        w = "update[%d]" % i
        if not isinstance(u, dict) or not isinstance(u.get("id"), int):
            errors.append(w + ": cần id số nguyên")
            continue
        if u["id"] not in open_ids:
            errors.append("%s: #%d không phải việc đang mở" % (w, u["id"]))
        if "due" in u:
            check_due(w, u["due"])

    for i, c in enumerate(payload.get("close", []) or []):
        w = "close[%d]" % i
        if not isinstance(c, dict) or not isinstance(c.get("id"), int):
            errors.append(w + ": cần id số nguyên")
            continue
        if c["id"] not in open_ids:
            errors.append("%s: #%d không phải việc đang mở" % (w, c["id"]))
        if not isinstance(c.get("note"), str) or not c["note"].strip():
            errors.append("%s: cần 'note' nêu bằng chứng đã xong (ai nói gì, lúc nào)" % w)

    # "merge": việc #id TRÙNG bản chất với việc #into → đóng #id với ghi chú "GỘP vào #into",
    # giữ #into (thông tin của #id phải được đưa vào #into bằng "update" trong cùng lần nộp).
    merge_close = []
    close_ids = {c.get("id") for c in (payload.get("close") or []) if isinstance(c, dict)}
    merged = set()
    for i, m in enumerate(payload.get("merge", []) or []):
        w = "merge[%d]" % i
        if not isinstance(m, dict) or not isinstance(m.get("id"), int) or not isinstance(m.get("into"), int):
            errors.append(w + ": cần 'id' (việc bỏ) và 'into' (việc giữ), đều là số nguyên")
            continue
        a, b = m["id"], m["into"]
        if a == b:
            errors.append("%s: id và into trùng nhau (#%d)" % (w, a))
        if a not in open_ids:
            errors.append("%s: #%d không phải việc đang mở" % (w, a))
        if b not in open_ids:
            errors.append("%s: #%d (into) không phải việc đang mở" % (w, b))
        if b in merged or b in close_ids:
            errors.append("%s: #%d (into) đang bị gộp/đóng trong cùng lần nộp — phải giữ lại" % (w, b))
        if a in merged or a in close_ids:
            errors.append("%s: #%d bị gộp/đóng 2 lần" % (w, a))
        if not isinstance(m.get("note"), str) or not m["note"].strip():
            errors.append("%s: cần 'note' nêu vì sao 2 việc là MỘT (cùng hàng/mã đơn/người nhận…)" % w)
        merged.add(a)
        merge_close.append({"id": a, "note": ("GỘP vào #%d (trùng) — %s" % (b, str(m.get("note") or "").strip()))[:300]})
    for a in merged:
        if any(m.get("into") == a for m in (payload.get("merge") or []) if isinstance(m, dict)):
            errors.append("merge: #%d vừa bị gộp vừa làm việc giữ — gộp thẳng vào việc cuối cùng" % a)

    if errors:
        print("CÓ LỖI — CHƯA GHI GÌ:")
        for e in errors:
            print("  - " + e)
        sys.exit(1)

    out = {
        "version": 1,
        "scannedFrom": pend.get("scannedFrom"),
        "scannedUntil": pend.get("scannedUntil"),
        "messageCount": pend.get("messageCount", 0),
        "add": payload.get("add", []) or [],
        "update": payload.get("update", []) or [],
        "close": (payload.get("close", []) or []) + merge_close,
    }
    if isinstance(payload.get("note"), str) and payload["note"].strip():
        out["note"] = payload["note"].strip()

    print("OK: +%d việc mới, sửa %d, đóng %d (trong đó gộp %d), quét %s tin." % (
        len(out["add"]), len(out["update"]), len(out["close"]), len(merge_close), out["messageCount"]))
    if dry:
        print("(--dry-run: chưa ghi)")
        return

    inbox = os.path.join(DATA, "todo-inbox")
    os.makedirs(inbox, exist_ok=True)
    name = datetime.now(VN).strftime("%Y%m%d-%H%M%S") + ".json"
    final = os.path.join(inbox, name)
    tmp = final + ".tmp"            # đuôi .json.tmp → bot không nhặt file đang ghi dở
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    os.replace(tmp, final)
    os.remove(pend_path)            # mốc quét đã dùng — chạy submit lần 2 sẽ báo lỗi, tránh nộp trùng
    print("Đã ghi %s — bot sẽ gửi bảng nhắc lên Telegram trong ≤30 giây (nếu bot đang chạy)." % os.path.relpath(final, ROOT))


if __name__ == "__main__":
    main()
