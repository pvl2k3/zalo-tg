/**
 * Test quyền gõ /login trong chat riêng với bot (src/telegram/quyen.ts): người lạ không được đụng phiên Zalo.
 * Chạy: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const Q = await import(pathToFileURL(path.resolve(HERE, '..', 'dist', 'telegram', 'quyen.js')).href);
const tra = (status) => async () => ({ status });

test('chủ nhóm và quản trị viên được phép', async () => {
  assert.equal(await Q.coQuyen(tra('creator'), -1001, 5), true);
  assert.equal(await Q.coQuyen(tra('administrator'), -1001, 5), true);
});

test('thành viên thường, người ngoài nhóm, người bị đuổi: không được', async () => {
  for (const s of ['member', 'restricted', 'left', 'kicked', '']) assert.equal(await Q.coQuyen(tra(s), -1001, 5), false, s);
});

test('không rõ người gõ, hoặc Telegram báo lỗi: không được', async () => {
  assert.equal(await Q.coQuyen(tra('creator'), -1001, undefined), false);
  assert.equal(await Q.coQuyen(async () => { throw new Error('user not found'); }, -1001, 5), false);
});

test('hỏi đúng nhóm cầu nối và đúng người', async () => {
  const goi = [];
  await Q.coQuyen(async (...a) => { goi.push(a); return { status: 'member' }; }, -1001, 5);
  assert.deepEqual(goi, [[-1001, 5]]);
});

test('/login trong chat riêng phải qua bước kiểm quyền', () => {
  const ma = readFileSync(path.resolve(HERE, '..', 'src', 'telegram', 'handler.ts'), 'utf8');
  const khoi = ma.slice(ma.indexOf("tgBot.command('login'"), ma.indexOf('handleLoginCommand(ctx.chat.id'));
  assert.match(khoi, /isPrivate && !\(await coQuyen\(/);
});
