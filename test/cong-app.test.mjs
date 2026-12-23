/**
 * Test cho cổng nối app Một mối (src/zalo/cong-app.ts).
 * Chạy: npm test. Dùng API giả + unix socket thật trong thư mục tạm, không đụng mạng, không đụng nick thật.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const C = await import(pathToFileURL(path.resolve(HERE, '..', 'dist', 'zalo', 'cong-app.js')).href);
const WIN = process.platform === 'win32';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cong-')), sock = path.join(dir, 'c.sock');
after(() => { C.dongCongApp(); fs.rmSync(dir, { recursive: true, force: true }); });

function apiGia(uid = '100') {
  const goi = [];
  const a = {
    goi, listener: new EventEmitter(), zpwServiceMap: { group: ['https://g'] },
    getOwnId: () => uid,
    custom(ten, f) { a[ten] = (props) => f({ ctx: { imei: 'may', loginInfo: { send2me_id: '777' } }, utils: { encodeAES: (s) => s, makeURL: (u, q) => ({ u, q }), request: async (u, o) => ({ u, o }), resolve: (r) => r }, props }); },
    leaveGroup: async (...x) => { goi.push(['leaveGroup', ...x]); return { ok: 1 }; },
    getUserInfo: async () => { throw Object.assign(new Error('Zalo bận'), { code: 221 }); },
    getCookie: () => 'BI MAT', logout: async () => { goi.push(['logout']); },
    getLabels: () => new Promise((r) => { a.moChan = r; }),
  };
  return a;
}
function khach() {
  const s = net.connect(sock), ra = [], doi = []; let du = '';
  s.on('data', (b) => { du += b; for (let i; (i = du.indexOf('\n')) >= 0; du = du.slice(i + 1)) ra.push(JSON.parse(du.slice(0, i))); for (const f of doi.splice(0)) f(); });
  s.on('error', (e) => { throw e; });
  const cho = async (f) => { for (;;) { const x = ra.find(f); if (x) return x; await new Promise((r) => doi.push(r)); } };
  let n = 0; return { s, ra, cho, goi: (m, ...a) => { const id = ++n; s.write(`${JSON.stringify({ id, m, a })}\n`); return cho((x) => x.id === id); } };
}

test('mở cổng: quyền 600, dọn được socket cũ bỏ lại', { skip: WIN }, async () => {
  // giả như bot trước bị giết ngang nên socket còn nằm lại
  spawnSync(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(sock)}, () => process.kill(process.pid, 'SIGKILL'))`]);
  assert.equal(fs.lstatSync(sock).isSocket(), true);
  assert.equal(await C.moCongApp(sock), true);
  assert.equal(fs.statSync(sock).mode & 0o777, 0o600);
});

test('chưa đăng nhập Zalo thì nối được nhưng báo rõ', { skip: WIN }, async () => {
  const k = khach(), c = await k.cho((x) => x.chao);
  assert.deepEqual([c.uid, c.viec, c.ok], ['', [], false]);
  assert.match((await k.goi('leaveGroup', '1')).e, /chưa đăng nhập/);
  k.s.destroy();
});

test('làm đúng việc được gọi, trả kết quả và mã lỗi, không nhận việc ngoài danh sách', { skip: WIN }, async () => {
  const a = apiGia(); C.ganApi(a); a.listener.emit('connected');
  const k = khach(), c = await k.cho((x) => x.chao);
  assert.equal(c.uid, '100'); assert.equal(c.ok, true);
  assert.ok(c.viec.includes('leaveGroup') && c.viec.includes('mmCaiNhom') && !c.viec.includes('logout') && !c.viec.includes('getCookie') && !c.viec.includes('createGroup'));
  assert.deepEqual(await k.goi('leaveGroup', '55', true), { id: 1, ok: 1, v: { ok: 1 } });
  assert.deepEqual(a.goi, [['leaveGroup', '55', true]]);
  const e = await k.goi('getUserInfo', ['1']); assert.deepEqual([e.e, e.code], ['Zalo bận', 221]);
  for (const m of ['logout', 'getCookie', 'custom', 'getOwnId', 'constructor', '__proto__', '']) assert.match((await k.goi(m)).e, /không nhận/);
  assert.match((await k.goi('createGroup', {})).e, /chưa có/);
  assert.deepEqual((await k.goi('mmToi')).v, '777');
  const n = await k.goi('mmCaiNhom', { id: '9', dat: { blockName: 1 } });
  assert.equal(n.v.u.u, 'https://g/api/group/setting/update');
  assert.deepEqual(JSON.parse(n.v.u.q.params), { blockName: 1, blocked_members: [], grid: '9', imei: 'may' });
  assert.match((await k.goi('mmChan')).e, /không cho nick này/);
  k.s.write('không phải json\n{"m":"leaveGroup"}\n');   // dòng hỏng thì bỏ qua, không chết
  assert.equal((await k.goi('leaveGroup', '56')).ok, 1);
  assert.equal(a.goi.length, 2);
  k.s.destroy();
});

test('báo tin mới, mất kết nối, và theo đường nối mới sau /login', { skip: WIN }, async () => {
  const a = apiGia('100'); C.ganApi(a); const k = khach(); await k.cho((x) => x.chao);
  a.listener.emit('connected'); await k.cho((x) => x.k === 'noi' && x.ok);
  a.listener.emit('message', { type: 1, threadId: '5', isSelf: false, data: { msgId: '9', cliMsgId: '8', content: 'chào', dName: 'A', la: 1 } });
  const m = await k.cho((x) => x.k === 'message');
  assert.deepEqual(m.d[0], { type: 1, threadId: '5', isSelf: false, data: { msgId: '9', cliMsgId: '8', content: 'chào' } });
  a.listener.emit('closed', 1006); await k.cho((x) => x.k === 'noi' && !x.ok);
  const b = apiGia('200'); C.ganApi(b); assert.equal((await k.cho((x) => x.chao && x.uid === '200')).ok, false);
  a.listener.emit('typing', { cu: 1 }); b.listener.emit('typing', { moi: 1 });
  assert.deepEqual((await k.cho((x) => x.k === 'typing')).d, [{ moi: 1 }]);
  k.s.destroy();
});

test('nhiều việc cùng lúc thì xếp hàng, không mất việc nào', { skip: WIN }, async () => {
  const a = apiGia(); let dang = 0, dinh = 0;
  a.leaveGroup = async (x) => { dinh = Math.max(dinh, ++dang); await new Promise((r) => setTimeout(r, 5)); dang--; return x; };
  C.ganApi(a); const k = khach(); await k.cho((x) => x.chao);
  const r = await Promise.all(Array.from({ length: 40 }, (_, i) => k.goi('leaveGroup', i)));
  assert.deepEqual(r.map((x) => x.v), Array.from({ length: 40 }, (_, i) => i)); assert.equal(dinh, 6);
  k.s.destroy();
});

test('tệp lớn: gửi từng khúc, báo tiến độ sang app, đúng mã md5, huỷ được; ảnh động đi đúng đường', { skip: WIN }, async () => {
  const a = apiGia('300'), lenh = []; a.zpwServiceMap = { file: ['https://tep'], sticker: ['https://dan'] };
  const ctx = { imei: 'may', loginInfo: {}, secretKey: Buffer.alloc(16).toString('base64'), settings: { features: { sharefile: { max_size_share_file_v3: 1024, chunk_size_file: 65_536, restricted_ext_file: ['EXE'] } } } };
  let cham = 0;
  const request = async (u, o) => {
    lenh.push([u, o]); if (cham) await new Promise((r) => { setTimeout(r, cham); o.signal?.addEventListener('abort', r); }); if (o.signal?.aborted) throw o.signal.reason;
    const p = JSON.parse(u.q?.params ?? '{}');
    if (p.chunkId === p.totalChunk && p.totalChunk) setTimeout(() => a.listener.emit('upload_attachment', { fileId: '9', fileUrl: 'https://tep/9' }), 5);
    return { ok: true, status: 200, json: async () => ({ error_code: 0, data: { fileId: p.chunkId === p.totalChunk ? '9' : -1, clientFileId: 5, msgId: 88 } }) };
  };
  a.custom = (ten, f) => { a[ten] = (props) => f({ ctx, utils: { encodeAES: (s) => s, makeURL: (u, q) => ({ u, q }), request, resolve: async (r) => (await r.json()).data }, props }); };
  C.ganApi(a); a.listener.emit('connected');
  const k = khach(), c = await k.cho((x) => x.chao);
  for (const v of ['mmMucTep', 'mmTepLon', 'mmThoiTep', 'mmTimGif', 'mmDsGif', 'mmGuiGif', 'mmMucAnh', 'mmGuiAnh']) assert.ok(c.viec.includes(v), v);
  assert.deepEqual((await k.goi('mmMucTep')).v, { mb: 1024, cam: ['exe'] });
  const b = randomBytes(65_536 * 9 + 77), p = path.join(dir, 'Bản vẽ.zip'); fs.writeFileSync(p, b);
  assert.equal((await k.goi('mmTepLon', { duong: p, id: '7', nhom: true, ma: 'x1' })).v.msgId, 88);
  const khuc = lenh.filter((l) => /upload$/.test(l[0].u)); assert.equal(khuc.length, 10); assert.ok(khuc.every((l) => l[0].q.type === '11' && JSON.parse(l[0].q.params).grid === '7'));
  const cuoi = JSON.parse(lenh.at(-1)[1].body.get('params')); assert.equal(cuoi.checksum, createHash('md5').update(b).digest('hex')); assert.equal(cuoi.fileUrl, 'https://tep/9'); assert.equal(cuoi.totalSize, b.length);
  const tien = k.ra.filter((x) => x.k === 'mm_tep').map((x) => x.d[0]); assert.ok(tien.length >= 2); assert.ok(tien.every((t) => t.ma === 'x1' && t.tong === b.length)); assert.equal(tien.at(-1).n, b.length);
  cham = 40; const g = k.goi('mmTepLon', { duong: p, id: '7', ma: 'x2' }); await new Promise((r) => setTimeout(r, 60)); assert.equal((await k.goi('mmThoiTep', { ma: 'x2' })).v, true); assert.equal((await g).code, 'huy'); assert.equal((await k.goi('mmThoiTep', { ma: 'x2' })).v, false); cham = 0;
  fs.writeFileSync(path.join(dir, 'a.exe'), 'x'); assert.match((await k.goi('mmTepLon', { duong: path.join(dir, 'a.exe'), id: '7' })).e, /not allowed/);
  await k.goi('mmTimGif', { q: 'cười', tu: 20 }); assert.equal(lenh.at(-1)[0].u, 'https://dan/api/message/giphy/search'); assert.deepEqual(JSON.parse(lenh.at(-1)[0].q.params), { keyword: 'cười', offset: 20, limit: 20 });
  await k.goi('mmGuiGif', { id: '7', nhom: true, gif: 'g1', url: 'https://x/a.gif', nho: 'https://x/b.gif', w: 9, h: 8 }); const v = lenh.at(-1); assert.equal(v[0].u, 'https://tep/api/group/gif'); assert.equal(v[1].method, 'POST'); assert.equal(v[1].body, undefined); assert.equal(JSON.parse(v[0].q.params).contentId, 'g1');
  assert.equal(a.listener.listenerCount('upload_attachment'), 0);
  k.s.destroy();
});

test('tắt bot thì đóng cổng và xoá tệp socket', { skip: WIN }, async () => {
  const k = khach(); await k.cho((x) => x.chao); const dong = new Promise((r) => k.s.on('close', r));
  C.dongCongApp(); await dong; assert.equal(fs.existsSync(sock), false);
});
