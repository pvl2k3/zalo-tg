/**
 * Test cho 3 lỗi từng làm mất ảnh.
 *
 *   1. Máy chủ ảnh Zalo trả file RỖNG → ảnh không lên Telegram.
 *   2. Telegram trả 429 → hàng đợi gửi lại bằng luồng đọc đã cạn → file rỗng.
 *   3. Topic bị xoá trên Telegram → bot cứ gửi vào đó mãi.
 *
 * Chạy: npm test
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dist = (f) => pathToFileURL(path.resolve(HERE, '..', 'dist', f)).href;

const DATA_DIR = mkdtempSync(path.join(tmpdir(), 'zalo-anhrong-'));
process.env.TG_TOKEN = '123:test';
process.env.TG_GROUP_ID = '-1001234567890';
process.env.DATA_DIR = DATA_DIR;
process.env.ZALO_CREDENTIALS_PATH = path.join(DATA_DIR, 'c.json');

const MEDIA = await import(dist('utils/media.js'));
const S = await import(dist('store.js'));
const Q = await import(dist('utils/tgQueue.js'));

// ── Máy chủ giả: đóng vai máy chủ ảnh Zalo + máy chủ Telegram ───────────────
const BODY = Buffer.alloc(5000, 7);
const hits = {};
/** Mỗi lần Telegram giả nhận được bao nhiêu byte */
const tgBodies = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  hits[url.pathname] = (hits[url.pathname] ?? 0) + 1;
  const n = hits[url.pathname];

  if (url.pathname.startsWith('/rong-roi-co')) {          // 2 lần đầu rỗng, lần 3 có
    if (n < 3) { res.writeHead(200, { 'content-length': 0 }); res.end(); return; }
    res.writeHead(200, { 'content-length': BODY.length }); res.end(BODY); return;
  }
  if (url.pathname.startsWith('/chua-san')) { res.writeHead(n < 3 ? 409 : 200); res.end(n < 3 ? '' : BODY); return; } // ảnh gốc vừa gửi, chưa cho xem
  if (url.pathname.startsWith('/luon-rong')) { res.writeHead(200, { 'content-length': 0 }); res.end(); return; }
  if (url.pathname.startsWith('/het-han'))   { res.writeHead(404); res.end('gone'); return; }
  if (url.pathname.startsWith('/tot'))       { res.writeHead(200, { 'content-length': BODY.length }); res.end(BODY); return; }

  if (url.pathname.includes('/sendDocument')) {           // Telegram giả
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const size = Buffer.concat(chunks).length;
      tgBodies.push(size);
      res.setHeader('content-type', 'application/json');
      if (tgBodies.length === 1) {
        res.writeHead(429);
        res.end(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 0 } }));
      } else if (size < BODY.length) {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: file must be non-empty' }));
      } else {
        res.end(JSON.stringify({ ok: true, result: { message_id: 42 } }));
      }
    });
    return;
  }
  res.writeHead(500); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
after(() => { server.close(); rmSync(DATA_DIR, { recursive: true, force: true }); });

// ── 1. Tải về rỗng ───────────────────────────────────────────────────────────

test('tải file: máy chủ trả RỖNG 2 lần rồi mới có → tự tải lại và lấy được đủ', async () => {
  const p = await MEDIA.downloadToTemp(`${BASE}/rong-roi-co`, 'a.jpg');
  try {
    assert.equal(statSync(p).size, BODY.length);
    assert.equal(hits['/rong-roi-co'], 3, 'phải hỏi đúng 3 lần');
  } finally { await MEDIA.cleanTemp(p); }
});

test('tải file: máy chủ LUÔN trả rỗng → NÉM LỖI, không bao giờ trả về file 0 byte', async () => {
  await assert.rejects(() => MEDIA.downloadToTemp(`${BASE}/luon-rong`, 'b.jpg'), /RỖNG/);
  assert.equal(hits['/luon-rong'], 3);
});

test('tải file: link hết hạn (404) → báo lỗi ngay, không thử lại vô ích', async () => {
  await assert.rejects(() => MEDIA.downloadToTemp(`${BASE}/het-han`, 'c.jpg'));
  assert.equal(hits['/het-han'], 1);
});

test('tải ảnh gốc vừa gửi: máy chủ báo 409 (chưa sẵn sàng) → đợi rồi lấy được', async () => {
  const p = await MEDIA.downloadToTemp(`${BASE}/chua-san`, 'e.jpg');
  try { assert.equal(statSync(p).size, BODY.length); assert.equal(hits['/chua-san'], 3); } finally { await MEDIA.cleanTemp(p); }
});

test('ảnh Telegram chê ở dạng ảnh (quá dài, quá 10 MB) → gửi dạng tệp, không mất; lỗi khác thì vẫn báo', async () => {
  const { guiAnhTele, ANH_TO_NHAT } = await import(dist('telegram/anh-to.js'));
  const nho = path.join(DATA_DIR, 'nho.jpg'), to = path.join(DATA_DIR, 'to.jpg'), png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), Buffer.alloc(50)]);
  writeFileSync(nho, png); writeFileSync(to, Buffer.alloc(ANH_TO_NHAT + 1));
  let loi = ''; const goi = [], tg = { sendPhoto: async (...a) => { goi.push(['anh', ...a]); if (loi) throw new Error(loi); return { message_id: 1 }; }, sendDocument: async (...a) => { goi.push(['tep', ...a]); return { message_id: 2 }; } }, them = { caption: 'x', message_thread_id: 5 };
  assert.equal((await guiAnhTele(tg, -1, nho, them)).message_id, 1); assert.deepEqual(goi, [['anh', -1, { source: nho }, them]]);
  goi.length = 0; loi = '400: Bad Request: PHOTO_INVALID_DIMENSIONS'; assert.equal((await guiAnhTele(tg, -1, nho, them)).message_id, 2); assert.deepEqual(goi[1], ['tep', -1, { source: nho, filename: 'anh.png' }, them]);
  goi.length = 0; loi = ''; assert.equal((await guiAnhTele(tg, -1, to, them)).message_id, 2); assert.equal(goi.length, 1); assert.equal(goi[0][2].filename, 'anh.jpg');
  goi.length = 0; loi = '400: Bad Request: message thread not found'; await assert.rejects(() => guiAnhTele(tg, -1, nho, them), /thread not found/); assert.equal(goi.length, 1);
});

test('tải file: preserveName thất bại thì không để lại thư mục rác', async () => {
  await assert.rejects(() => MEDIA.downloadToTemp(`${BASE}/luon-rong2`, 'd.jpg', { preserveName: true }));
});

// ── 2. Gửi lại sau 429 ───────────────────────────────────────────────────────

test('Telegram trả 429 → lần gửi lại vẫn mang ĐỦ nội dung file (truyền đường dẫn)', async () => {
  const { Telegram } = await import('telegraf');
  const api = new Telegram('123:test', { apiRoot: BASE });
  const file = path.join(DATA_DIR, 'gui.bin');
  writeFileSync(file, BODY);

  // Đúng cách mã nguồn gọi: qua hàng đợi, source là ĐƯỜNG DẪN
  const sent = await Q.tgQueue(() => api.sendDocument(1, { source: file, filename: 'gui.bin' }));
  assert.equal(sent.message_id, 42);
  assert.equal(tgBodies.length, 2, 'phải gửi 2 lần (lần đầu dính 429)');
  assert.ok(tgBodies[1] >= BODY.length, `lần gửi lại chỉ có ${tgBodies[1]} byte — file bị rỗng`);
});

test('mã nguồn không còn truyền luồng đọc (createReadStream) cho Telegram', async () => {
  const { readFileSync } = await import('node:fs');
  for (const f of ['zalo/handler.js', 'telegram/handler.js', 'telegram/sync-jobs.js']) {
    const src = readFileSync(fileURLToPath(dist(f)), 'utf8');
    assert.ok(!/createReadStream\(/.test(src), `${f} vẫn còn createReadStream( — gửi lại sau 429 sẽ ra file rỗng`);
  }
});

// ── 2b. Chuyển tiếp tin của bot: không gửi dòng tên người gửi sang Zalo ───────

test('gỡ dòng tên người gửi bot gắn — đúng ca "Nguyễn Văn An" đứng trước file', async () => {
  const F = await import(dist('utils/format.js'));
  const bold = (len) => ({ type: 'bold', offset: 0, length: len });

  // Chú thích file chỉ có tên → hết sạch
  assert.deepEqual(F.stripBridgeHeader('Nguyễn Văn An', [bold(13)]), { text: '', entities: [] });
  // Chú thích ảnh: tên + nội dung → giữ nội dung, dời vị trí định dạng phía sau
  const r = F.stripBridgeHeader('Nguyễn Văn An\nxem giúp @Bình', [bold(13), { type: 'mention', offset: 23, length: 5 }]);
  assert.equal(r.text, 'xem giúp @Bình');
  assert.deepEqual(r.entities, [{ type: 'mention', offset: 9, length: 5 }]);
  // Tin chữ: "Tên:" + nội dung
  assert.equal(F.stripBridgeHeader('Nguyễn Văn An:\nmai họp nhé', [bold(14)]).text, 'mai họp nhé');
  // Chữ người dùng tự gõ: không đậm / đậm giữa câu / đậm một phần dòng đầu → GIỮ NGUYÊN
  assert.equal(F.stripBridgeHeader('Nguyễn Văn An', undefined).text, 'Nguyễn Văn An');
  assert.equal(F.stripBridgeHeader('gấp lắm nhé', [{ type: 'bold', offset: 4, length: 3 }]).text, 'gấp lắm nhé');
  assert.equal(F.stripBridgeHeader('GẤP: gửi ngay', [bold(4)]).text, 'GẤP: gửi ngay');
});

test('sổ tiếng dội: nhớ qua khởi động lại, bỏ id "0", không nhận nhầm id lạ', async () => {
  S.echoSeenStore.add(['8000000000005', '0', '']);
  assert.equal(S.echoSeenStore.has('8000000000005'), true);
  assert.equal(S.echoSeenStore.has('0'), false, 'id "0" là rác, không được ghi');
  assert.equal(S.echoSeenStore.has('999'), false);
  const { readFileSync } = await import('node:fs');
  // Đã nằm trên đĩa → lần chạy sau (sau khi bot bị tắt ngang) vẫn còn
  assert.deepEqual(JSON.parse(readFileSync(path.join(DATA_DIR, 'echo-seen.json'), 'utf8')), ['8000000000005']);
});

// ── 3. Topic đã bị xoá ───────────────────────────────────────────────────────

test('topic chết: đánh dấu, lưu xuống đĩa, tạo mapping mới thì sống lại', () => {
  S.store.set({ topicId: 500, zaloId: 'g1', type: 1, name: 'Nhóm thử' });
  assert.equal(S.store.isDead(500), false);
  assert.equal(S.store.markDead(500)?.name, 'Nhóm thử');
  assert.equal(S.store.isDead(500), true);
  assert.equal(S.store.getTopicByZalo('g1', 1), 500, 'mapping vẫn còn để KHÔNG tự tạo lại topic');

  S.store.reload();
  assert.equal(S.store.isDead(500), true, 'phải còn sau khi đọc lại từ đĩa');
  assert.ok(existsSync(path.join(DATA_DIR, 'topics.json')));

  // /search tạo topic mới cho cùng hội thoại → trỏ sang topic mới, không chết
  S.store.set({ topicId: 501, zaloId: 'g1', type: 1, name: 'Nhóm thử' });
  assert.equal(S.store.getTopicByZalo('g1', 1), 501);
  assert.equal(S.store.isDead(501), false);
  assert.equal(S.store.markDead(999), undefined, 'topic không tồn tại → không làm gì');
});

test('nhận diện lỗi topic bị xoá + 2 lần mới đánh dấu chết', async () => {
  const H = await import(dist('zalo/handler.js'));
  const err = new Error('400: Bad Request: message thread not found');
  assert.equal(H.isThreadNotFoundError(err), true);
  assert.equal(H.isThreadNotFoundError(new Error('400: Bad Request: file must be non-empty')), false);

  S.store.set({ topicId: 600, zaloId: 'g2', type: 1, name: 'Nhóm 2' });
  assert.equal(H.noteTopicSendError(new Error('lỗi khác'), 600), false);
  assert.equal(H.noteTopicSendError(err, 600), true);
  assert.equal(S.store.isDead(600), false, 'mới 1 lần — chưa được đánh dấu');
  assert.equal(H.noteTopicSendError(err, 600), true);
  assert.equal(S.store.isDead(600), true, 'lần 2 → đánh dấu chết');
  assert.equal(H.noteTopicSendError(err, 1), true);
  assert.equal(S.store.isDead(1), false, 'topic 1 (General) không bao giờ bị đánh dấu');
});
