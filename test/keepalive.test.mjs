/**
 * Test cho phần tự nối lại kết nối nghe tin Zalo (src/zalo/keepalive.ts).
 * Chạy: npm test. Dùng listener giả + đồng hồ giả, không đụng mạng.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const K = await import(pathToFileURL(path.resolve(HERE, '..', 'dist', 'zalo', 'keepalive.js')).href);

const T0 = Date.UTC(2026, 10, 28, 0, 29);   // 07:29 sáng giờ VN
const S = 1000, MIN = 60 * S;

function fakeApi({ startThrows = 0 } = {}) {
  const listener = new EventEmitter();
  listener.starts = 0;
  listener.start = () => {
    listener.starts++;
    if (listener.starts <= startThrows) throw new Error('getaddrinfo EAI_AGAIN');
  };
  return { listener };
}
const clock = (t) => t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });

test('thời gian chờ nối lại: 5s, 15s, 30s, 1 phút, 2 phút, rồi 5 phút/lần', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 50].map((n) => K.reconnectDelayMs(n, 1006)),
    [5 * S, 15 * S, 30 * S, MIN, 2 * MIN, 5 * MIN, 5 * MIN, 5 * MIN]);
  assert.equal(K.reconnectDelayMs(0), 5 * S);
  assert.equal(K.reconnectDelayMs(NaN), 5 * S);
});

test('mã 3000/3003 (nơi khác vừa chiếm kết nối) → chờ hẳn 5 phút ngay từ lần đầu', () => {
  assert.equal(K.reconnectDelayMs(1, 3000), 5 * MIN);
  assert.equal(K.reconnectDelayMs(1, 3003), 5 * MIN);
  assert.equal(K.isTakeover(3000), true);
  assert.equal(K.isTakeover(1006), false);
});

test('tên mã đóng', () => {
  assert.match(K.closeCodeName(1006), /rớt mạng/);
  assert.match(K.closeCodeName(3000), /Zalo Web/);
  assert.equal(K.closeCodeName(4999), 'không rõ');
});

test('kết nối bị đóng → tự gọi nối lại sau 5 giây; nối được thì báo onReconnected', (t) => {
  clock(t);
  const api = fakeApi(); const got = [];
  K.keepZaloListenerAlive(api, { giveUp: () => got.push('giveUp'), onReconnected: (ms) => got.push(ms), notify: () => got.push('notify') });
  api.listener.emit('connected');
  assert.equal(K.listenerStatus().connected, true);

  api.listener.emit('closed', 1006, '');
  assert.equal(K.listenerStatus().connected, false);
  assert.equal(K.listenerStatus().lastCloseCode, 1006);
  t.mock.timers.tick(5 * S - 1); assert.equal(api.listener.starts, 0);
  t.mock.timers.tick(1);         assert.equal(api.listener.starts, 1);

  api.listener.emit('connected');
  assert.deepEqual(got, [5 * S]);            // rớt ngắn: không báo Telegram, không bỏ cuộc
  assert.equal(K.listenerStatus().connected, true);
  assert.equal(K.listenerStatus().downSince, null);
});

test('nối lại thất bại liên tiếp → giãn dần 5s, 15s, 30s; quá 2 phút mới báo Telegram (1 lần)', (t) => {
  clock(t);
  const api = fakeApi(); const notes = [];
  K.keepZaloListenerAlive(api, { giveUp: () => notes.push('giveUp'), notify: (h) => notes.push(h) });
  api.listener.emit('connected');
  api.listener.emit('closed', 1006, '');
  for (const [wait, starts] of [[5 * S, 1], [15 * S, 2], [30 * S, 3], [MIN, 4]]) {
    t.mock.timers.tick(wait);
    assert.equal(api.listener.starts, starts);
    api.listener.emit('closed', 1006, '');    // lần nối lại này cũng hỏng
  }
  assert.equal(notes.length, 0);              // mới đứt 1 phút 50 giây
  t.mock.timers.tick(2 * MIN); api.listener.emit('closed', 1006, '');
  assert.equal(notes.length, 1);
  assert.match(notes[0], /Đứt kết nối nghe tin Zalo/);
  assert.match(notes[0], /07:29/);
  t.mock.timers.tick(5 * MIN); api.listener.emit('connected');
  assert.equal(notes.length, 2);
  assert.match(notes[1], /Đã nối lại Zalo/);
});

test('mã 3000 → báo Telegram ngay, 5 phút thử 1 lần, đứt đủ 10 phút thì bỏ cuộc (khởi động lại bot)', (t) => {
  clock(t);
  const api = fakeApi(); const notes = []; const gave = [];
  K.keepZaloListenerAlive(api, { giveUp: (r) => gave.push(r), notify: (h) => notes.push(h) });
  api.listener.emit('connected');
  api.listener.emit('closed', 3000, '');
  assert.equal(notes.length, 1);
  assert.match(notes[0], /chat\.zalo\.me/);
  t.mock.timers.tick(5 * MIN - 1); assert.equal(api.listener.starts, 0);
  t.mock.timers.tick(1);           assert.equal(api.listener.starts, 1);
  api.listener.emit('closed', 3000, '');
  t.mock.timers.tick(5 * MIN);     assert.equal(api.listener.starts, 2);
  assert.equal(gave.length, 0);
  api.listener.emit('closed', 3000, '');      // đã đứt 10 phút
  assert.equal(gave.length, 1);
  t.mock.timers.tick(30 * MIN);    assert.equal(api.listener.starts, 2);   // bỏ cuộc rồi thì không gọi nối nữa
});

test('mình chủ động dừng (tắt bot, /login đổi phiên) → KHÔNG tự nối lại', (t) => {
  clock(t);
  const api = fakeApi(); const gave = [];
  K.keepZaloListenerAlive(api, { giveUp: () => gave.push(1) });
  api.listener.emit('connected');
  K.markListenerStopped(api);
  api.listener.emit('closed', 1000, '');
  t.mock.timers.tick(60 * MIN);
  assert.equal(api.listener.starts, 0);
  assert.equal(gave.length, 0);
});

test('dừng chủ động trong lúc đang chờ nối lại → huỷ lần nối lại đang hẹn', (t) => {
  clock(t);
  const api = fakeApi();
  K.keepZaloListenerAlive(api, { giveUp: () => undefined });
  api.listener.emit('connected');
  api.listener.emit('closed', 1006, '');
  K.markListenerStopped(api);
  t.mock.timers.tick(10 * MIN);
  assert.equal(api.listener.starts, 0);
});

test('listener.start() ném lỗi (mất mạng hẳn) → vẫn hẹn thử lại, không đứng im', (t) => {
  clock(t);
  const api = fakeApi({ startThrows: 2 });
  K.keepZaloListenerAlive(api, { giveUp: () => undefined });
  api.listener.emit('connected');
  api.listener.emit('closed', 1006, '');
  t.mock.timers.tick(5 * S);  assert.equal(api.listener.starts, 1);   // ném lỗi
  t.mock.timers.tick(15 * S); assert.equal(api.listener.starts, 2);   // ném lỗi
  t.mock.timers.tick(30 * S); assert.equal(api.listener.starts, 3);   // lần này gọi được
});

test("sự kiện 'error' của listener không làm sập (trước đây không ai nghe → Unhandled 'error' event)", () => {
  const api = fakeApi();
  K.keepZaloListenerAlive(api, { giveUp: () => undefined });
  assert.doesNotThrow(() => api.listener.emit('error', new Error('socket hang up')));
});
