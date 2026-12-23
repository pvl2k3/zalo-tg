/**
 * Test cho phần lấy bù tin Zalo lúc bot tắt (src/todo/backfill.ts) — phần hàm thuần.
 * Chạy: npm test. Dùng thư mục dữ liệu tạm, KHÔNG đụng data/ thật.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DATA_DIR = mkdtempSync(path.join(tmpdir(), 'zalo-bf-test-'));
process.env.TG_TOKEN = '0:test';
process.env.TG_GROUP_ID = '-1001234567890';
process.env.DATA_DIR = DATA_DIR;
process.env.ZALO_CREDENTIALS_PATH = path.join(DATA_DIR, 'creds.json');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const B = await import(pathToFileURL(path.resolve(HERE, '..', 'dist', 'todo', 'backfill.js')).href);

const MIN = 60_000, H = 60 * MIN;
const NOW = Date.UTC(2026, 8, 30, 1, 0);   // 08:00 sáng 30/09 giờ VN

test('tắt máy 19h tối qua, 8h sáng nay bật → lấy bù từ 18h45 (lùi 15 phút) tới 8h', () => {
  const lastAlive = NOW - 13 * H;           // 19:00 hôm trước
  assert.deepEqual(B.computeGap(lastAlive, NOW), { from: lastAlive - 15 * MIN, to: NOW });
});

test('khởi động lại nhanh (< 3 phút) → không lấy bù', () => {
  assert.equal(B.computeGap(NOW - 20_000, NOW), null) // [VA01];
});

test('lần đầu chưa có mốc → lấy bù 16 giờ', () => {
  assert.deepEqual(B.computeGap(null, NOW), { from: NOW - 16 * H, to: NOW });
});

test('tắt quá 10 ngày → chỉ lùi tối đa 10 ngày', () => {
  assert.equal(B.computeGap(NOW - 20 * 24 * H, NOW).from, NOW - 10 * 24 * H);
});

test('đổi tin zca-js thành dòng ghi: chat riêng, nhóm, tin tự gửi', () => {
  const dm = B.toRecord({ type: 0, threadId: 'u9', isSelf: false,
    data: { msgId: '123', ts: '1790700000000', uidFrom: 'u9', dName: 'Bình', msgType: 'webchat', content: 'gửi BOQ' } }, 'ws', 5);
  assert.equal(dm.zaloId, 'u9'); assert.equal(dm.type, 0); assert.equal(dm.ts, 1790700000000);
  assert.equal(dm.dName, 'Bình'); assert.equal(dm.savedAt, 5);

  const grp = B.toRecord({ type: 1, threadId: 'g1', isSelf: true,
    data: { msgId: '124', ts: 1790700000001, uidFrom: 'me', idTo: 'g1', msgType: 'webchat', content: 'dạ' } }, 'rest', 6);
  assert.equal(grp.type, 1); assert.equal(grp.zaloId, 'g1'); assert.equal(grp.isSelf, true); assert.equal(grp.via, 'rest');
});

test('tin hỏng (không msgId / msgId "0" / không giờ gửi) → bỏ', () => {
  assert.equal(B.toRecord({ type: 0, threadId: 'u', data: { msgId: '0', ts: 1 } }, 'ws', 1), null);
  assert.equal(B.toRecord({ type: 0, threadId: 'u', data: { ts: 1 } }, 'ws', 1), null);
  assert.equal(B.toRecord({ type: 0, threadId: 'u', data: { msgId: '5', ts: 'x' } }, 'ws', 1), null);
  assert.equal(B.toRecord(null, 'ws', 1), null);
});

test('toRecord: lưu tin được reply — biết "file này" là file nào', () => {
  const r = B.toRecord({ type: 1, threadId: 'g1', isSelf: false, data: {
    msgId: '9', ts: '1000', uidFrom: 'u1', msgType: 'webchat', content: 'gửi lại file này nhé',
    quote: { ownerId: 'u2', cliMsgId: 1, globalMsgId: 777, cliMsgType: 46, ts: 900, msg: '',
             attach: JSON.stringify({ title: 'tai-lieu-mau.pdf' }), fromD: 'Nguyễn Văn An', ttl: 0 } } }, 'live', 5);
  assert.deepEqual(r.reply, { uid: 'u2', name: 'Nguyễn Văn An', title: 'tai-lieu-mau.pdf', msgId: '777', ts: 900 });
  const n = B.toRecord({ type: 0, threadId: 'u9', isSelf: false, data: { msgId: '8', ts: '1000', uidFrom: 'u9', msgType: 'webchat', content: 'x' } }, 'live', 5);
  assert.equal('reply' in n, false);
  assert.equal(B.replyOf({ ownerId: 'u3', msg: 'ok em', attach: 'hỏng' }).msg, 'ok em');
  assert.equal(B.replyOf(null), undefined);
});
