/**
 * Test cho lệnh /tinhtrang (src/todo/dieu-khien.ts) — phần hàm thuần dựng nội dung trả lời.
 * Dùng thư mục dữ liệu tạm, KHÔNG đụng data/ thật.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DATA_DIR = mkdtempSync(path.join(tmpdir(), 'zalo-dk-test-'));
process.env.TG_TOKEN = '0:test';
process.env.TG_GROUP_ID = '-1001234567890';
process.env.DATA_DIR = DATA_DIR;
process.env.ZALO_CREDENTIALS_PATH = path.join(DATA_DIR, 'creds.json');
process.env.HOI_QUET_GIO = '7-18';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = await import(pathToFileURL(path.resolve(HERE, '..', 'dist', 'todo', 'dieu-khien.js')).href);

const vn = (h, m) => Date.UTC(2026, 10, 28, h - 7, m);     // giờ VN ngày 28/11/2026
const base = {
  now: vn(8, 30), bootAt: vn(8, 17), host: 'vps-test', platform: 'linux', sessionOk: true,
  lastScanTs: vn(7, 51), pendingHoi: 0,
  listener: { connected: true, connectedAt: vn(8, 17), downSince: null, attempt: 0, lastCloseCode: null, lastCloseAt: null, lastMessageAt: vn(8, 29) },
};

test('đang nối bình thường', () => {
  const s = D.statusText(base);
  assert.match(s, /VPS Linux/);
  assert.match(s, /Chạy liên tục: 13 phút \(từ 08:17 28\/11\)/);
  assert.match(s, /Nghe tin Zalo: 🟢 đang nối \(từ 08:17 28\/11\)/);
  assert.match(s, /Tin Zalo gần nhất: 08:29 28\/11 \(1 phút trước\)/);
  assert.match(s, /gần nhất 07:51 28\/11 · kế tiếp ~08:50/);
  assert.doesNotMatch(s, /Lần đứt gần nhất/);
});

test('đang đứt → nói rõ đứt từ lúc nào, mã gì, đã thử mấy lần', () => {
  const s = D.statusText({ ...base, now: vn(7, 45), listener: { ...base.listener, connected: false, downSince: vn(7, 29), attempt: 6, lastCloseCode: 1006, lastCloseAt: vn(7, 41) } });
  assert.match(s, /🔴 ĐỨT từ 07:29 28\/11 \(mã 1006 — rớt mạng/);
  assert.match(s, /đã thử 6 lần/);
});

test('từng đứt rồi tự nối lại → có dòng "Lần đứt gần nhất"', () => {
  const s = D.statusText({ ...base, listener: { ...base.listener, lastCloseCode: 3000, lastCloseAt: vn(8, 20) } });
  assert.match(s, /Lần đứt gần nhất: 08:20 28\/11 \(mã 3000/);
});

test('phiên hỏng → nhắc /login; tên máy được escape HTML', () => {
  const s = D.statusText({ ...base, sessionOk: false, host: 'a<b>' });
  assert.match(s, /🔴 hỏng — gửi \/login/);
  assert.match(s, /a&lt;b&gt;/);
});

test('khoảng thời gian', () => {
  assert.equal(D.duration(20_000), 'dưới 1 phút');
  assert.equal(D.duration(45 * 60_000), '45 phút');
  assert.equal(D.duration(135 * 60_000), '2 giờ 15 phút');
  assert.equal(D.duration(50 * 3600_000), '2 ngày 2 giờ');
});
