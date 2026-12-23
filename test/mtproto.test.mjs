/**
 * Test cho telegram/mtproto.ts — phần chạy được mà không cần tài khoản thật.
 *
 * Chạy: npm test
 *
 * Test ở đây sinh ra TỪ MỘT LỖI THẬT: hàm in tiến độ viết `done * 100n` nên khi
 * thư viện truyền Number vào là nổ "Cannot mix BigInt and other types". Vì hàm
 * này chạy TRONG lúc truyền file, lỗi đó làm rớt toàn bộ file 828 MB.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MT = pathToFileURL(path.resolve(HERE, '..', 'dist', 'telegram', 'mtproto.js')).href;

// config.ts bắt buộc có hai biến này. Đặt giá trị giả để chạy thử được trên máy chưa có .env
process.env.TG_TOKEN ??= '1:thu';
process.env.TG_GROUP_ID ??= '-1001';

const M = await import(MT);

/** Gom các dòng console.log lại để kiểm tra, và bắt lỗi nếu hàm ném ra. */
function capture(fn) {
  const orig = console.log;
  const lines = [];
  console.log = (...a) => lines.push(a.join(' '));
  try { fn(); } finally { console.log = orig; }
  return lines;
}

test('in tiến độ: nhận BigInt (kiểu thư viện hay dùng)', () => {
  const p = M.makeProgressLogger('Tải lên');
  const lines = capture(() => {
    p(0n, 100n); p(50n, 100n); p(100n, 100n);
  });
  assert.ok(lines.length >= 2, `phải in ít nhất 2 mốc, thực tế ${lines.length}`);
  assert.ok(lines.some(l => l.includes('50%')), lines.join(' | '));
});

test('in tiến độ: nhận Number — chính là ca làm rớt file 828 MB', () => {
  const p = M.makeProgressLogger('Tải xuống');
  // Trước khi sửa, dòng này ném TypeError và giết luôn việc tải file
  const lines = capture(() => {
    for (let i = 0; i <= 100; i += 10) p(i, 100);
  });
  assert.ok(lines.some(l => l.includes('100%')), lines.join(' | '));
});

test('in tiến độ: trộn BigInt với Number cũng không được ném lỗi', () => {
  const p = M.makeProgressLogger('Trộn');
  assert.doesNotThrow(() => capture(() => { p(50n, 100); p(60, 100n); }));
});

test('in tiến độ: dữ liệu rác không làm sập việc truyền file', () => {
  const p = M.makeProgressLogger('Rác');
  assert.doesNotThrow(() => capture(() => {
    p(undefined, undefined); p(null, 0); p('a', 'b'); p(10, 0); p({}, []);
  }));
});

test('in tiến độ: chỉ in mỗi 10% để log không bị ngập', () => {
  const p = M.makeProgressLogger('Nhịp');
  const lines = capture(() => {
    for (let i = 0; i <= 1000; i++) p(i, 1000);   // 1001 lần gọi
  });
  assert.ok(lines.length <= 12, `phải gọn (<=12 dòng), thực tế ${lines.length}`);
});

// ── Chống vòng lặp file lớn ──────────────────────────────────────────────────
// File lớn từ Zalo được bot đăng lên Telegram bằng tài
// khoản cá nhân → bot đọc lại chính tin đó → gửi ngược về Zalo → nhân đôi.

test('tin do bot tự đăng (biết message_id) phải bị bỏ qua', () => {
  M.markSelfPosted(1001);
  assert.equal(M.isOurOwnTelegramPost({ message_id: 1001 }), true);
});

test('tin của người dùng thật KHÔNG được bỏ qua', () => {
  assert.equal(M.isOurOwnTelegramPost({ message_id: 999999 }), false);
  assert.equal(
    M.isOurOwnTelegramPost({ message_id: 999998, document: { file_name: 'nguoi-dung-gui.pdf', file_size: 123 } }),
    false,
    'người dùng tự gửi file từ Telegram sang Zalo vẫn phải chạy bình thường',
  );
});

test('tin không có gì để nhận diện thì coi như của người dùng', () => {
  assert.equal(M.isOurOwnTelegramPost({}), false);
  assert.equal(M.isOurOwnTelegramPost({ message_id: 12345, text: 'xin chào' }), false);
});

test('markSelfPosted bỏ qua id không hợp lệ, không ném lỗi', () => {
  assert.doesNotThrow(() => {
    M.markSelfPosted(0); M.markSelfPosted(-5); M.markSelfPosted(NaN);
  });
  assert.equal(M.isOurOwnTelegramPost({ message_id: 0 }), false);
});

test('chưa cấu hình thì tự tắt và nói rõ lý do, không ném lỗi', async () => {
  // Test chạy khi .env chưa có TG_SESSION → phải báo "chưa cấu hình".
  // Máy đã cấu hình rồi thì bỏ qua, vì lúc đó lý do hợp lệ là null.
  const configured = M.isBigFileConfigured();
  const reason = M.bigFileDisabledReason();
  if (!configured) {
    assert.match(String(reason), /chưa cấu hình/i);
  } else {
    assert.ok(reason === null || typeof reason === 'string');
  }
});
