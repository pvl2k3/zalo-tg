/**
 * Test đường ống cho tin mã hoá đầu cuối (src/zalo/ong.ts, src/zalo/tep-kin.ts). Đường nối giả, không đụng mạng, không đụng nick thật.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url)), nap = (t) => import(pathToFileURL(path.resolve(HERE, '..', 'dist', t)).href);
const O = await nap('zalo/ong.js'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ong-')), tep = path.join(dir, 'ong.jsonl');
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const doi = async (f) => { for (let i = 0; i < 400; i++) { if (f()) return; await new Promise((r) => setTimeout(r, 5)); } throw new Error('đợi quá lâu'); };
const dong = () => fs.readFileSync(tep, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

function api() {
  const ws = new EventEmitter(); ws.addEventListener = (k, f) => ws.on(k, f); ws.readyState = 1;
  const L = new EventEmitter(); L.ws = null; L.gui = []; L.sendWs = (p) => L.gui.push(p);
  const a = { listener: L, ws, getOwnId: () => '100', custom(ten, f) { a[ten] = (props) => f({ props }); } };
  a.khung = (cmd, v, sub = 0, ma = 0) => { const h = Buffer.alloc(4); h[0] = 1; h.writeUInt16LE(cmd, 1); h[3] = sub; ws.emit('message', { data: Buffer.concat([h, Buffer.from(JSON.stringify(ma ? { encrypt: 0, data: JSON.stringify(v) } : v))]) }); };
  return a;
}
O.datOng(dir); const a = api(); let bao = 0; O.themOng(a); O.ngheOng(a, () => { bao++; }); a.listener.ws = a.ws; a.listener.emit('connected'); a.listener.emit('connected');

test('khung mã hoá đầu cuối được ghi lại một lần, khung khác thì thôi', async () => {
  a.khung(551, { data: { msgs: [{ msgId: '1', content: 'AzMx' }] } }, 0, 1); a.khung(501, { data: { msgs: [] } }, 0, 1); a.khung(563, { reqId: 'r1', data: { uids: [] } });
  a.khung(601, { data: { controls: [{ content: { act_type: 'group', data: 'x' } }] } }, 0, 1); a.khung(601, { data: { controls: [{ content: { act_type: 'voip' } }, { content: { act_type: 'transfer_sync2', act: 'p', data: '{}' } }] } }, 0, 1);
  await doi(() => bao === 3); const l = dong(); assert.deepEqual(l.map((x) => x.cmd), [551, 563, 601]); assert.equal(l[0].d.data.msgs[0].content, 'AzMx'); assert.equal(l[2].d.data.controls.length, 1);
  assert.equal(fs.statSync(tep).mode & 0o777, 0o600); a.ws.emit('message', { data: Buffer.from([1, 39, 2, 0, 123]) }); a.khung(551, { data: { msgs: [] } }, 0, 1); await doi(() => bao === 4); // khung hỏng không làm nghẽn khung sau
});
test('chỉ gửi hộ các lệnh cho phép', async () => {
  assert.equal(await a.mmOngGui({ cmd: 563, data: { reqId: 'x', data: {} } }), 1); assert.equal(a.listener.gui[0].cmd, 563);
  for (const cmd of [501, 581, 600, 'a']) await assert.rejects(a.mmOngGui({ cmd, data: {} }), /không gửi/); a.ws.readyState = 3; await assert.rejects(a.mmOngGui({ cmd: 563, data: {} }), /chưa nối/); a.ws.readyState = 1; assert.equal(a.listener.gui.length, 1);
});
test('tin đã mở đi vào như tin thường, thu hồi đi vào như thu hồi, trùng thì bỏ', async () => {
  const m = [], u = []; a.listener.on('message', (x) => m.push(x)); a.listener.on('undo', (x) => u.push(x));
  assert.equal(await a.mmOngTin({ tin: { msgId: '9', uidFrom: '55', idTo: '100', content: 'chào', msgType: 'webchat' } }), 1); assert.equal(await a.mmOngTin({ tin: { msgId: '9', uidFrom: '55', idTo: '100', content: 'chào' } }), 0);
  await a.mmOngTin({ tin: { msgId: '10', uidFrom: '0', idTo: '55', content: 'ừ' } }); await a.mmOngTin({ tin: { msgId: '11', uidFrom: '55', idTo: '0', content: { deleteMsg: 1, globalMsgId: 9 } } }); await assert.rejects(a.mmOngTin({ tin: { msgId: 'x' } }), /thiếu mã/);
  assert.deepEqual(m.map((x) => [x.threadId, x.isSelf, x.type, x.data.content]), [['55', false, 0, 'chào'], ['55', true, 0, 'ừ']]); assert.equal(m[1].data.uidFrom, '100'); assert.equal(u[0].threadId, '55'); assert.equal(u[0].data.content.globalMsgId, 9);
});
test('tệp đầy thì sang tệp mới, giữ lại tệp trước', async () => {
  fs.truncateSync(tep, 17 * 1024 * 1024); const n = bao; a.khung(551, { data: { msgs: [{ msgId: '7' }] } }, 0, 1); await doi(() => bao > n); assert.equal(dong().length, 1); assert.ok(fs.existsSync(path.join(dir, 'ong.1.jsonl')));
});
test('ảnh của cuộc mã hoá tải về thì mở ra đúng ảnh gốc', async () => {
  const { downloadToTemp, cleanTemp } = await nap('utils/media.js'); const goc = crypto.randomBytes(20000), k = crypto.randomBytes(32), iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, iv), x = Buffer.concat([c.update(goc), c.final()]), khoa = Buffer.concat([k, iv, c.getAuthTag()]).toString('base64');
  const sv = http.createServer((q, s) => { s.setHeader('content-length', x.length); s.end(x); }); await new Promise((r) => sv.listen(0, '127.0.0.1', r)); const u = `http://127.0.0.1:${sv.address().port}/a.jpg?e2esession=`;
  try { const f = await downloadToTemp(u + encodeURIComponent(khoa), 'a.jpg'); assert.deepEqual(fs.readFileSync(f), goc); await cleanTemp(f); } finally { sv.close(); }
  const { moTepKin } = await nap('zalo/tep-kin.js'); assert.equal(moTepKin('https://a/b.jpg'), null); assert.throws(() => moTepKin('https://a/b.jpg?e2esession=QUJD'), /sai cỡ/);
});
