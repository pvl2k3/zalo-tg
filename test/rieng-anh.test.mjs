/* global URLSearchParams, Response */
// Gửi ảnh gốc (zCloud): đọc cỡ ảnh, bỏ nơi chụp, đi đúng cổng, Zalo không nhận thì vẫn đi ở dạng HD.
// Bài kiểm tra trọn đường với Zalo giả nằm bên app "Một mối": test/anhgoc.test.mjs, chạy với MM_CONGBOT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHO_ANH, batDauAnh, guiAnh, hoiGoi, mucAnh, xemAnh } from '../dist/zalo/rieng-anh.js';

const khuc = (m, b) => { const h = Buffer.alloc(4); h.writeUInt16BE(0xff00 | m); h.writeUInt16BE(b.length + 2, 2); return Buffer.concat([h, b]); };
const sof = (w, h) => { const b = Buffer.alloc(15); b[0] = 8; b.writeUInt16BE(h, 1); b.writeUInt16BE(w, 3); return khuc(0xc0, b); };
const exif = (xoay) => khuc(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), Buffer.from(`4d4d002a00000008000101120003000000010${`00${xoay}`}000000000000`, 'hex'), Buffer.from('GPS 10.77')]));
const DIEM = Buffer.concat([Buffer.from([0xff, 0xda, 0, 2]), Buffer.from(Array.from({ length: 300 }, (_, i) => i % 251)), Buffer.from([0xff, 0xd9])]);
const jpg = (w, h, ...them) => Buffer.concat([Buffer.from([0xff, 0xd8]), khuc(0xe0, Buffer.from('JFIF\0aaaaaaaaa')), ...them, sof(w, h), DIEM]);

test('đọc cỡ ảnh JPEG, bỏ nơi chụp, giữ chiều xoay và điểm ảnh', () => {
  const g = jpg(400, 300);
  assert.ok(xemAnh(g).b.equals(g)); assert.deepEqual([xemAnh(g).w, xemAnh(g).h], [400, 300]);
  const thuong = xemAnh(jpg(400, 300, exif(1))); assert.ok(thuong.b.equals(g));
  const dung = xemAnh(jpg(400, 300, exif(6))); assert.deepEqual([dung.w, dung.h], [300, 400]);
  assert.equal(dung.b.indexOf('GPS'), -1); assert.ok(dung.b.includes('Exif\0\0')); assert.ok(dung.b.subarray(-DIEM.length).equals(DIEM));
  assert.deepEqual(xemAnh(dung.b).b, dung.b); // đọc lại vẫn ra đúng chiều
  assert.equal(xemAnh(Buffer.from('chữ thường, không phải ảnh gì cả đâu')), null);
});

const KHOA = Buffer.alloc(16, 7);
const dong = (o) => { const c = createCipheriv('aes-128-cbc', KHOA, Buffer.alloc(16)); return Buffer.concat([c.update(JSON.stringify(o)), c.final()]).toString('base64'); };
function gia({ goi = 0, len, tin, chua = 0 } = {}) {
  const viec = [], xem = { n: 0, chua }; let so = 100;
  const ctx = { imei: 'm', secretKey: KHOA.toString('base64'), settings: { features: { sharefile: { chunk_size_file: 0, max_file: 20 } } } };
  const api = { listener: {}, zpwServiceMap: { zcloud_up_file: ['https://up.gia'], file: ['https://file.gia'] }, sendMessage: async (t) => { viec.push(['HD', t]); return { message: t.msg ? { msgId: ++so } : null, attachment: (t.attachments || []).map(() => ({ msgId: ++so })) }; } };
  const utils = {
    encodeAES: (s) => s, makeURL: (u, p = {}) => `${u}?${new URLSearchParams(p)}`,
    request: async (u, o) => {
      if (o?.headers?.range) { xem.n++; return new Response('x', { status: xem.chua-- > 0 ? 409 : 206 }); } // hỏi thử ảnh đã xem được chưa
      const x = new URL(u);
      if (x.pathname.endsWith('/getCloudViewerKey')) return { viewer_key: 'k', enk: KHOA.toString('base64') };
      if (x.pathname.endsWith('/usage-mycloud')) { const c = createCipheriv('aes-128-cbc', KHOA, KHOA); return Response.json({ error_code: 0, data: Buffer.concat([KHOA, c.update(JSON.stringify({ plan: goi })), c.final()]).toString('base64') }); }
      if (x.pathname.endsWith('/zcloud-upload/photo')) { viec.push(['len', JSON.parse(x.searchParams.get('params'))]); return Response.json({ error_code: 0, data: dong(len ? len() : { error_code: 0, data: { photoId: '9', finished: 1, normalUrl: 'https://a/o', hdUrl: 'https://a/o', thumbUrl: 'https://a/t' } }) }); }
      viec.push(['goc', JSON.parse(o.body.get('params'))]); if (tin) throw Object.assign(new Error('từ chối'), { code: tin }); return { msgId: ++so };
    },
    resolve: async (r) => r,
  };
  batDauAnh(api);
  return { api, ctx, utils, viec, xem };
}
const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'anhgoc-')), 'photo.jpg');
fs.writeFileSync(f, jpg(400, 300));
process.on('exit', () => fs.rmSync(path.dirname(f), { recursive: true, force: true }));

test('nick có zCloud: ảnh đi ở dạng gốc, báo sát lúc gửi và báo mã tin ngay', async () => {
  const z = gia(), nk = []; await hoiGoi(z.api, z.ctx, z.utils); assert.equal(mucAnh(z.api, z.ctx).goc, true);
  const r = await guiAnh(z.api, z.ctx, z.utils, { tin: { msg: 'chú thích', attachments: [f] }, id: '7', nhom: true, sapGui: () => nk.push(['sap', z.viec.length]), daGui: (m) => nk.push(['da', m]) });
  assert.deepEqual(z.viec.map((v) => v[0]), ['len', 'goc']); const p = z.viec[1][1]; assert.equal(p.jcp, '{"is_original":1}'); assert.equal(p.desc, 'chú thích'); assert.equal(p.grid, '7'); assert.deepEqual([p.width, p.height], [400, 300]);
  assert.equal(r.goc, true); assert.deepEqual(nk, [['sap', 1], ['da', r.attachment[0].msgId]]);
});
test('máy chủ ảnh báo 409 thì đợi xem được mới gửi tin; đợi hết mốc thì tin vẫn đi', async () => {
  const cu = CHO_ANH.xem; CHO_ANH.xem = [0, 5, 5, 5];
  try {
    const tin = { msg: '', attachments: [f] }, a = gia({ chua: 2 }); let r = await guiAnh(a.api, a.ctx, a.utils, { tin, id: '7' }); assert.equal(r.goc, true); assert.equal(a.xem.n, 3); assert.ok(r.doi >= 5);
    const b = gia({ chua: 99 }); r = await guiAnh(b.api, b.ctx, b.utils, { tin, id: '7' }); assert.equal(r.goc, true); assert.equal(b.xem.n, 4); assert.equal(r.doi, -1); assert.deepEqual(b.viec.map((v) => v[0]), ['len', 'goc']);
  } finally { CHO_ANH.xem = cu; }
});
test('trả lời một tin kèm chữ: chữ đi trước kèm trích dẫn, ảnh đi sau', async () => {
  const z = gia(), quote = { msgId: '1' }; const r = await guiAnh(z.api, z.ctx, z.utils, { tin: { msg: 'ok', attachments: [f, f], quote }, id: '7' });
  assert.deepEqual(z.viec.map((v) => v[0]), ['len', 'len', 'HD', 'goc', 'goc']); assert.deepEqual(z.viec[2][1], { msg: 'ok', quote }); assert.equal(r.attachment.length, 2); assert.ok(r.message.msgId); assert.equal(z.viec[3][1].toid, '7');
});
test('nick không có zCloud, tin không có ảnh: y như cũ', async () => {
  const z = gia({ goi: -1 }); let r = await guiAnh(z.api, z.ctx, z.utils, { tin: { msg: '', attachments: [f] }, id: '7' }); assert.equal(r.goc, false); assert.deepEqual(z.viec.map((v) => v[0]), ['HD']);
  const y = gia(); r = await guiAnh(y.api, y.ctx, y.utils, { tin: { msg: '', attachments: ['/tmp/a.pdf'] }, id: '7' }); assert.equal(r.goc, undefined); assert.deepEqual(y.viec.map((v) => v[0]), ['HD']);
});
test('Zalo từ chối lúc tải hoặc lúc gửi: ảnh vẫn đi một lần ở dạng HD, chữ không lặp', async () => {
  CHO_ANH.lai = 1; const a = gia({ len: () => ({ error_code: 221, error_message: 'không được' }) }); let r = await guiAnh(a.api, a.ctx, a.utils, { tin: { msg: 'x', attachments: [f] }, id: '7' }); assert.equal(r.goc, false); assert.match(r.ly, /mã 221/); assert.deepEqual(a.viec.map((v) => v[0]), ['len', 'HD']); assert.equal(a.viec[1][1].msg, 'x');
  const b = gia({ tin: 121 }); r = await guiAnh(b.api, b.ctx, b.utils, { tin: { msg: 'hai', attachments: [f, f] }, id: '7' }); assert.deepEqual(b.viec.map((v) => v[0]), ['len', 'len', 'HD', 'goc', 'HD']); assert.equal(b.viec[4][1].msg, ''); assert.equal(b.viec[4][1].attachments.length, 2); assert.ok(r.message.msgId);
});
