/**
 * Test cho phần lưu ảnh/ghi âm của nhắc việc (src/todo/media.ts) — hàm thuần + dọn dẹp.
 * Chạy: npm test. Dùng thư mục dữ liệu tạm, KHÔNG đụng data/ thật, KHÔNG gọi mạng.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DATA_DIR = mkdtempSync(path.join(tmpdir(), 'zalo-media-test-'));
process.env.TG_TOKEN = '0:test';
process.env.TG_GROUP_ID = '-1001234567890';
process.env.DATA_DIR = DATA_DIR;
process.env.ZALO_CREDENTIALS_PATH = path.join(DATA_DIR, 'creds.json');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const M = await import(pathToFileURL(path.resolve(HERE, '..', 'dist', 'todo', 'media.js')).href);

test('extractUrl: ảnh lấy href, bỏ qua bản hd; ghi âm lấy href', () => {
  const photo = { href: 'https://photo-stal-1.zdn.vn/a.jpg', thumb: 'https://photo-stal-1.zdn.vn/t.jpg', params: '{"hd":"https://x/hd.jpg"}' };
  assert.equal(M.extractUrl('chat.photo', photo), 'https://photo-stal-1.zdn.vn/a.jpg');
  assert.equal(M.extractUrl('chat.photo', JSON.stringify(photo)), 'https://photo-stal-1.zdn.vn/a.jpg');
  assert.equal(M.extractUrl('chat.voice', { href: 'https://f2-voice-aac-dl.zdn.vn/v.aac' }), 'https://f2-voice-aac-dl.zdn.vn/v.aac');
});

test('extractUrl: ảnh thiếu href thì dùng thumb; ghi âm thiếu href thì không có', () => {
  assert.equal(M.extractUrl('chat.photo', { thumb: 'https://t/x.jpg' }), 'https://t/x.jpg');
  assert.equal(M.extractUrl('chat.voice', { thumb: 'https://t/x.jpg' }), undefined);
});

test('extractUrl: loại tin khác / nội dung rác / link không phải http → undefined', () => {
  assert.equal(M.extractUrl('webchat', 'xin chào'), undefined);
  assert.equal(M.extractUrl('share.file', { href: 'https://f/x.pdf' }), undefined);
  assert.equal(M.extractUrl('chat.photo', 'không phải json'), undefined);
  assert.equal(M.extractUrl('chat.photo', null), undefined);
  assert.equal(M.extractUrl('chat.photo', { href: 'javascript:alert(1)' }), undefined);
  assert.equal(M.extractUrl('chat.photo', { href: 'file:///c:/x.jpg' }), undefined);
});

test('fileBase: giữ chữ số, đổi ký tự lạ thành _ (không thoát ra khỏi thư mục media)', () => {
  assert.equal(M.fileBase('8000000000003'), '8000000000003');
  assert.equal(M.fileBase('../../x\\y'), '_x_y');
  assert.ok(M.fileBase('1'.repeat(200)).length <= 80);
});

test('captureMedia: tin không phải ảnh/ghi âm hoặc thiếu link thì không làm gì, không ném lỗi', () => {
  assert.doesNotThrow(() => M.captureMedia({ msgId: '1', msgType: 'webchat', content: 'chào' }));
  assert.doesNotThrow(() => M.captureMedia({ msgId: '0', msgType: 'chat.photo', content: { href: 'https://x/y.jpg' } }));
  assert.doesNotThrow(() => M.captureMedia({ msgId: '2', msgType: 'chat.photo', content: undefined }));
  assert.equal(existsSync(M.MEDIA_DIR), false, 'không tạo thư mục khi chưa có gì để tải');
});

test('cleanupMedia: xoá file Zalo quá 7 ngày, giữ file mới và file chủ tự gửi (60 ngày)', () => {
  mkdirSync(M.MEDIA_DIR, { recursive: true });
  const old = (name, days) => {
    const p = path.join(M.MEDIA_DIR, name);
    writeFileSync(p, 'x');
    const t = new Date(Date.now() - days * 24 * 3600 * 1000);
    utimesSync(p, t, t);
    return p;
  };
  const oldZalo = old('111.jpg', 9);
  const oldTxt = old('111.txt', 9);
  const freshZalo = old('222.jpg', 1);
  const manualOld = old('tay-5.jpg', 30);
  const manualVeryOld = old('tay-6.jpg', 70);
  const n = M.cleanupMedia();
  assert.equal(n, 3);
  assert.equal(existsSync(oldZalo), false);
  assert.equal(existsSync(oldTxt), false);
  assert.equal(existsSync(manualVeryOld), false);
  assert.equal(existsSync(freshZalo), true);
  assert.equal(existsSync(manualOld), true);
});

test('findMediaFile: tìm theo msgId, bỏ qua .txt và .part', () => {
  mkdirSync(M.MEDIA_DIR, { recursive: true });
  writeFileSync(path.join(M.MEDIA_DIR, '333.txt'), 'x');
  writeFileSync(path.join(M.MEDIA_DIR, '333.jpg.part'), 'x');
  assert.equal(M.findMediaFile('333'), undefined);
  writeFileSync(path.join(M.MEDIA_DIR, '333.jpg'), 'x');
  assert.equal(M.findMediaFile('333'), '333.jpg');
});
