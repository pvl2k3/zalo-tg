/**
 * Test chống lặp & chống dội — sinh ra từ những sự cố ĐÃ XẢY RA THẬT.
 *
 * Chạy: npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dist = (f) => pathToFileURL(path.resolve(HERE, '..', 'dist', f)).href;

const DATA_DIR = mkdtempSync(path.join(tmpdir(), 'zalo-antiloop-'));
process.env.TG_TOKEN = '0:test';
process.env.TG_GROUP_ID = '-1001234567890';
process.env.DATA_DIR = DATA_DIR;
process.env.ZALO_CREDENTIALS_PATH = path.join(DATA_DIR, 'c.json');

const S = await import(dist('store.js'));
const C = await import(dist('config.js'));

// ── Chống dội file Zalo ──────────────────────────────────────────────────────
// Gửi file lớn sang Zalo thì nhiều giây sau Zalo mới dội về.
// Cách chặn cũ (cờ 3 giây, dùng 1 lần) đã hết hạn nên file bị đưa ngược lên
// Telegram thành bản sao.

test('file vừa gửi sang Zalo → nhận ra tiếng dội theo TÊN', () => {
  S.sentMsgStore.markSentFile('g1', 'HOA_DON_MAU.pdf', 75000000);
  assert.equal(S.sentMsgStore.isEchoOfSentFile('g1', 'HOA_DON_MAU.pdf', 0), true);
});

test('nhận ra tiếng dội theo CỠ file dù tên bị Zalo đổi', () => {
  S.sentMsgStore.markSentFile('g2', 'bao-cao.pdf', 12345678);
  assert.equal(S.sentMsgStore.isEchoOfSentFile('g2', 'ten-hoan-toan-khac.pdf', 12345678), true);
});

test('tên chỉ khác khoảng trắng / gạch dưới vẫn khớp', () => {
  S.sentMsgStore.markSentFile('g3', 'HOA DON MAU DOT 3.pdf', 999);
  assert.equal(S.sentMsgStore.isEchoOfSentFile('g3', 'HOA_DON_MAU_DOT_3.pdf', 0), true);
});

test('KHÔNG nhầm sang hội thoại khác', () => {
  S.sentMsgStore.markSentFile('nhomA', 'chung-ten.pdf', 555);
  assert.equal(S.sentMsgStore.isEchoOfSentFile('nhomB', 'chung-ten.pdf', 555), false,
    'file cùng tên ở nhóm khác là file THẬT, không được nuốt');
});

test('file người dùng tự gửi trên Zalo KHÔNG bị nuốt', () => {
  assert.equal(S.sentMsgStore.isEchoOfSentFile('g1', 'file-nguoi-dung.pdf', 42), false);
  assert.equal(S.sentMsgStore.isEchoOfSentFile('g1', undefined, undefined), false);
});

// ── Chặn phát lại tin cũ sau khi khởi động lại ───────────────────────────────
// Telegram phát lại tin cũ sau khi bot khởi động lại, tin quá tuổi phải bị chặn.

test('ngưỡng tuổi tin có giá trị mặc định hợp lý', () => {
  const sec = C.config.telegram.maxMessageAgeSec;
  assert.ok(sec >= 60 && sec <= 3600, `ngưỡng ${sec}s phải nằm trong khoảng hợp lý`);
  assert.equal(sec, 300, 'mặc định 5 phút');
});

test('phép tính tuổi tin: tin 4 giờ trước phải bị chặn, tin vừa gửi thì không', () => {
  const now = Math.floor(Date.now() / 1000);
  const limit = C.config.telegram.maxMessageAgeSec;

  const ageOf = (unixTs) => now - unixTs;
  assert.ok(ageOf(now - 4 * 3600) > limit, 'tin 4 giờ tuổi PHẢI bị chặn');
  assert.ok(ageOf(now - 10) <= limit, 'tin vừa gửi 10 giây trước phải cho qua');
  assert.ok(ageOf(now - 60) <= limit, 'khởi động lại nhanh (1 phút) không được mất tin');
});

// ── Đăng file bằng tài khoản cá nhân phải TẮT theo mặc định ──────────────────
// Đây là chiều gây file nhân đôi + hiện như do chính chủ gửi. Test này chốt lại để về sau không ai bật lại do vô ý.

test('mặc định KHÔNG cho đăng file lên Telegram bằng tài khoản cá nhân', () => {
  assert.equal(C.config.mtproto.allowUpload, false,
    'TG_BIGFILE_UPLOAD phải mặc định tắt — đây là chiều từng gây nhân đôi file');
});

test('mặc định VẪN cho tải file lớn từ Telegram về Zalo', () => {
  assert.equal(C.config.mtproto.allowDownload, true,
    'chiều này an toàn (chỉ đọc tin có sẵn) và là chiều bot Telegram bó tay');
});

test('uploadBigFile bị chặn ngay, không đăng gì dù có bị gọi', async () => {
  const M = await import(dist('telegram/mtproto.js'));
  assert.equal(M.isBigFileUploadEnabled(), false);
  // Gọi trực tiếp: phải trả null NGAY, không thử kết nối, không ném lỗi
  const r = await M.uploadBigFile(-1001234567890, undefined, 'khong-ton-tai.bin', 'x');
  assert.equal(r, null, 'phải trả null thay vì đăng file');
});

test.after(() => rmSync(DATA_DIR, { recursive: true, force: true }));
