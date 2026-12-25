/**
 * Test "tin không được rớt khi lên Telegram": đứt mạng khi gửi (ECONNRESET), và tin có chữ đậm.
 * Chạy: npm test. Dùng thư mục dữ liệu tạm, không gửi gì ra ngoài.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DATA = mkdtempSync(path.join(tmpdir(), 'zalo-guibu-'));
Object.assign(process.env, { TG_TOKEN: '0:test', TG_GROUP_ID: '-1001234567890', DATA_DIR: DATA, ZALO_CREDENTIALS_PATH: path.join(DATA, 'creds.json'), TG_NGHI_DUT: '5,5,5' });
const HERE = path.dirname(fileURLToPath(import.meta.url));
const nap = (...p) => import(pathToFileURL(path.resolve(HERE, '..', 'dist', ...p)).href);
const { tgQueue } = await nap('utils', 'tgQueue.js');
const { laLoiMang } = await nap('utils', 'loi-mang.js');
const { chuTin } = await nap('utils', 'chu-tin.js');
const { store, msgStore } = await nap('store.js');
const G = await nap('zalo', 'gui-bu.js');

const dut = (code) => Object.assign(new Error(`request failed, reason: ${code}`), { code, errno: code, type: 'system' });
const tele = (ma, them = {}) => Object.assign(new Error(String(ma)), { response: { error_code: ma, ...them } });

test('đứt nối rồi gửi lại được → tin không mất', async () => {
  let n = 0;
  assert.equal(await tgQueue(async () => { if (++n < 3) throw dut('ECONNRESET'); return 'ok'; }), 'ok');
  assert.equal(n, 3);
});

test('đứt mãi → hết lượt thì báo lỗi gốc, không treo', async () => {
  let n = 0;
  await assert.rejects(tgQueue(async () => { n++; throw dut('ETIMEDOUT'); }), /ETIMEDOUT/);
  assert.equal(n, 4);
});

test('lỗi do nội dung (400, 403) → không gửi lại', async () => {
  for (const ma of [400, 403]) { let n = 0; await assert.rejects(tgQueue(async () => { n++; throw tele(ma); })); assert.equal(n, 1); }
});

test('đang chờ gửi lại một tin thì các tin khác vẫn đi', async () => {
  let hong = true;
  const cham = tgQueue(async () => { if (hong) throw dut('ECONNRESET'); return 'chậm'; });
  const nhanh = await Promise.all(Array.from({ length: 8 }, (_, i) => tgQueue(async () => i)));
  assert.equal(nhanh.length, 8); hong = false; assert.equal(await cham, 'chậm');
});

test('nhận ra lỗi mạng', () => {
  for (const e of [dut('ECONNRESET'), dut('EAI_AGAIN'), tele(502), tele(504), new Error('request to x failed, reason: socket hang up'), new Error('network timeout at: x')]) assert.equal(laLoiMang(e), true, e.message);
  for (const e of [tele(400), tele(429), new Error('Bad Request'), null, 'x']) assert.equal(laLoiMang(e), false);
});

test('lấy chữ của tin có định dạng, bỏ dòng báo của Zalo', () => {
  assert.equal(chuTin('dạ'), 'dạ');
  assert.equal(chuTin({ title: 'Báo giá\nĐợt 2', action: 'rtf', params: '{}' }), 'Báo giá\nĐợt 2');
  assert.equal(chuTin({ title: 'A đã ghim tin nhắn', action: 'msginfo.actionlist' }), '');
  assert.equal(chuTin({}), ''); assert.equal(chuTin(null), '');
});

const NAY = Date.UTC(2026, 11, 23, 14, 0), PHUT = 60_000;
const dong = (msgId, them = {}) => JSON.stringify({ ts: NAY - 60 * PHUT, savedAt: NAY - 60 * PHUT, msgId, zaloId: 'g1', type: 1, uidFrom: 'u1', dName: 'Bình', isSelf: false, msgType: 'webchat', content: `tin ${msgId}`, via: 'live', ...them });

test('gửi bù: chỉ tin chữ còn thiếu, đúng thứ tự, một lần', async () => {
  store.set({ topicId: 11, zaloId: 'g1', type: 1, name: 'Nhóm A' });
  msgStore.save(900, ['102'], { msgId: '102', cliMsgId: '', uidFrom: 'u1', ts: '1', msgType: 'webchat', content: 'x', ttl: 0, propertyExt: undefined, zaloId: 'g1', threadType: 1 });
  G.vaoTin('107'); G.daThuHoi('108');
  writeFileSync(path.join(DATA, 'todo-inbound.jsonl'), [
    dong('103', { ts: NAY - 30 * PHUT, content: { title: 'chữ <đậm>', action: 'rtf' } }),
    dong('101'), dong('101'),
    dong('102'),                                          // đã có trên Telegram
    dong('104', { savedAt: NAY - PHUT }),                 // vừa tới, đường tin sống còn đang làm
    dong('105', { msgType: 'chat.photo', content: { href: 'x' } }),
    dong('106', { zaloId: 'g-khong-topic' }),
    dong('107'), dong('108'), 'dòng hỏng "webchat"',
  ].join('\n'));
  const gui = []; let so = 1000;
  assert.equal(await G.guiBu(async (chat, text, extra) => { gui.push({ text, extra }); return { message_id: ++so }; }, { nay: NAY, nghi: 0 }), 2);
  assert.deepEqual(gui.map((x) => x.extra.message_thread_id), [11, 11]);
  assert.match(gui[0].text, /Bình[\s\S]*tin 101[\s\S]*Gửi bù, trên Zalo lúc 20:00 ngày 23\/12/);
  assert.match(gui[1].text, /chữ &lt;đậm&gt;/);
  assert.equal(gui[0].extra.disable_notification, true);
  assert.equal(msgStore.getTgMsgId('101'), 1001);
  assert.equal(await G.guiBu(async () => assert.fail('không được gửi lần hai'), { nay: NAY, nghi: 0 }), 0);
  G.raTin('107');
  assert.equal(await G.guiBu(async () => ({ message_id: ++so }), { nay: NAY, nghi: 0 }), 1);
});

test('gửi bù hỏng hoài → tối đa 5 lượt; topic bị xoá → báo ra ngoài', async () => {
  writeFileSync(path.join(DATA, 'todo-inbound.jsonl'), dong('201'));
  let n = 0; const bao = [];
  for (let i = 0; i < 8; i++) await G.guiBu(async () => { n++; throw tele(400); }, { nay: NAY, nghi: 0, baoLoi: (e, t) => { bao.push(t); return true; } });
  assert.equal(n, 5); assert.deepEqual([...new Set(bao)], [11]);
});

test('đi qua đúng đường tin sống: chữ đậm lên Telegram, đứt một lần vẫn tới, có mã để khỏi gửi bù', async () => {
  const { EventEmitter } = await import('node:events');
  const { tgBot } = await nap('telegram', 'bot.js');
  const { setupZaloHandler } = await nap('zalo', 'handler.js');
  store.set({ topicId: 12, zaloId: 'g2', type: 1, name: 'Nhóm B' });
  const gui = []; let hong = 1;
  tgBot.telegram.sendMessage = async (chat, text, extra) => { if (hong-- > 0) throw dut('ECONNRESET'); gui.push({ text, extra }); return { message_id: 5000 }; };
  const listener = new EventEmitter(), api = { listener, getGroupInfo: async () => ({ gridInfoMap: {} }), getGroupMembersInfo: async () => ({}), getOwnId: () => 'me' };
  setupZaloHandler(api);
  listener.emit('message', { type: 1, threadId: 'g2', isSelf: false, data: { msgId: '301', cliMsgId: '1', ts: String(Date.now()), uidFrom: 'u2', dName: 'Lan', idTo: 'g2', msgType: 'webchat', content: { title: 'Đơn giá đợt 2', action: 'rtf', params: '{"styles":[]}' } } });
  for (let i = 0; i < 100 && !msgStore.getTgMsgId('301'); i++) await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(gui.length, 1); assert.match(gui[0].text, /Lan[\s\S]*Đơn giá đợt 2/); assert.equal(gui[0].extra.message_thread_id, 12);
  assert.equal(msgStore.getTgMsgId('301'), 5000);
});
