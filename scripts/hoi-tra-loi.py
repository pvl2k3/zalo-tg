#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
HÀNG CHỜ CÂU HỎI /hoi (chế độ miễn phí) — cho lượt quét mỗi giờ bằng Claude Code dùng.

  python3 scripts/hoi-tra-loi.py list           # in các câu hỏi đang chờ (kèm lịch sử nếu là câu hỏi tiếp)
  python3 scripts/hoi-tra-loi.py tra <id> <<'TXT'
  nội dung câu trả lời (chữ thường, không markdown)
  TXT

"tra" ghi data/hoi-tra-loi/<id>.json → bot gửi lên Telegram trong ≤10 giây, reply đúng tin hỏi;
câu hỏi chuyển sang data/hoi-hang-doi/da-tra/.
"""
import json
import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
Q = os.path.join(ROOT, "data", "hoi-hang-doi")
A = os.path.join(ROOT, "data", "hoi-tra-loi")
F = os.path.join(ROOT, "data", "hoi-file")


def office_txt(path, ext):
    """xlsx/docx → file .txt cạnh file gốc (Read đọc PDF/ảnh được, còn xlsx/docx thì không). Trả tên file .txt hoặc None."""
    out = path + ".txt"
    if os.path.exists(out):
        return out
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location("todo_export", os.path.join(ROOT, "scripts", "todo-export.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        txt = mod.office_text(path, ext, limit=60000)
    except Exception:
        txt = None
    if not txt:
        return None
    with open(out, "w", encoding="utf-8") as fh:
        fh.write(txt)
    return out


def print_files(it):
    for f in it.get("files") or []:
        size = f.get("size")
        sz = (" · %.1f MB" % (size / 1048576.0)) if size else ""
        if f.get("error") or not f.get("file"):
            print("FILE ĐÍNH KÈM: %s%s — KHÔNG có trên máy (%s). Nói rõ với chủ là chưa đọc được file này." % (f.get("name"), sz, f.get("error") or "không rõ lý do"))
            continue
        rel = "data/hoi-file/" + f["file"]
        full = os.path.join(F, f["file"])
        if not os.path.exists(full):
            print("FILE ĐÍNH KÈM: %s%s — file đã bị xoá khỏi máy (%s)." % (f.get("name"), sz, rel))
            continue
        ext = f["file"].rsplit(".", 1)[-1].lower() if "." in f["file"] else ""
        if ext in ("xlsx", "xlsm", "docx"):
            t = office_txt(full, "docx" if ext == "docx" else "xlsx")
            how = ("đọc bản chữ: data/hoi-file/" + os.path.basename(t)) if t else "KHÔNG trích được chữ — nói rõ với chủ"
            print("FILE ĐÍNH KÈM: %s%s → %s (file gốc %s)" % (f.get("name"), sz, how, rel))
        else:
            print("FILE ĐÍNH KÈM: %s%s → đọc HẾT bằng Read: %s" % (f.get("name"), sz, rel))


def pending():
    if not os.path.isdir(Q):
        return []
    out = []
    for f in sorted(os.listdir(Q)):
        if f.endswith(".json"):
            try:
                with open(os.path.join(Q, f), "r", encoding="utf-8") as fh:
                    out.append(json.load(fh))
            except (OSError, ValueError):
                pass
    return out


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in ("list", "tra"):
        print(__doc__)
        sys.exit(1)
    if sys.argv[1] == "list":
        items = pending()
        print("Số câu hỏi đang chờ: %d" % len(items))
        for it in items:
            t = time.strftime("%d/%m %H:%M", time.gmtime(it["ts"] / 1000 + 7 * 3600))
            print("\n### id=%s · hỏi lúc %s" % (it["id"], t))
            for h in it.get("history") or []:
                c = " ".join(str(h.get("content", "")).split())
                print("   (trước) %s: %s" % ("CHỦ HỎI" if h.get("role") == "user" else "ĐÃ TRẢ LỜI", c[:1500]))
            print("CÂU HỎI: %s" % it["q"])
            print_files(it)
        return
    if len(sys.argv) < 3:
        print("LỖI: thiếu id")
        sys.exit(1)
    qid = sys.argv[2]
    qpath = os.path.join(Q, qid + ".json")
    if not os.path.exists(qpath):
        print("LỖI: không có câu hỏi id=%s đang chờ (đã trả lời rồi?)" % qid)
        sys.exit(1)
    ans = sys.stdin.read().strip()
    if not ans:
        print("LỖI: câu trả lời rỗng")
        sys.exit(1)
    if len(ans) > 12000:
        print("LỖI: câu trả lời dài %d ký tự — rút gọn dưới 12000" % len(ans))
        sys.exit(1)
    with open(qpath, "r", encoding="utf-8") as fh:
        it = json.load(fh)
    it["answer"] = ans
    it["answeredAt"] = int(time.time() * 1000)
    os.makedirs(A, exist_ok=True)
    tmp = os.path.join(A, qid + ".json.tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(it, fh, ensure_ascii=False, indent=1)
    os.replace(tmp, os.path.join(A, qid + ".json"))
    os.makedirs(os.path.join(Q, "da-tra"), exist_ok=True)
    try:
        os.replace(qpath, os.path.join(Q, "da-tra", qid + ".json"))
    except OSError as e:
        print("Cảnh báo: không chuyển được câu hỏi sang da-tra/ (%s) — đừng trả lời lại id này." % e)
    print("OK: đã ghi câu trả lời %s (%d ký tự). Bot gửi lên Telegram trong ≤10 giây nếu đang chạy." % (qid, len(ans)))


if __name__ == "__main__":
    main()
