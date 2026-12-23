/**
 * Test thời gian chờ gửi file TG→Zalo — file lớn từng bị báo
 * "Send timeout (30s)" và file tạm bị xoá trong lúc zca-js còn cần.
 * Chạy: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const S = await import(pathToFileURL(path.resolve(HERE, '..', 'dist', 'utils', 'send-timeout.js')).href);
const MB = 1024 * 1024;

test('mốc chờ theo cỡ file', () => {
  assert.equal(S.sendTimeoutForSize(undefined), 60_000);
  assert.equal(S.sendTimeoutForSize(0), 60_000);
  assert.equal(S.sendTimeoutForSize(0.5 * MB), 61_000);
  // file 80 MB → 220 giây
  const t = S.sendTimeoutForSize(80 * MB);
  assert.ok(t === 220_000, String(t));
  assert.equal(S.sendTimeoutForSize(2048 * MB), 15 * 60_000);
});

test('raceWithTimeout: xong trước mốc → trả kết quả', async () => {
  assert.equal(await S.raceWithTimeout(Promise.resolve(7), 50), 7);
});

test('raceWithTimeout: quá mốc → SendTimeoutError, lỗi gốc vẫn giữ nguyên', async () => {
  await assert.rejects(S.raceWithTimeout(new Promise(() => {}), 20), (e) => e instanceof S.SendTimeoutError && e.ms === 20);
  const boom = Object.assign(new Error('x'), { code: 114 });
  await assert.rejects(S.raceWithTimeout(Promise.reject(boom), 1000), (e) => e === boom);
});

test('watchLateSend: xác nhận muộn → onDone + cleanup, không gọi onGiveUp', async () => {
  const calls = [];
  const p = new Promise((r) => setTimeout(() => r('ok'), 20));
  await S.watchLateSend(p, 1000, {
    onDone: (v) => calls.push('done:' + v),
    onFail: () => calls.push('fail'),
    onGiveUp: () => calls.push('giveup'),
    cleanup: () => calls.push('cleanup'),
  });
  assert.deepEqual(calls, ['done:ok', 'cleanup']);
});

test('watchLateSend: lỗi muộn → onFail + cleanup', async () => {
  const calls = [];
  const p = new Promise((_, j) => setTimeout(() => j(new Error('hỏng')), 10));
  await S.watchLateSend(p, 1000, {
    onDone: () => calls.push('done'),
    onFail: (e) => calls.push('fail:' + e.message),
    onGiveUp: () => calls.push('giveup'),
    cleanup: () => calls.push('cleanup'),
  });
  assert.deepEqual(calls, ['fail:hỏng', 'cleanup']);
});

test('watchLateSend: im mãi → onGiveUp + cleanup đúng một lần', async () => {
  const calls = [];
  let late;
  const p = new Promise((r) => { late = r; });
  await S.watchLateSend(p, 20, {
    onDone: () => calls.push('done'),
    onFail: () => calls.push('fail'),
    onGiveUp: () => calls.push('giveup'),
    cleanup: () => calls.push('cleanup'),
  });
  late('muộn quá');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ['giveup', 'cleanup']);
});
