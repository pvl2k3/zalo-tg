#!/usr/bin/env node
/**
 * TRA CỨU KHO TIN ZALO — cho Claude Code dùng (qua scripts/cc). Không tốn API.
 *
 * Dùng chung code tìm kiếm với lệnh /hoi của bot (dist/hoi/corpus.js) — phải build bot (`npm run build`) sau khi sửa src/hoi/.
 *
 * Chạy 1 lệnh:
 *   node scripts/hoi.mjs tim_tin '{"hoac":["co giam","con thu"],"tu_khoa":["25"]}'
 * Chạy nhiều lệnh một lần (nhanh hơn — chỉ nạp kho 1 lần), đưa mảng JSON vào stdin:
 *   node scripts/hoi.mjs <<'JSON'
 *   [["tim_hoi_thoai",{"ten":"vat tu abc"}], ["tim_tin",{"tu_khoa":["vat tu abc"]}]]
 *   JSON
 *
 * Lệnh: thong_ke · tim_tin · tim_hoi_thoai · doc_hoi_thoai · thanh_vien_nhom · lay_lich_su_nhom · xem_anh
 *   (tham số giống hệt công cụ trong src/hoi/agent.ts)
 *   lay_lich_su_nhom: nhờ BOT đang chạy hỏi Zalo (bot tắt → báo lỗi sau 90 giây)
 *   xem_anh {"tin": "<mã>"}: lưu ảnh ra data/hoi-anh-tam/ và in đường dẫn để mở xem
 *
 * Chỉ ĐỌC dữ liệu (chép messages.db ra thư mục tạm rồi đọc). Ghi duy nhất: data/hoi-luu-tru.jsonl (lưu vĩnh viễn
 * tin chỉ có ở file tạm), data/hoi-yeu-cau/ (yêu cầu cho bot), data/hoi-anh-tam/ (ảnh tạm).
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT);                       // để dotenv đọc .env của bot
process.env.HOI_MAX_HITS ??= '1000';
process.removeAllListeners('warning');

const corpusJs = path.join(ROOT, 'dist', 'hoi', 'corpus.js');
if (!existsSync(corpusJs)) { console.log('LỖI: chưa build bot (thiếu dist/hoi/corpus.js) — chạy npm run build'); process.exit(2); }

// Chép DB + WAL ra thư mục tạm: đọc thẳng file đang được bot ghi hay lỗi "disk I/O error"
const tmp = mkdtempSync(path.join(os.tmpdir(), 'hoi-db-'));
for (const ext of ['', '-wal']) {
  const src = path.join(ROOT, 'data', `messages.db${ext}`);
  if (existsSync(src)) copyFileSync(src, path.join(tmp, `messages.db${ext}`));
}
process.env.HOI_DB_FILE = path.join(tmp, 'messages.db');

const K = await import(pathToFileURL(corpusJs).href);
const DATA = path.join(ROOT, 'data');

async function run(cmd, a = {}) {
  switch (cmd) {
    case 'thong_ke': return K.stats();
    case 'tim_tin': return K.searchMessages(a);
    case 'tim_hoi_thoai': return K.findConversations(a);
    case 'doc_hoi_thoai': return K.readConversation(a);
    case 'thanh_vien_nhom': return K.groupMembers(a);
    case 'xem_anh': {
      const r = await K.getImage(String(a.tin ?? ''));
      if (typeof r === 'string') return r;
      const dir = path.join(DATA, 'hoi-anh-tam');
      mkdirSync(dir, { recursive: true });
      const name = `${String(a.tin).replace(/[^\w-]/g, '_')}.${r.media.split('/')[1].replace('jpeg', 'jpg')}`;
      writeFileSync(path.join(dir, name), Buffer.from(r.data, 'base64'));
      return `ẢNH: data/hoi-anh-tam/${name}  (xem bằng Read với đúng đường dẫn này)`;
    }
    case 'lay_lich_su_nhom': {
      const dir = path.join(DATA, 'hoi-yeu-cau');
      mkdirSync(dir, { recursive: true });
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(a), 'utf8');
      const res = path.join(dir, `${id}.ket-qua.txt`);
      for (let i = 0; i < 90; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        if (existsSync(res)) { const t = readFileSync(res, 'utf8'); await K.refresh(); return t; }
      }
      return 'LỖI: bot không trả lời sau 90 giây (bot tắt, hoặc chưa chạy bản có /hoi — build rồi khởi động lại bot). Yêu cầu vẫn nằm chờ, bot bật lại sẽ làm.';
    }
    default: return `Không có lệnh "${cmd}"`;
  }
}

try {
  await K.refresh();
  let jobs;
  if (process.argv[2]) jobs = [[process.argv[2], process.argv[3] ? JSON.parse(process.argv[3]) : {}]];
  else jobs = JSON.parse(readFileSync(0, 'utf8') || '[]');
  for (const [cmd, a] of jobs) {
    console.log(`\n===== ${cmd} ${JSON.stringify(a ?? {})} =====`);
    console.log(await run(cmd, a ?? {}));
  }
} catch (err) {
  console.log(`LỖI: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
