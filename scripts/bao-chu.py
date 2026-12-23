#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Báo cho CHỦ qua chat riêng chủ ↔ bot trên Telegram.
Đọc nội dung từ stdin. Gọi thẳng Bot API nên vẫn báo được kể cả khi tiến trình bot đang tắt.
Chỉ gửi tới ownerChatId trong data/todos.json — không gửi cho ai khác, không gửi vào nhóm.
"""
import json
import os
import sys
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def env(key):
    with open(os.path.join(ROOT, ".env"), "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line.startswith(key + "="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    return ""


def main():
    text = sys.stdin.buffer.read().decode("utf-8", "ignore").strip()
    if not text:
        print("LỖI: nội dung rỗng")
        sys.exit(1)
    text = "🔔 Quét việc: " + text[:900]
    token = env("TG_TOKEN")
    with open(os.path.join(ROOT, "data", "todos.json"), "r", encoding="utf-8") as fh:
        owner = json.load(fh).get("ownerChatId")
    if not token or not owner:
        print("LỖI: thiếu TG_TOKEN hoặc ownerChatId")
        sys.exit(1)
    data = urllib.parse.urlencode({"chat_id": owner, "text": text}).encode()
    try:
        with urllib.request.urlopen("https://api.telegram.org/bot%s/sendMessage" % token, data=data, timeout=20) as r:
            ok = json.load(r).get("ok")
    except Exception as e:  # không in URL (có token)
        print("LỖI: không gửi được (%s)" % type(e).__name__)
        sys.exit(1)
    print("OK: đã báo cho chủ." if ok else "LỖI: Telegram từ chối")


if __name__ == "__main__":
    main()
