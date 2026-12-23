/**
 * Test cho giờ hẹn trả lời /hoi (src/hoi/lich.ts). Cron chỉ quét 07:50–18:50.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const L = await import(pathToFileURL(path.resolve(HERE, '..', 'dist', 'hoi', 'lich.js')).href);

/** epoch ms của giờ VN hh:mm ngày 27/11/2026 */
const vn = (h, m) => Date.UTC(2026, 10, 27, h - 7, m);

test('trong giờ quét → lượt xx:50 gần nhất', () => {
  assert.equal(L.nextRunLabel(vn(8, 10), '7-18'), '08:50');
  assert.equal(L.nextRunLabel(vn(18, 30), '7-18'), '18:50');
  assert.equal(L.nextRunLabel(vn(18, 47), '7-18'), '18:50');
  assert.equal(L.nextRunLabel(vn(7, 48), '7-18'), '08:50');     // sát phút 50 → tính lượt sau
});

test('hỏi lúc 20:04 → 07:50 sáng mai, không phải 20:50', () => {
  assert.equal(L.nextRunLabel(vn(20, 4), '7-18'), '07:50 sáng mai');
  assert.equal(L.nextRunLabel(vn(18, 49), '7-18'), '07:50 sáng mai');   // lượt 18:50 không kịp
  assert.equal(L.nextRunLabel(vn(23, 55), '7-18'), '07:50 sáng mai');
});

test('sau nửa đêm, trước giờ quét đầu → 07:50 sáng nay', () => {
  assert.equal(L.nextRunLabel(vn(0, 5), '7-18'), '07:50 sáng nay');
  assert.equal(L.nextRunLabel(vn(6, 30), '7-18'), '07:50 sáng nay');
  assert.equal(L.nextRunLabel(vn(6, 50), '7-18'), '07:50');
});

test('đổi khoảng giờ bằng HOI_QUET_GIO; giá trị sai thì về mặc định 7-18', () => {
  assert.equal(L.nextRunLabel(vn(20, 4), '7-21'), '20:50');
  assert.deepEqual(L.scanHours('6-22'), { first: 6, last: 22 });
  assert.deepEqual(L.scanHours('linh tinh'), { first: 7, last: 18 });
  assert.deepEqual(L.scanHours('20-5'), { first: 7, last: 18 });
  assert.deepEqual(L.scanHours('7-30'), { first: 7, last: 18 });
});
