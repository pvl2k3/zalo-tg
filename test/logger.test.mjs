/**
 * Test che token trong log: link tải file Telegram có chứa token bot.
 * Chạy: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const L = await import(pathToFileURL(path.resolve(HERE, '..', 'dist', 'utils', 'logger.js')).href);
const TOKEN = '1234567890:AAExampleTokenExampleTokenExample12345';

test('che token trong link tải file Telegram', () => {
  const s = L.redactSecrets(`[Media] Tải lỗi — thử lại: https://api.telegram.org/file/bot${TOKEN}/photos/file_1.jpg`);
  assert.ok(!s.includes(TOKEN));
  assert.ok(s.includes('/file/bot<token-da-che>/photos/file_1.jpg'));
});

test('che token đứng trơ trọi, che được nhiều lần trong một dòng', () => {
  const s = L.redactSecrets(`a ${TOKEN} b bot${TOKEN}`);
  assert.equal(s, 'a <token-da-che> b bot<token-da-che>');
});

test('không đụng vào chữ thường: giờ phút, id Zalo, id nhóm', () => {
  const s = '19:04:59 zaloId=9000000000000000001 nhóm -1001234567890 file 12:34';
  assert.equal(L.redactSecrets(s), s);
});
