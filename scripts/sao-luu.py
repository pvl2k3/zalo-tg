#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
SAO LƯU ra ngoài VPS (chạy bằng cron, ví dụ 02:30, 12:10, 19:05): gói dữ liệu + mã nguồn thành 1 file .tar.gz, cắt thành các phần
≤ 18 MB (bot Telegram chỉ TẢI VỀ được file ≤ 20 MB), gửi vào kênh riêng
"zalo-tg kho file" (TG_STORAGE_CHAT_ID). Giữ 21 bản gần nhất (7 ngày), bản cũ hơn tự xoá khỏi kênh.

Trong gói:  data/messages.db (bản chụp an toàn lúc bot đang chạy), data/*.json, data/*.jsonl,
            data/todo-inbox, data/hoi-hang-doi, data/hoi-tra-loi, data/hoi-yeu-cau, code/ (src, scripts, test, tài liệu, .git)
KHÔNG có:   .env, credentials.json (mật khẩu/phiên đăng nhập), ảnh/ghi âm (data/todo-media, data/hoi-anh-tam), node_modules, Whisper.

  python3 scripts/sao-luu.py              # làm + gửi lên kênh
  python3 scripts/sao-luu.py --khong-gui  # chỉ tạo file ở ~/backup/moi-nhat
"""
import glob
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, 'data')
BK = os.path.expanduser('~/backup')
STAGE = os.path.join(BK, 'tam')
OUT = os.path.join(BK, 'moi-nhat')
STATE = os.path.join(DATA, 'sao-luu-state.json')
PART = 18 * 1024 * 1024
KEEP = 21      # 3 lần/ngày × 7 ngày
SUBDIRS = ['todo-inbox', 'hoi-hang-doi', 'hoi-tra-loi', 'hoi-yeu-cau']
CODE = ['src', 'scripts', 'test', '.git', 'package.json', 'package-lock.json', 'tsconfig.json', 'eslint.config.js',
        '.gitignore', '.gitattributes']


def env(key):
    with open(os.path.join(ROOT, '.env'), 'r', encoding='utf-8') as fh:
        for line in fh:
            line = line.strip()
            if line.startswith(key + '='):
                return line.split('=', 1)[1].strip().strip('"').strip("'")
    return ''


def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for b in iter(lambda: fh.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()


def curl(method, forms, token):
    """Gọi Bot API bằng curl, cấu hình qua stdin để token không lộ trong danh sách tiến trình."""
    cfg = ['url = "https://api.telegram.org/bot%s/%s"' % (token, method), 'silent', 'show-error', 'max-time = 600']
    for k, v, is_file in forms:
        v = str(v).replace('\\', '\\\\').replace('"', '\\"')
        cfg.append(('form = "%s=@%s"' if is_file else 'form-string = "%s=%s"') % (k, v))
    r = subprocess.run(['curl', '-K', '-'], input='\n'.join(cfg) + '\n', capture_output=True, text=True)
    try:
        return json.loads(r.stdout)
    except Exception:
        return {'ok': False, 'description': 'curl: %s' % (r.stderr.strip()[:120] or 'khong co phan hoi')}


def build():
    shutil.rmtree(STAGE, ignore_errors=True)
    os.makedirs(os.path.join(STAGE, 'data'))
    os.makedirs(os.path.join(STAGE, 'code'))
    # 1) Kho tin: chụp bằng API backup của SQLite — an toàn khi bot đang ghi
    src = sqlite3.connect('file:%s?mode=ro' % os.path.join(DATA, 'messages.db'), uri=True)
    dst = sqlite3.connect(os.path.join(STAGE, 'data', 'messages.db'))
    src.backup(dst)
    n = dst.execute('select count(*) from quote').fetchone()[0]
    ok = dst.execute('PRAGMA integrity_check').fetchone()[0]
    dst.close()
    src.close()
    if ok != 'ok':
        raise RuntimeError('ban chup messages.db khong toan ven: %s' % ok)
    # 2) File json/jsonl ở gốc data/ (bỏ bản .bak/.tmp và chính file trạng thái sao lưu)
    for p in glob.glob(os.path.join(DATA, '*.json')) + glob.glob(os.path.join(DATA, '*.jsonl')):
        shutil.copy2(p, os.path.join(STAGE, 'data', os.path.basename(p)))
    for d in SUBDIRS:
        if os.path.isdir(os.path.join(DATA, d)):
            shutil.copytree(os.path.join(DATA, d), os.path.join(STAGE, 'data', d))
    # 3) Mã nguồn
    for c in CODE + [os.path.basename(p) for p in glob.glob(os.path.join(ROOT, '*.md'))]:
        s = os.path.join(ROOT, c)
        if os.path.isdir(s):
            shutil.copytree(s, os.path.join(STAGE, 'code', c), ignore=shutil.ignore_patterns('__pycache__'))
        elif os.path.isfile(s):
            shutil.copy2(s, os.path.join(STAGE, 'code', c))
    # Phiên bản mã nguồn (mã commit)
    try:
        ver = subprocess.run(['git', '-C', ROOT, 'rev-parse', '--short', 'HEAD'], capture_output=True, text=True).stdout.strip()
        ban = subprocess.run(['git', '-C', ROOT, 'status', '--porcelain', '--', 'src', 'scripts', 'test'], capture_output=True, text=True).stdout.strip()
        if ver and ban:
            ver += '+chua-commit'
    except Exception:
        ver = ''
    with open(os.path.join(STAGE, 'code', 'PHIEN-BAN.txt'), 'w', encoding='utf-8') as fh:
        fh.write((ver or 'khong-ro') + '\n')
    stamp = time.strftime('%Y%m%d-%H%M')
    with open(os.path.join(STAGE, 'THONG-TIN.txt'), 'w', encoding='utf-8') as fh:
        fh.write('Sao luu zalo-tg tu VPS luc %s\nSo tin trong kho: %d\n' % (time.strftime('%d/%m/%Y %H:%M:%S'), n))
    shutil.rmtree(OUT, ignore_errors=True)
    os.makedirs(OUT)
    arc = os.path.join(OUT, 'zalo-tg-%s.tar.gz' % stamp)
    subprocess.run(['tar', '-czf', arc, '-C', STAGE, 'data', 'code', 'THONG-TIN.txt'], check=True)
    shutil.rmtree(STAGE, ignore_errors=True)
    total_sha, size = sha(arc), os.path.getsize(arc)
    parts = []
    with open(arc, 'rb') as fh:
        i = 0
        while True:
            b = fh.read(PART)
            if not b:
                break
            i += 1
            pp = '%s.p%02d' % (arc, i)
            with open(pp, 'wb') as out:
                out.write(b)
            parts.append(pp)
    os.remove(arc)
    info = {'date': time.strftime('%Y-%m-%dT%H:%M:%S'), 'stamp': stamp, 'bytes': size, 'sha256': total_sha, 'messages': n,
            'parts': [{'name': os.path.basename(p), 'bytes': os.path.getsize(p), 'sha256': sha(p)} for p in parts]}
    with open(os.path.join(OUT, 'thong-tin.json'), 'w', encoding='utf-8') as fh:
        json.dump(info, fh, indent=1)
    return info, parts


def main():
    send = '--khong-gui' not in sys.argv
    info, parts = build()
    print('Da tao ban sao luu %s: %.1f MB, %d phan, %d tin' % (info['stamp'], info['bytes'] / 1e6, len(parts), info['messages']))
    if not send:
        print('THU-MUC=%s' % OUT)
        return
    token, ch = env('TG_TOKEN'), env('TG_STORAGE_CHAT_ID')
    if not token or not ch:
        raise RuntimeError('thieu TG_TOKEN / TG_STORAGE_CHAT_ID')
    sent = []
    for i, (p, meta) in enumerate(zip(parts, info['parts']), 1):
        cap = 'Sao luu zalo-tg %s - phan %d/%d - %s' % (time.strftime('%d/%m/%Y %H:%M'), i, len(parts), 'DUNG XOA (tu xoa sau 7 ngay)')
        r = curl('sendDocument', [('chat_id', ch, False), ('caption', cap, False), ('disable_notification', 'true', False),
                                  ('document', p, True)], token)
        if not r.get('ok'):
            for m in sent:      # gửi dở dang → gỡ các phần đã gửi, giữ nguyên bản cũ
                curl('deleteMessage', [('chat_id', ch, False), ('message_id', m['message_id'], False)], token)
            raise RuntimeError('gui phan %d that bai: %s' % (i, str(r.get('description'))[:150]))
        meta['message_id'] = r['result']['message_id']
        meta['file_id'] = r['result']['document']['file_id']
        sent.append(meta)
    try:
        st = json.load(open(STATE, encoding='utf-8'))
    except Exception:
        st = {'history': []}
    st['history'].append(info)
    old, st['history'] = st['history'][:-KEEP], st['history'][-KEEP:]
    for o in old:
        for p in o.get('parts', []):
            if p.get('message_id'):
                curl('deleteMessage', [('chat_id', ch, False), ('message_id', p['message_id'], False)], token)
    tmp = STATE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as fh:
        json.dump(st, fh, indent=1)
    os.replace(tmp, STATE)
    os.chmod(STATE, 0o644)
    print('Da gui %d phan len kenh kho. Dang giu %d ban, da xoa %d ban cu.' % (len(sent), len(st['history']), len(old)))


if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        msg = 'Sao lưu đêm KHÔNG thành công: %s' % str(e)[:300]
        print('LOI: ' + msg)
        if '--khong-gui' not in sys.argv:
            subprocess.run([sys.executable, os.path.join(ROOT, 'scripts', 'bao-chu.py')], input=msg, text=True)
        sys.exit(1)
