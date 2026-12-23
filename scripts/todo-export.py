#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
XUẤT TIN ZALO CHO CLAUDE ĐỌC — bước 1 của nhắc việc mỗi sáng.

Chạy:  python3 scripts/todo-export.py            (quét từ lần trước tới giờ)
       python3 scripts/todo-export.py --hours 24 (ép quét 24 giờ gần nhất)

Đọc:
  data/messages.db         tin Zalo → Telegram (bot lưu, bảng `quote`)
  data/todo-outgoing.jsonl tin gõ từ Telegram → Zalo (module nhắc việc ghi)
  data/todo-inbound.jsonl  MỌI tin Zalo bot nhận, ghi trước khi chuyển Telegram (bù tin chuyển Telegram LỖI)
  data/topics.json         tên hội thoại
  data/zalo-names.json     sổ tên người gửi (module nhắc việc ghi 10 phút/lần)
  data/todos.json          việc đang mở + mốc quét lần trước
  data/todo-config.json    (tuỳ chọn) danh sách hội thoại bỏ qua

Ghi:
  data/todo-export-latest.txt   toàn bộ nội dung xuất (cũng in ra màn hình)
  data/todo-scan-pending.json   mốc quét — todo-submit.py tự lấy, Claude KHÔNG phải chép tay số

Chỉ dùng thư viện có sẵn của Python. KHÔNG ghi gì vào messages.db: chép DB ra
thư mục tạm rồi mới đọc, để không khoá file khi bot đang ghi.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import time
import unicodedata
import glob
import html as htmlmod
import subprocess
import urllib.request
import zipfile
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
VN = timezone(timedelta(hours=7))          # Việt Nam không đổi giờ mùa hè
WD = ["T2", "T3", "T4", "T5", "T6", "T7", "CN"]

MAX_BACK_HOURS = 240         # quét lùi tối đa 10 ngày (khớp với phần lấy bù của bot)
DEFAULT_HOURS = 72           # lần đầu chưa có mốc quét (phủ luôn cuối tuần)
MAX_MSG_CHARS = 600          # cắt tin quá dài
SKIP_TYPES = {"chat.sticker", "chat.gif", "chat.doodle", "chat.ecard"}

# Ảnh/ghi âm do bot tải về lúc nhận tin (src/todo/media.ts) — messages.db chỉ có LINK, không có nội dung
MEDIA_DIR = os.path.join(DATA, "todo-media")
MAX_PHOTOS = 30                  # tối đa số ảnh đưa cho Claude xem mỗi lượt quét
PHOTO_NEAR_MS = 15 * 60 * 1000   # ảnh nằm trong ±15 phút quanh tin của TAO thì coi là có liên quan


def file_base(msg_id):
    """Phải giống hàm fileBase() trong src/todo/media.ts."""
    return re.sub(r"[^A-Za-z0-9_-]+", "_", str(msg_id))[:80]


def load_media():
    """-> (tên file ảnh/ghi âm theo msgId, chữ chép từ ghi âm theo msgId)"""
    files, texts = {}, {}
    if not os.path.isdir(MEDIA_DIR):
        return files, texts
    for fn in os.listdir(MEDIA_DIR):
        base, ext = os.path.splitext(fn)
        if ext == ".txt":
            try:
                with open(os.path.join(MEDIA_DIR, fn), "r", encoding="utf-8-sig") as f:
                    t = f.read().strip()
                if t:
                    texts[base] = t
            except OSError:
                pass
        elif ext not in (".part", ".wav"):
            files[base] = fn
    return files, texts


def is_tao(who):
    return who == "TAO" or who.endswith(" TAO")


def load_json(name, default):
    p = os.path.join(DATA, name)
    if not os.path.exists(p):
        return default
    with open(p, "r", encoding="utf-8-sig") as f:
        return json.load(f)


def fmt_ts(ms):
    d = datetime.fromtimestamp(ms / 1000, VN)
    return "%s %s" % (WD[d.weekday()], d.strftime("%d/%m %H:%M"))


def render_content(msg_type, content):
    """Đổi nội dung tin thành 1 dòng chữ. Trả None nếu không đáng đưa cho Claude."""
    if msg_type in SKIP_TYPES:
        return None
    if isinstance(content, str):
        s = content.strip()
        if msg_type == "webchat" or not s.startswith("{"):
            return s or None
        try:
            content = json.loads(s)
        except ValueError:
            return s
    if not isinstance(content, dict):
        return None
    title = str(content.get("title") or "").strip()
    desc = str(content.get("description") or "").strip()
    if msg_type == "share.file":
        return "[gửi file] " + (title or "(không tên)")
    if msg_type == "chat.photo":
        return "[ảnh]" + ((" " + (title or desc)) if (title or desc) else "")
    if msg_type == "chat.video.msg":
        return "[video]"
    if msg_type == "chat.voice":
        return "[tin nhắn thoại]"
    if msg_type == "chat.recommended":
        href = str(content.get("href") or "").strip()
        return "[link] " + " ".join(x for x in (title, href) if x)
    if msg_type == "chat.location.new":
        return "[vị trí]"
    if title:
        return "[%s] %s" % (msg_type, title)
    return None



# ── Tải thêm ảnh/file/video lúc xuất ─────────────────────────────────────────
# Tải lại ảnh bot tải hụt, tải PDF/Excel/Word/video để Claude đọc, so file CÙNG TÊN (mã MD5 Zalo ghi sẵn trong tin)
# để biết file đã được sửa rồi gửi lại, và ghi tin này TRẢ LỜI tin nào.
FILES_DIR = os.path.join(DATA, "todo-files")    # file + khung hình video tải về để Claude đọc (giữ 7 ngày)
FILE_KEEP_DAYS = 7
MAX_FILE_BYTES = 15 * 1024 * 1024
MAX_VIDEO_BYTES = 40 * 1024 * 1024
MAX_DOWNLOADS = 40          # tối đa số lần tải mỗi lượt xuất
DL_BUDGET_S = 150           # tổng thời gian tải tối đa mỗi lượt xuất (giây)
FILE_HIST_DAYS = 30         # so file cùng tên trong 30 ngày gần nhất
READ_EXTS = {"pdf", "xlsx", "xlsm", "docx", "jpg", "jpeg", "png"}
_dl = {"n": 0, "t0": time.time()}
dl_stat = Counter()


def download(url, dest, max_bytes):
    """Tải url về dest (.part rồi đổi tên). True = có file. Không ném lỗi."""
    if not url or not str(url).startswith("https://"):
        return False
    if _dl["n"] >= MAX_DOWNLOADS or time.time() - _dl["t0"] > DL_BUDGET_S:
        dl_stat["bo_vi_het_luot"] += 1
        return False
    _dl["n"] += 1
    tmp = dest + ".part"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        n = 0
        with urllib.request.urlopen(req, timeout=40) as r, open(tmp, "wb") as f:
            while True:
                b = r.read(65536)
                if not b:
                    break
                n += len(b)
                if n > max_bytes:
                    raise ValueError("quá lớn")
                f.write(b)
        if n < 100:
            raise ValueError("rỗng")
        os.replace(tmp, dest)
        dl_stat["tai_duoc"] += 1
        return True
    except Exception:
        dl_stat["tai_loi"] += 1
        try:
            os.remove(tmp)
        except OSError:
            pass
        return False


def as_dict(content):
    if isinstance(content, dict):
        return content
    if isinstance(content, str) and content.strip().startswith("{"):
        try:
            c = json.loads(content)
            return c if isinstance(c, dict) else None
        except ValueError:
            return None
    return None


def file_meta(content):
    """share.file → tên, link, cỡ, MD5 (Zalo ghi sẵn trong params), đuôi."""
    c = as_dict(content)
    if not c:
        return None
    try:
        p = json.loads(c.get("params") or "{}")
    except (ValueError, TypeError):
        p = {}
    if not isinstance(p, dict):
        p = {}
    try:
        size = int(p.get("fileSize") or 0)
    except (TypeError, ValueError):
        size = 0
    md5 = str(p.get("checksum") or "")
    if md5 in ("null", "None"):
        md5 = ""
    title = str(c.get("title") or "").strip()
    ext = str(p.get("fileExt") or "").lower().lstrip(".") or os.path.splitext(title)[1].lower().lstrip(".")
    return {"title": title, "href": str(c.get("href") or ""), "size": size, "md5": md5, "ext": ext}


def fkey(title):
    return " ".join(unicodedata.normalize("NFC", str(title)).lower().split())


def fmt_size(n):
    return ("%.2f MB" % (n / 1048576.0)) if n >= 1048576 else ("%.2f KB" % (n / 1024.0))


def photo_url(content):
    c = as_dict(content) or {}
    for k in ("href", "thumb"):
        v = str(c.get(k) or "")
        if v.startswith("https://"):
            return v
    return None


def office_text(path, ext, limit=6000):
    """Excel/Word → chữ, chỉ dùng thư viện có sẵn (zip + xml)."""
    try:
        with zipfile.ZipFile(path) as z:
            if ext == "docx":
                xml = z.read("word/document.xml").decode("utf-8", "ignore")
                txt = re.sub(r"<[^>]+>", "", re.sub(r"</w:p>", "\n", xml))
            else:
                ss = []
                if "xl/sharedStrings.xml" in z.namelist():
                    sx = z.read("xl/sharedStrings.xml").decode("utf-8", "ignore")
                    ss = [re.sub(r"<[^>]+>", "", si) for si in re.findall(r"<si>(.*?)</si>", sx, re.S)]
                out = []
                sheets = sorted((n for n in z.namelist() if re.match(r"xl/worksheets/sheet\d+\.xml$", n)),
                                key=lambda n: int(re.findall(r"\d+", n)[-1]))[:5]
                for name in sheets:
                    sx = z.read(name).decode("utf-8", "ignore")
                    out.append("[%s]" % name.rsplit("/", 1)[-1])
                    for row in re.findall(r"<row[^>]*>(.*?)</row>", sx, re.S):
                        row = re.sub(r"<c[^>]*/>", "", row)
                        cells = []
                        for attrs, body in re.findall(r"<c([^>]*)>(.*?)</c>", row, re.S):
                            v = re.search(r"<v>(.*?)</v>", body, re.S)
                            t = re.search(r"<t[^>]*>(.*?)</t>", body, re.S)
                            if 't="s"' in attrs and v:
                                try:
                                    cells.append(ss[int(v.group(1))])
                                except (ValueError, IndexError):
                                    pass
                            elif t:
                                cells.append(t.group(1))
                            elif v:
                                cells.append(v.group(1))
                        cells = [x.strip() for x in cells if x.strip()]
                        if cells:
                            out.append(" | ".join(cells))
                txt = "\n".join(out)
    except Exception:
        return None
    txt = htmlmod.unescape(txt)
    txt = "\n".join(l.strip() for l in txt.splitlines() if l.strip())
    return txt[:limit] if txt else None


def clean_files_dir(now_ms):
    if not os.path.isdir(FILES_DIR):
        return
    for fn in os.listdir(FILES_DIR):
        p = os.path.join(FILES_DIR, fn)
        try:
            if now_ms / 1000 - os.path.getmtime(p) > FILE_KEEP_DAYS * 86400:
                os.remove(p)
        except OSError:
            pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--hours", type=float, help="ép quét N giờ gần nhất, bỏ qua mốc lần trước")
    ap.add_argument("--thu", action="store_true", help="chạy thử: ghi data/todo-export-thu.txt, KHÔNG ghi mốc quét")
    args = ap.parse_args()

    now_ms = int(time.time() * 1000)
    clean_files_dir(now_ms)
    # Chỉ đọc tới 5 phút trước: tin album/file được bot lưu trễ vài giây–vài phút.
    # Mốc quét lần sau bắt đầu đúng từ đây → không sót, không đọc lặp.
    until = now_ms - 5 * 60 * 1000
    todos = load_json("todos.json", {})
    last = todos.get("lastScanTs")
    warn = []
    if args.hours:
        since = now_ms - int(args.hours * 3600 * 1000)
    elif isinstance(last, (int, float)) and last > 0:
        since = int(last)
    else:
        since = now_ms - DEFAULT_HOURS * 3600 * 1000
    first_run = not args.hours and not (isinstance(last, (int, float)) and last > 0)
    # Kết quả đã nộp nhưng bot chưa nhận (bot đang tắt) → tính như đã quét,
    # nếu không lần này sẽ đọc lại đúng khoảng đó và thêm việc trùng
    inbox_dir = os.path.join(DATA, "todo-inbox")
    waiting = []
    if os.path.isdir(inbox_dir):
        for fn in sorted(os.listdir(inbox_dir)):
            if not fn.endswith(".json"):
                continue
            try:
                with open(os.path.join(inbox_dir, fn), "r", encoding="utf-8-sig") as f:
                    w = json.load(f)
            except (OSError, ValueError):
                continue
            waiting.append(w)
            su = w.get("scannedUntil")
            if not args.hours and isinstance(su, (int, float)) and su > since:
                since = int(su)
    if first_run and not waiting:
        warn.append("Lần quét đầu tiên (chưa có mốc) → quét %d giờ gần nhất." % DEFAULT_HOURS)
    if waiting:
        warn.append("Có %d kết quả đã nộp mà bot CHƯA nhận (bot đang tắt?) — việc trong đó liệt kê bên dưới, đừng thêm lại."
                    % len(waiting))
    floor = now_ms - MAX_BACK_HOURS * 3600 * 1000
    if since < floor:
        warn.append("Lần quét trước đã quá %d giờ (%s) → chỉ quét từ %s. Tin cũ hơn KHÔNG được đọc."
                    % (MAX_BACK_HOURS, fmt_ts(since), fmt_ts(floor)))
        since = floor

    # ── Tên ──────────────────────────────────────────────────────────────────
    topics = load_json("topics.json", {}).get("topics", {})
    conv_name = {}
    for t in topics.values():
        conv_name[(str(t.get("zaloId")), int(t.get("type", 0)))] = t.get("name") or "?"
    names_file = load_json("zalo-names.json", {})
    names = names_file.get("names", {}) or {}
    self_uid = (names_file.get("self") or {}).get("uid")

    cfg = load_json("todo-config.json", {})
    skip = set(str(x).strip().lower() for x in cfg.get("boQuaHoiThoai", []) if str(x).strip())

    # ── Đọc DB (bản chép) ────────────────────────────────────────────────────
    db_src = os.path.join(DATA, "messages.db")
    if not os.path.exists(db_src):
        print("LỖI: không thấy %s" % db_src)
        sys.exit(2)
    tmpdir = tempfile.mkdtemp(prefix="todo-export-")
    try:
        # Chép DB + WAL (không chép -shm: SQLite tự dựng lại từ WAL, chép -shm
        # lúc bot đang ghi có thể lệch với WAL)
        for ext in ("", "-wal"):
            if os.path.exists(db_src + ext):
                shutil.copyfile(db_src + ext, os.path.join(tmpdir, "m.db" + ext))
        con = sqlite3.connect(os.path.join(tmpdir, "m.db"))
        # created_at = lúc bot lưu, luôn >= giờ gửi tin → lọc thô bằng cột có index,
        # lùi thêm 1 giờ cho chắc, rồi lọc đúng theo giờ gửi (ts) bên dưới
        rows = con.execute("SELECT data FROM quote WHERE created_at >= ?",
                           (since - 3600 * 1000,)).fetchall()
        # Tin LẤY BÙ (bot hỏi lại Zalo sau lúc tắt/mất kết nối — xem src/todo/backfill.ts).
        # Chọn theo LÚC LẤY ĐƯỢC (savedAt), không theo giờ gửi: tin gửi 19h tối qua
        # mà 8h sáng nay mới lấy bù được vẫn phải đọc ở lần quét này, dù mốc quét
        # trước đã qua 19h. Mỗi tin vì vậy được đọc đúng một lần.
        backfill = []
        bf_path = os.path.join(DATA, "todo-backfill.jsonl")
        if os.path.exists(bf_path):
            with open(bf_path, "r", encoding="utf-8") as f:
                for line in f:
                    try:
                        b = json.loads(line)
                    except ValueError:
                        continue
                    sa = b.get("savedAt")
                    if isinstance(sa, (int, float)) and since < sa <= until:
                        backfill.append(b)
        # Bỏ tin lấy bù mà bridge thực ra đã nhận (msg_key chứa mọi msgId đã chuyển)
        bridged = set()
        ids = list({str(b.get("msgId")) for b in backfill})
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            q = "SELECT zalo_msg_id FROM msg_key WHERE zalo_msg_id IN (%s)" % ",".join("?" * len(chunk))
            bridged.update(r[0] for r in con.execute(q, chunk).fetchall())
        # file đã gửi 30 ngày gần nhất → so file CÙNG TÊN (TAO sửa/ký rồi gửi lại?)
        file_rows = con.execute("SELECT data FROM quote WHERE created_at >= ? AND data LIKE ?",
                                (now_ms - FILE_HIST_DAYS * 86400 * 1000, '%share.file%')).fetchall()
        con.close()
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)

    msgs = []
    seen = set()
    dm_senders = Counter()
    for (raw,) in rows:
        try:
            q = json.loads(raw)
        except ValueError:
            continue
        try:
            ts = int(q.get("ts"))
        except (TypeError, ValueError):
            continue
        if ts <= since or ts > until:
            continue
        mid = str(q.get("msgId") or "")
        if mid and mid in seen:
            continue
        seen.add(mid)
        zid = str(q.get("zaloId") or "")
        typ = int(q.get("threadType") or 0)
        uid = str(q.get("uidFrom") or "")
        if typ == 0 and uid and uid != zid:
            dm_senders[uid] += 1
        msgs.append({"ts": ts, "zid": zid, "type": typ, "uid": uid,
                     "mtype": q.get("msgType"), "content": q.get("content"), "mid": mid})

    # Tin chuyển Telegram LỖI không có trong messages.db → lấy từ todo-inbound.jsonl
    # (bot ghi mọi tin lúc nhận, xem recordInbound trong src/todo/backfill.ts — bản mới).
    inb_count = 0
    inb_path = os.path.join(DATA, "todo-inbound.jsonl")
    inbound_on = os.path.exists(inb_path)
    if inbound_on:
        with open(inb_path, "r", encoding="utf-8") as f:
            for line in f:
                try:
                    b = json.loads(line)
                    ts = int(b.get("ts") or 0)
                except (ValueError, TypeError):
                    continue
                if ts <= since or ts > until:
                    continue
                mid = str(b.get("msgId") or "")
                if not mid or mid in seen:
                    continue
                seen.add(mid)
                uid = str(b.get("uidFrom") or "")
                if b.get("dName") and uid and uid not in names:
                    names[uid] = b["dName"]
                msgs.append({"ts": ts, "zid": str(b.get("zaloId") or ""), "type": int(b.get("type") or 0),
                             "uid": uid, "mtype": b.get("msgType"), "content": b.get("content"),
                             "self": bool(b.get("isSelf")), "mid": mid})
                inb_count += 1

    # Tin này TRẢ LỜI tin nào (bot ghi "reply") + file đã gửi (để so file cùng tên)
    reply_of = {}
    hist_recs = []
    for pth in (inb_path, bf_path):
        if not os.path.exists(pth):
            continue
        with open(pth, "r", encoding="utf-8") as f:
            for line in f:
                if '"reply"' not in line and "share.file" not in line:
                    continue
                try:
                    b = json.loads(line)
                except ValueError:
                    continue
                mid = str(b.get("msgId") or "")
                if mid and isinstance(b.get("reply"), dict):
                    reply_of[mid] = b["reply"]
                if b.get("msgType") == "share.file":
                    hist_recs.append(b)

    bf_count = 0
    for b in backfill:
        mid = str(b.get("msgId") or "")
        if not mid or mid in seen or mid in bridged:
            continue
        seen.add(mid)
        uid = str(b.get("uidFrom") or "")
        if b.get("dName") and uid and uid not in names:
            names[uid] = b["dName"]
        msgs.append({"ts": int(b.get("ts") or 0), "zid": str(b.get("zaloId") or ""), "type": int(b.get("type") or 0),
                     "uid": uid, "mtype": b.get("msgType"), "content": b.get("content"),
                     "self": bool(b.get("isSelf")), "bu": True, "mid": mid})
        bf_count += 1

    # Cảnh báo từ phần lấy bù của bot
    bstate = load_json("todo-backfill-state.json", {})
    for r in bstate.get("runs", []):
        if not (isinstance(r.get("at"), (int, float)) and since < r["at"] <= until):
            continue
        gap = "%s → %s" % (fmt_ts(r.get("from", 0)), fmt_ts(r.get("to", 0)))
        if r.get("error"):
            warn.append("Lấy bù tin lúc bot tắt (%s) bị LỖI: %s — có thể thiếu tin trong khoảng này." % (gap, r["error"]))
        if not (r.get("wsUser") or {}).get("reached"):
            warn.append("Lấy bù CHAT RIÊNG (%s) có thể CHƯA ĐỦ — Zalo không trả tin lùi tới đầu khoảng trống." % gap)
        if r.get("truncatedGroups"):
            warn.append("Lấy bù (%s): các nhóm sau nhiều tin quá, có thể còn thiếu tin cũ: %s"
                        % (gap, ", ".join(r["truncatedGroups"][:15])))
    la = bstate.get("lastAliveTs")
    if isinstance(la, (int, float)) and now_ms - la > 10 * 60 * 1000:
        warn.append("Bot KHÔNG kết nối Zalo từ %s (tắt máy/tắt bot/lỗi) → tin sau mốc đó CHƯA có. "
                    "Khi bot chạy lại sẽ tự lấy bù, lần quét sau sẽ đọc." % fmt_ts(la))

    if not self_uid and dm_senders:
        # Trong chat riêng, người gửi khác với người kia thì chỉ có thể là chủ tài khoản
        self_uid = dm_senders.most_common(1)[0][0]
        warn.append("Chưa có sổ tên → đoán uid của chủ tài khoản là %s (người gửi nhiều nhất trong chat riêng)." % self_uid)

    # ── File đã gửi 30 ngày: so file CÙNG TÊN ───────────────────────────────
    file_hist = defaultdict(list)
    hist_seen = set()

    def add_hist(mid, ts, uid, zid, typ, content, is_self):
        fm = file_meta(content)
        if not fm or not fm["title"] or not mid or mid in hist_seen:
            return
        hist_seen.add(mid)
        file_hist[fkey(fm["title"])].append({"mid": mid, "ts": ts, "uid": uid, "zid": zid, "type": typ,
                                             "md5": fm["md5"], "size": fm["size"], "self": is_self})
    for (raw,) in file_rows:
        try:
            q = json.loads(raw)
            ts = int(q.get("ts"))
        except (ValueError, TypeError):
            continue
        if q.get("msgType") == "share.file":
            add_hist(str(q.get("msgId") or ""), ts, str(q.get("uidFrom") or ""), str(q.get("zaloId") or ""),
                     int(q.get("threadType") or 0), q.get("content"), False)
    for b in hist_recs:
        try:
            ts = int(b.get("ts") or 0)
        except (TypeError, ValueError):
            continue
        add_hist(str(b.get("msgId") or ""), ts, str(b.get("uidFrom") or ""), str(b.get("zaloId") or ""),
                 int(b.get("type") or 0), b.get("content"), bool(b.get("isSelf")))

    def who_uid(uid, is_self=False):
        if is_self or (self_uid and uid == self_uid):
            return "TAO"
        return names.get(uid) or (("uid…" + uid[-4:]) if uid else "?")

    def same_file_note(fm, ts, mid):
        prev = [h for h in file_hist.get(fkey(fm["title"]), []) if h["mid"] != mid and h["ts"] < ts]
        if not prev:
            return ""
        h = max(prev, key=lambda x: x["ts"])
        where = "[%s] %s" % ("NHÓM" if h["type"] == 1 else "RIÊNG", conv_name.get((h["zid"], h["type"]), "?"))
        if fm["md5"] and h["md5"]:
            verdict = ("GIỐNG HỆT file đó (gửi lại nguyên file, KHÔNG sửa)" if fm["md5"] == h["md5"]
                       else "NỘI DUNG KHÁC file đó → đã được sửa/chèn/ký rồi gửi lại")
        else:
            verdict = "không so được nội dung (thiếu mã kiểm tra)"
        return "  ↩ CÙNG TÊN với file %s gửi %s ở %s (%s) — %s" % (
            who_uid(h["uid"], h["self"]), fmt_ts(h["ts"]), where, fmt_size(h["size"]) if h["size"] else "?", verdict)

    # ── Tin gõ từ Telegram ──────────────────────────────────────────────────
    out_path = os.path.join(DATA, "todo-outgoing.jsonl")
    tg_msgs = []
    if os.path.exists(out_path):
        with open(out_path, "r", encoding="utf-8") as f:
            for line in f:
                try:
                    o = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(o.get("ts"), (int, float)) or o["ts"] <= since or o["ts"] > until:
                    continue
                tg_msgs.append(o)

    media_files, voice_text = load_media()

    # ── Gom theo hội thoại ──────────────────────────────────────────────────
    convs = defaultdict(list)
    attach = {}   # (hội thoại, giờ, chữ) → ("file"|"video", thông tin) — tải ở bước in
    counted = 0
    for m in msgs:
        key = (m["zid"], m["type"])
        name = conv_name.get(key, "?")
        if m["zid"].lower() in skip or name.strip().lower() in skip:
            continue
        text = render_content(m["mtype"], m["content"])
        if not text:
            continue
        photo = None
        mb = file_base(m.get("mid", ""))
        if m["mtype"] == "chat.voice":
            if voice_text.get(mb):
                text = "[tin nhắn thoại — bot chép chữ tự động, CÓ THỂ NGHE SAI] " + voice_text[mb]
            elif mb in media_files:
                text = "[tin nhắn thoại — đã lưu file nhưng chưa chép được chữ]"
        elif m["mtype"] == "chat.photo":
            photo = {"file": media_files.get(mb), "href": photo_url(m["content"]), "base": mb}
        text = " ⏎ ".join(x.strip() for x in text.splitlines() if x.strip())
        if len(text) > MAX_MSG_CHARS:
            text = text[:MAX_MSG_CHARS] + "…(cắt)"
        if m.get("self") or (self_uid and m["uid"] == self_uid):
            who = "TAO"
        elif m["type"] == 0 and m["uid"] == m["zid"]:
            who = name
        else:
            who = names.get(m["uid"]) or ("uid…" + m["uid"][-4:])
        if m.get("bu"):
            who = "(lấy bù) " + who
        rp = reply_of.get(m.get("mid", ""))
        if rp:
            ruid = str(rp.get("uid") or "")
            rwho = who_uid(ruid) if ruid else (rp.get("name") or "?")
            what = " ".join(str(rp.get("title") or rp.get("msg") or "?").split())[:150]
            text = "↪[trả lời %s: \"%s\"] %s" % (rwho, what, text)
        if m["mtype"] == "share.file":
            fm = file_meta(m["content"])
            if fm:
                if fm["size"]:
                    text += " (%s)" % fmt_size(fm["size"])
                sn = same_file_note(fm, m["ts"], m.get("mid", ""))
                text += sn
                fm["same"] = bool(sn)
                fm["base"] = mb
                attach[(key, m["ts"], text)] = ("file", fm)
        elif m["mtype"] == "chat.video.msg":
            c = as_dict(m["content"]) or {}
            attach[(key, m["ts"], text)] = ("video", {"href": str(c.get("href") or ""),
                                                       "thumb": str(c.get("thumb") or ""), "base": mb})
        convs[key].append((m["ts"], who, text, photo))
        counted += 1

    for o in tg_msgs:
        key = (str(o.get("zaloId")), int(o.get("type") or 0))
        name = conv_name.get(key, o.get("conv") or "?")
        if key[0].lower() in skip or name.strip().lower() in skip:
            continue
        text = " ⏎ ".join(x.strip() for x in str(o.get("text", "")).splitlines() if x.strip())[:MAX_MSG_CHARS]
        if not text:
            continue
        who = "TAO" if o.get("isOwner") else "%s (gõ từ Telegram)" % (o.get("name") or "?")
        # Tin gõ từ Telegram có thể được Zalo dội lại và nằm sẵn trong DB → bỏ trùng
        dup = any(w == who and t == text and abs(ts - o["ts"]) < 180000 for ts, w, t, _p in convs[key])
        if dup:
            continue
        convs[key].append((int(o["ts"]), who, text, None))
        counted += 1

    # ── In ra ────────────────────────────────────────────────────────────────
    out = []
    today = datetime.fromtimestamp(now_ms / 1000, VN)
    out.append("=== XUẤT TIN ZALO CHO NHẮC VIỆC ===")
    out.append("Bây giờ: %s %s (giờ VN). Hôm nay = %s" % (WD[today.weekday()], today.strftime("%d/%m/%Y %H:%M"),
                                                        today.strftime("%Y-%m-%d")))
    out.append("Quét từ: %s  →  tới: %s" % (fmt_ts(since), fmt_ts(until)))
    out.append("Số tin: %d trong %d hội thoại (đã bỏ sticker/gif, bỏ %d hội thoại trong todo-config.json)"
               % (counted, len(convs), len(skip)))
    if inb_count:
        out.append("Trong đó %d tin bot nhận nhưng chuyển Telegram LỖI (lấy từ todo-inbound.jsonl) — đọc như tin thường." % inb_count)
    if not inbound_on:
        out.append("⚠ Chưa có data/todo-inbound.jsonl (bot bản cũ hoặc chưa nhận tin nào) → tin chuyển Telegram lỗi (hay gặp ở album ảnh) KHÔNG có trong bản xuất này.")
    if bf_count:
        out.append("Trong đó %d tin LẤY BÙ (gửi lúc bot tắt/mất kết nối, bot hỏi lại Zalo sau) — dòng có \"(lấy bù)\"." % bf_count)
    out.append("Chủ tài khoản hiện là \"TAO\" trong các dòng dưới.")
    for w in warn:
        out.append("⚠ " + w)

    out.append("")
    out.append("=== VIỆC ĐANG MỞ (đừng thêm trùng; nếu tin cho thấy đã xong/đổi hạn thì dùng close/update theo #id) ===")
    open_items = [it for it in todos.get("items", []) if it.get("status") == "open"]
    if not open_items:
        out.append("(chưa có)")
    for it in sorted(open_items, key=lambda x: (x.get("due") or "9999", x["id"])):
        meta = " · ".join(x for x in (it.get("from"), it.get("conv")) if x)
        out.append("#%d [hạn %s] %s%s" % (it["id"], it.get("due") or "chưa rõ", it["title"],
                                         ("  (" + meta + ")") if meta else ""))

    for w in waiting:
        for a in w.get("add", []):
            out.append("(chờ bot nhận) [hạn %s] %s" % (a.get("due") or "chưa rõ", a.get("title")))

    out.append("")
    # Người quan trọng (todo-config.json → nguoiQuanTrong): hội thoại của họ lên đầu, gắn ⭐
    def vkey(s):
        s = unicodedata.normalize("NFD", str(s).lower()).replace("đ", "d")
        s = "".join(c for c in s if unicodedata.category(c) != "Mn")
        return " " + " ".join(re.findall(r"[^\W_]+", s)) + " "
    vips = [vkey(x) for x in cfg.get("nguoiQuanTrong", []) if len(str(x).strip()) >= 3]
    def is_vip_conv(key, lines):
        hay = [vkey(conv_name.get(key, ""))] + [vkey(l[1]) for l in lines]
        return any(v in h for v in vips for h in hay)
    for lines in convs.values():
        lines.sort(key=lambda x: x[0])

    # Việc đang mở gắn theo hội thoại. Câu trả lời ngắn như "ok" không nối được với việc
    # nếu câu gốc nằm ở lượt quét trước, nên việc không tự đóng. Vì vậy in việc đang mở
    # NGAY TRÊN đoạn tin của đúng hội thoại đó, kèm câu gốc, để Claude đối chiếu.
    # Tên conv Claude ghi đôi khi dính tiền tố "[NHÓM] " → bỏ tiền tố rồi so không dấu.
    def conv_k(s):
        return vkey(re.sub(r"^\s*\[(NHÓM|RIÊNG)\]\s*", "", str(s or ""), flags=re.I))
    open_by_conv = defaultdict(list)
    for it in open_items:
        if it.get("conv"):
            open_by_conv[conv_k(it["conv"])].append(it)

    # ── Chọn ảnh cho Claude xem ─────────────────────────────────────────────
    # Nhiều ảnh đến từ nhóm không liên quan → chỉ chọn ảnh:
    #   - trong hội thoại có NGƯỜI QUAN TRỌNG, hoặc chat RIÊNG, hoặc nằm sát (±15 phút) tin của TAO
    #   - không phải do chính TAO gửi
    #   - bot đã lưu được file (tin trước khi bot có tính năng này thì không có file)
    # Thứ tự ưu tiên: người quan trọng → chat riêng → còn lại; mới nhất trước; tối đa MAX_PHOTOS.
    tao_ts = {k: [l[0] for l in lines if is_tao(l[1])] for k, lines in convs.items()}
    # Ảnh bot tải hụt lúc nhận → tải lại ngay
    for key, lines in convs.items():
        vip_k = bool(vips) and is_vip_conv(key, lines)
        for (ts, who, _t, ph) in lines:
            if ph is None or ph["file"] or not ph.get("href"):
                continue
            if not (vip_k or key[1] == 0 or is_tao(who) or any(abs(ts - t) <= PHOTO_NEAR_MS for t in tao_ts[key])):
                continue
            os.makedirs(MEDIA_DIR, exist_ok=True)
            fn = ph["base"] + ".jpg"
            if download(ph["href"], os.path.join(MEDIA_DIR, fn), 30 * 1024 * 1024):
                ph["file"] = fn
                dl_stat["anh_tai_lai"] += 1
    # Cùng một ảnh (giống từng byte) xuất hiện ở nhiều hội thoại = TAO/ai đó chuyển tiếp.
    # Không nối hai nơi đó với nhau thì việc đang theo dõi không tự đóng.
    # → băm ảnh, ghi chú "giống ảnh ở …" trên từng dòng; ảnh TAO đã chuyển đi coi là có liên quan.
    phash = {}
    for key, lines in convs.items():
        for i, (_ts, _w, _t, ph) in enumerate(lines):
            if ph is not None and ph["file"]:
                try:
                    with open(os.path.join(MEDIA_DIR, ph["file"]), "rb") as f:
                        phash[(key, i)] = hashlib.md5(f.read()).hexdigest()
                except OSError:
                    pass
    by_hash = defaultdict(list)
    for (key, i), h in phash.items():
        by_hash[h].append((key, i))
    tao_hashes = {h for (key, i), h in phash.items() if is_tao(convs[key][i][1])}
    pstat = Counter()
    cands = []
    for key, lines in convs.items():
        vip = bool(vips) and is_vip_conv(key, lines)
        for i, (ts, who, _t, ph) in enumerate(lines):
            if ph is None:
                continue
            pstat["tong"] += 1
            if is_tao(who):
                pstat["cua_tao"] += 1
                continue
            near = any(abs(ts - t) <= PHOTO_NEAR_MS for t in tao_ts[key]) or phash.get((key, i)) in tao_hashes
            if not (vip or key[1] == 0 or near):
                pstat["khong_lien_quan"] += 1
                continue
            if not ph["file"]:
                pstat["khong_co_file"] += 1
                continue
            cands.append((0 if vip else (1 if key[1] == 0 else 2), -ts, key, i))
    cands.sort()
    # Ảnh giống hệt nhau chỉ xem MỘT lần; các bản sao trỏ về cùng số #n
    uniq, dup_of, hash_first = [], {}, {}
    for c in cands:
        h = phash.get((c[2], c[3]))
        if h and h in hash_first:
            dup_of[(c[2], c[3])] = hash_first[h]
            continue
        if h:
            hash_first[h] = (c[2], c[3])
        uniq.append(c)
    chosen = uniq[:MAX_PHOTOS]
    pstat["bo_vi_qua_nhieu"] = len(uniq) - len(chosen)
    chosen_no = {(k, i): n + 1 for n, (_p, _t, k, i) in enumerate(chosen)}
    for ki, first in dup_of.items():
        if first in chosen_no:
            chosen_no[ki] = chosen_no[first]
    # ảnh của TAO giống ảnh đã chọn xem → cùng số #n
    for (key, i), h in phash.items():
        if (key, i) not in chosen_no and h in hash_first and hash_first[h] in chosen_no:
            chosen_no[(key, i)] = chosen_no[hash_first[h]]

    def same_photo_note(key, i):
        h = phash.get((key, i))
        others = [x for x in by_hash.get(h, []) if x != (key, i)] if h else []
        if not others:
            return ""
        parts = []
        for k2, i2 in sorted(others, key=lambda x: convs[x[0]][x[1]][0])[:3]:
            ts2, who2, _t2, _p2 = convs[k2][i2]
            parts.append("%s · [%s] %s · %s" % (who2, "NHÓM" if k2[1] == 1 else "RIÊNG", conv_name.get(k2, "?"),
                                                datetime.fromtimestamp(ts2 / 1000, VN).strftime("%d/%m %H:%M")))
        return "  ⇄ GIỐNG HỆT ảnh: " + " | ".join(parts)

    manual_imgs = [it for it in open_items if it.get("needsRead") and it.get("attach")
                   and os.path.exists(os.path.join(MEDIA_DIR, it["attach"]))]

    if pstat["tong"] or manual_imgs:
        out.append("=== ẢNH CẦN XEM (%d ảnh) ===" % (len(manual_imgs) + len(chosen)))
        out.append("Thống kê ảnh trong kỳ quét: %d ảnh · chọn xem %d · bỏ %d ảnh của chính TAO · bỏ %d ảnh nhóm không liên quan tới TAO "
                   "· %d ảnh KHÔNG CÓ FILE (gửi trước khi bot lưu ảnh, hoặc link hết hạn) · %d ảnh bị bỏ vì quá %d ảnh/lượt"
                   % (pstat["tong"], len(chosen), pstat["cua_tao"], pstat["khong_lien_quan"], pstat["khong_co_file"],
                      pstat["bo_vi_qua_nhieu"], MAX_PHOTOS))
        for it in manual_imgs:
            out.append("M#%d  file=%s  ← VIỆC TAY #%d do chủ tự gửi ảnh, chưa có nội dung: xem ảnh rồi ghi vào \"update\" {\"id\": %d, \"title\": \"...\"}"
                       % (it["id"], it["attach"], it["id"], it["id"]))
        for (k, i), n in sorted(((ki, n) for ki, n in chosen_no.items()
                                  if ki in {(c[2], c[3]) for c in chosen}), key=lambda kv: kv[1]):
            ts, who, _t, ph = convs[k][i]
            out.append("#%d  file=%s  ← [%s] %s — %s — %s" % (n, ph["file"], "NHÓM" if k[1] == 1 else "RIÊNG",
                                                              conv_name.get(k, "?"), fmt_ts(ts), who))
        out.append("")

    def attach_note(kind, info, key, ts, who):
        """Tải file/video có liên quan (chat riêng, người quan trọng, sát tin TAO, hoặc của TAO) để Claude đọc."""
        rel = (key[1] == 0 or is_tao(who) or (bool(vips) and is_vip_conv(key, convs[key]))
               or any(abs(ts - t) <= 30 * 60 * 1000 for t in tao_ts.get(key, [])))
        if not rel:
            return ""
        os.makedirs(FILES_DIR, exist_ok=True)
        b = info["base"]
        # file/video của chính TAO: chỉ tải file gửi lại (cùng tên file trước đó) để kiểm chữ ký/chỗ sửa
        if is_tao(who) and (kind == "video" or not info.get("same")):
            return ""
        if kind == "file":
            ext = info["ext"]
            if ext not in READ_EXTS:
                return ""
            if info["size"] and info["size"] > MAX_FILE_BYTES:
                return "  [file lớn %s — không tải, chỉ thấy tên]" % fmt_size(info["size"])
            dest = os.path.join(FILES_DIR, "%s.%s" % (b, ext))
            if not os.path.exists(dest) and not download(info["href"], dest, MAX_FILE_BYTES):
                return "  [không tải được file]"
            relp = os.path.relpath(dest, ROOT)
            if ext in ("xlsx", "xlsm", "docx"):
                tp = os.path.join(FILES_DIR, b + ".txt")
                if not os.path.exists(tp):
                    txt = office_text(dest, ext)
                    if not txt:
                        return "  [đã tải %s nhưng không trích được chữ]" % relp
                    with open(tp, "w", encoding="utf-8") as f:
                        f.write(txt)
                with open(tp, "r", encoding="utf-8") as f:
                    head = " / ".join(f.read().splitlines())[:300]
                return "  [NỘI DUNG FILE → %s (Read để đọc hết); đầu file: %s]" % (os.path.relpath(tp, ROOT), head)
            dl_stat["file_doc_duoc"] += 1
            return "  [FILE ĐÃ TẢI → %s — mở bằng Read để đọc nội dung/chữ ký/con dấu]" % relp
        frames = sorted(glob.glob(os.path.join(FILES_DIR, b + "-k*.jpg")))
        if not frames:
            mp4 = os.path.join(FILES_DIR, b + ".mp4")
            if os.path.exists(mp4) or download(info["href"], mp4, MAX_VIDEO_BYTES):
                try:
                    subprocess.run([os.environ.get("FFMPEG_PATH") or "ffmpeg", "-v", "error", "-y", "-i", mp4, "-vf",
                                    "fps=1/3,scale=w=1280:h=1280:force_original_aspect_ratio=decrease",
                                    "-frames:v", "6", os.path.join(FILES_DIR, b + "-k%d.jpg")],
                                   timeout=90, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                except Exception:
                    pass
                try:
                    os.remove(mp4)
                except OSError:
                    pass
                frames = sorted(glob.glob(os.path.join(FILES_DIR, b + "-k*.jpg")))
            if not frames and info.get("thumb"):
                t = os.path.join(FILES_DIR, b + "-k0.jpg")
                if download(info["thumb"], t, 5 * 1024 * 1024):
                    frames = [t]
        if not frames:
            return "  [không tải được video]"
        dl_stat["video"] += 1
        return "  [VIDEO → %d khung hình (3 giây/khung): %s — xem bằng Read]" % (
            len(frames), ", ".join(os.path.relpath(x, ROOT) for x in frames))

    order = sorted(convs.items(), key=lambda kv: (not is_vip_conv(*kv), -max(x[0] for x in kv[1])))
    for key, lines in order:
        lines.sort(key=lambda x: x[0])
        name = conv_name.get(key, "?")
        kind = "NHÓM" if key[1] == 1 else "RIÊNG"
        out.append("### [%s] %s — %d tin" % (kind, name, len(lines)))
        if vips and is_vip_conv(key, lines):
            out.append("⭐ Hội thoại có NGƯỜI QUAN TRỌNG — đọc kỹ, việc họ giao TAO đừng bỏ sót")
        mine = open_by_conv.get(conv_k(name), [])
        if mine:
            out.append("📌 VIỆC ĐANG MỞ của hội thoại này — đối chiếu với tin bên dưới: tin nào cho thấy TAO đã trả lời/đồng ý/gửi/làm"
                       " ĐÚNG việc đó (kể cả câu ngắn kiểu \"oke em\" tag đúng người giao) → \"close\"; tin không dính việc nào thì để nguyên:")
            for it in sorted(mine, key=lambda x: x["id"]):
                q = " ".join(str(it.get("quote") or "").split())
                out.append("   #%d %s%s%s" % (it["id"], it["title"],
                                             ("  ← " + it["from"]) if it.get("from") else "",
                                             ("  | câu gốc: \"" + q[:200] + "\"") if q else ""))
        for i, (ts, who, text, ph) in enumerate(lines):
            at = attach.get((key, ts, text))
            if at:
                text += attach_note(at[0], at[1], key, ts, who)
            if ph is not None:
                n = chosen_no.get((key, i))
                cap = text[len("[ảnh]"):].strip() if text.startswith("[ảnh]") else ""
                if n:
                    text = "[ảnh · XEM #%d]" % n + ((" " + cap) if cap else "")
                elif not ph["file"]:
                    text = "[ảnh — không có file để xem]" + ((" " + cap) if cap else "")
                text += same_photo_note(key, i)
            d = datetime.fromtimestamp(ts / 1000, VN)
            out.append("%s %s: %s" % (d.strftime("%d/%m %H:%M"), who, text))
        out.append("")

    if dl_stat:
        out.insert(4, "Tải thêm lúc xuất: %s" % ", ".join("%s=%d" % kv for kv in sorted(dl_stat.items())))
    text = "\n".join(out)
    if args.thu:
        with open(os.path.join(DATA, "todo-export-thu.txt"), "w", encoding="utf-8") as f:
            f.write(text)
        sys.stdout.write(text + "\n")
        return
    with open(os.path.join(DATA, "todo-export-latest.txt"), "w", encoding="utf-8") as f:
        f.write(text)
    pending = {"scannedFrom": since, "scannedUntil": until, "messageCount": counted, "exportedAt": now_ms}
    tmp = os.path.join(DATA, "todo-scan-pending.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(pending, f)
    os.replace(tmp, os.path.join(DATA, "todo-scan-pending.json"))
    sys.stdout.write(text + "\n")


if __name__ == "__main__":
    main()
