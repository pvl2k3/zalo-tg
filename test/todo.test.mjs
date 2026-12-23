/**
 * Test cho module nhắc việc (src/todo/*).
 *
 * Chạy: npm test   (cần `npm run build` trước — npm test tự làm)
 * Test tự tạo thư mục tạm riêng, KHÔNG đụng vào data/ thật.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const load = (f) => import(pathToFileURL(path.resolve(HERE, '..', 'dist', 'todo', f)).href);

const D = await load('dates.js');
const S = await load('store.js');
const I = await load('inbox.js');
const R = await load('render.js');

const tmp = () => mkdtempSync(path.join(tmpdir(), 'zalo-todo-test-'));

// 26/09/2026 là THỨ 7
const SAT = '2026-09-26';

test('ngày theo giờ Việt Nam: 23h UTC ngày 25 = sáng ngày 26 ở VN', () => {
  assert.equal(D.vnDate(Date.UTC(2026, 8, 25, 23, 0)), '2026-09-26');
  assert.equal(D.vnDate(Date.UTC(2026, 8, 25, 16, 59)), '2026-09-25');
  assert.equal(D.vnMinuteOfDay(Date.UTC(2026, 8, 26, 2, 30)), 9 * 60 + 30);
  assert.equal(D.weekday(SAT), 6);
  assert.equal(D.shortLabel('2026-10-02'), 'T6 02/10');
});

test('hiểu hạn gõ tay', () => {
  assert.equal(D.parseDue('hôm nay', SAT), SAT);
  assert.equal(D.parseDue('mai', SAT), '2026-09-27');
  assert.equal(D.parseDue('Ngày mốt', SAT), '2026-09-28');
  assert.equal(D.parseDue('thứ 6', SAT), '2026-10-02');
  assert.equal(D.parseDue('thứ sáu', SAT), '2026-10-02');
  assert.equal(D.parseDue('T2', SAT), '2026-09-28');
  assert.equal(D.parseDue('thứ 7', SAT), SAT, 'thứ 7 gõ vào thứ 7 = hôm nay');
  assert.equal(D.parseDue('chủ nhật', SAT), '2026-09-27');
  assert.equal(D.parseDue('cn', SAT), '2026-09-27');
  assert.equal(D.parseDue('05/10', SAT), '2026-10-05');
  assert.equal(D.parseDue('5-10-26', SAT), '2026-10-05');
  assert.equal(D.parseDue('05/10/2027', SAT), '2027-10-05');
  assert.equal(D.parseDue('10/01', '2026-12-28'), '2027-01-10', 'tháng 1 gõ cuối tháng 12 = năm sau');
});

test('hạn không hiểu thì trả null — KHÔNG được đoán', () => {
  for (const s of ['tuần sau', 'sớm', '31/02', '32/10', 'thứ 8', '', 'đầu tháng']) {
    assert.equal(D.parseDue(s, SAT), null, s);
  }
});

test('sổ việc: thêm / đóng / mở lại / lưu và đọc lại', () => {
  const f = path.join(tmp(), 'todos.json');
  const st = new S.TodoStore(f);
  const a = st.add({ title: 'Gửi báo giá', due: '2026-10-02', source: 'tay' });
  const b = st.add({ title: 'Gọi NCC', due: null, source: 'ai' });
  assert.deepEqual([a.id, b.id], [1, 2]);
  st.setStatus(1, 'done', 'nut');
  const st2 = new S.TodoStore(f);
  assert.equal(st2.find(1).status, 'done');
  st2.setStatus(1, 'open', undefined);
  assert.equal(st2.find(1).closedBy, undefined);
  assert.equal(st2.get().nextId, 3);
});

test('todos.json hỏng → khôi phục từ .bak, không bắt đầu sổ trắng', () => {
  const f = path.join(tmp(), 'todos.json');
  const st = new S.TodoStore(f);
  st.add({ title: 'A', due: null, source: 'tay' });
  st.add({ title: 'B', due: null, source: 'tay' });   // lần lưu này tạo .bak chứa A
  writeFileSync(f, '{hỏng', 'utf8');
  const st2 = new S.TodoStore(f);
  assert.ok(st2.get().items.length >= 1);
  assert.ok(st2.get().nextId > st2.get().items.at(-1).id, 'nextId không được trùng id cũ');
});

test('todos.json hỏng và không có .bak → ném lỗi, không âm thầm ghi đè', () => {
  const f = path.join(tmp(), 'todos.json');
  writeFileSync(f, 'rác', 'utf8');
  assert.throws(() => new S.TodoStore(f));
  assert.equal(readFileSync(f, 'utf8'), 'rác');
});

test('hộp thư: kiểm tra định dạng, bỏ mục lỗi, giữ mục đúng', () => {
  const { inbox, problems } = I.parseInbox({
    version: 1, scannedFrom: 1, scannedUntil: 2, messageCount: 10,
    add: [
      { title: 'Việc đúng', due: '2026-10-01' },
      { title: 'Hạn sai', due: '01/10' },
      { due: '2026-10-01' },
    ],
    close: [{ id: 'x' }, { id: 3, note: 'đã gửi' }],
  });
  assert.equal(inbox.add.length, 2);
  assert.equal(inbox.add[1].due, null, 'hạn sai định dạng → để trống, không đoán');
  assert.equal(inbox.close.length, 1);
  assert.equal(problems.length, 3);
  assert.throws(() => I.parseInbox({ version: 2 }));
  assert.throws(() => I.parseInbox(null));
});

test('gộp hộp thư: thêm, chặn trùng, đóng, mốc quét không bao giờ lùi', () => {
  const st = new S.TodoStore(path.join(tmp(), 'todos.json'));
  st.add({ title: 'Gửi báo giá ống PPR', due: null, source: 'tay' });
  st.patch({ lastScanTs: 5000 });
  const { inbox } = I.parseInbox({
    version: 1, scannedFrom: 100, scannedUntil: 4000, messageCount: 3,
    add: [{ title: 'gửi BÁO GIÁ ống  PPR!', due: null }, { title: 'Họp BCH', due: '2026-09-28' }],
    update: [{ id: 99, due: null }],
    close: [{ id: 1, note: 'Tao đã gửi file lúc 10h' }],
  });
  const r = I.applyInbox(st, inbox);
  assert.equal(r.added.length, 1, 'trùng tên sau khi bỏ dấu/viết hoa → không thêm');
  assert.equal(r.added[0].title, 'Họp BCH');
  assert.equal(r.closed[0].id, 1);
  assert.equal(st.find(1).closedBy, 'ai');
  assert.equal(r.skipped.length, 2, 'trùng tên + sửa #99 không tồn tại');
  assert.equal(st.get().lastScanTs, 5000, 'không lùi mốc quét');
});

test('danh sách hộp thư bỏ qua file .tmp và sắp theo tên', () => {
  const dir = tmp();
  writeFileSync(path.join(dir, '20260926-081500.json'), '{}');
  writeFileSync(path.join(dir, '20260925-081000.json'), '{}');
  writeFileSync(path.join(dir, 'x.tmp.json'), '{}');
  const l = I.listInbox(dir).map((f) => path.basename(f));
  assert.deepEqual(l, ['20260925-081000.json', '20260926-081500.json']);
  I.archiveInbox(path.join(dir, '20260925-081000.json'), 'done');
  assert.ok(existsSync(path.join(dir, 'done', '20260925-081000.json')));
});

function fileWith(items) {
  return { version: 1, nextId: 100, ownerChatId: 1, lastScanTs: null, lastReminderDate: null, lastScanDate: null, items };
}
const mk = (id, due, extra = {}) => ({ id, title: `Việc ${id}`, due, source: 'ai', status: 'open', createdAt: 0, updatedAt: 0, ...extra });

test('chia nhóm: quá hạn / hôm nay / 7 ngày / xa / chưa hạn / đang hoãn', () => {
  const b = R.bucketize([
    mk(1, '2026-09-20'), mk(2, SAT), mk(3, '2026-10-03'), mk(4, '2026-10-04'),
    mk(5, null), mk(6, SAT, { snoozeUntil: '2026-09-27' }), mk(7, SAT, { status: 'done' }),
    mk(8, SAT, { snoozeUntil: SAT }),
  ], SAT);
  assert.deepEqual(b.overdue.map((x) => x.id), [1]);
  assert.deepEqual(b.today.map((x) => x.id), [2, 8], 'hoãn tới hôm nay thì hôm nay hiện lại');
  assert.deepEqual(b.week.map((x) => x.id), [3], '03/10 = hôm nay + 7 → vẫn trong 7 ngày');
  assert.deepEqual(b.far.map((x) => x.id), [4]);
  assert.deepEqual(b.noDue.map((x) => x.id), [5]);
  assert.deepEqual(b.snoozed.map((x) => x.id), [6]);
});

test('bảng nhắc: escape HTML, mỗi việc 1 hàng nút, không vượt 4096 ký tự', () => {
  const items = [mk(1, SAT, { title: '<script> & "x"', quote: 'a<b' })];
  for (let i = 2; i <= 80; i++) items.push(mk(i, '2026-09-29', { title: 'x'.repeat(150), quote: 'q'.repeat(300) }));
  const msgs = R.renderBoard(fileWith(items), SAT);
  assert.ok(msgs.length > 1, 'nhiều việc → tách nhiều tin');
  let rows = 0;
  for (const m of msgs) {
    assert.ok(m.html.length <= 4096, `tin dài ${m.html.length}`);
    assert.ok(m.keyboard.length <= 25);
    rows += m.keyboard.length;
    for (const r of m.keyboard) for (const btn of r) assert.ok(Buffer.byteLength(btn.callback_data) <= 64);
  }
  assert.equal(rows, 80);
  assert.ok(msgs[0].html.includes('&lt;script&gt; &amp; "x"'));
  assert.ok(!msgs[0].html.includes('<script>'));
});

test('bảng trống vẫn gửi được và nói rõ không có việc', () => {
  const [m] = R.renderBoard(fileWith([]), SAT);
  assert.match(m.html, /Không có việc nào/);
  assert.equal(m.keyboard.length, 0);
});

test('xuất Excel: ra file xlsx hợp lệ (zip bắt đầu bằng PK) kể cả sổ trống', async () => {
  const X = await load('xlsx.js');
  const empty = S.emptyTodoFile();
  const buf = X.buildTodoXlsx(empty, SAT);
  assert.equal(buf.subarray(0, 2).toString('latin1'), 'PK');
  const store = new S.TodoStore(path.join(tmp(), 'todos.json'));
  store.add({ title: 'Gửi báo giá <van> & ống', due: SAT, source: 'ai', quote: 'a\u0001b' });
  const buf2 = X.buildTodoXlsx(store.get(), SAT, { summary: 'tóm tắt' });
  assert.ok(buf2.length > buf.length);
});

test('Google Sheet: dựng dữ liệu + áp tick Xong/Bỏ/bỏ tick', async () => {
  const G = await load('gsheet.js');
  const st = new S.TodoStore(path.join(tmp(), 'todos.json'));
  let saves = 0; st.onSave = () => { saves++; };
  st.add({ title: 'Việc A', due: '2026-09-25', source: 'ai' });
  st.add({ title: 'Việc B', due: null, source: 'tay' });
  const p = G.sheetPayload(st.get(), SAT);
  assert.equal(p.open.length, 2);
  assert.equal(p.open[0].groupKey, 'overdue');
  assert.equal(p.open[0].late, 1);
  const n = G.applySheetEvents(st, [
    { ts: 1, id: 1, action: 'done', value: true },
    { ts: 2, id: 2, action: 'drop', value: true },
    { ts: 3, id: 2, action: 'drop', value: false },   // bỏ tick → mở lại
    { ts: 4, id: 99, action: 'done', value: true },   // không có → bỏ qua
  ]);
  assert.equal(n, 3);
  assert.equal(st.find(1).status, 'done');
  assert.equal(st.find(1).closedBy, 'sheet');
  assert.equal(st.find(2).status, 'open');
  assert.ok(saves >= 3);
  assert.equal(G.sheetPayload(st.get(), SAT).closed.length, 1);
});

test('việc bill / thanh toán NCC: nhóm 💰 đứng trên cả ưu tiên, khớp theo tiêu đề', async () => {
  const V = await load('vip.js');
  const G = await load('gsheet.js');
  V.setVipNames(['Trần Văn Bình']);
  try {
    assert.ok(V.isPay({ title: 'Làm hồ sơ thanh toán Vật Tư ABC' }));
    assert.ok(V.isPay({ title: 'Chốt ĐNTT Xe Nâng XYZ' }));
    assert.ok(V.isPay({ title: 'Làm bill đèn LED đơn 21/11' }));
    assert.ok(V.isPay({ title: 'Theo dõi: đội sơn sửa HSTT' }));
    assert.ok(!V.isPay({ title: 'Đặt 2 van giảm áp DN50' }));
    assert.ok(!V.isPay({ title: 'Billboard quảng cáo' }));
    const st = new S.TodoStore(path.join(tmp(), 'todos.json'));
    st.add({ title: 'Việc anh Bình', due: null, source: 'ai', conv: 'Trần Văn Bình Công ty A' });
    st.add({ title: 'Việc thường quá hạn', due: '2026-09-20', source: 'ai', conv: 'Bảo Lê' });
    st.add({ title: 'Làm hồ sơ thanh toán Vật Tư ABC', due: null, source: 'ai', conv: 'Công ty B - Vật Tư ABC' });
    st.add({ title: 'Duyệt bill anh Bình gửi', due: null, source: 'ai', conv: 'Trần Văn Bình Công ty A' });
    const b = R.bucketize(st.get().items, SAT);
    assert.deepEqual(b.pay.map((i) => i.id), [3, 4]);
    assert.deepEqual(b.vip.map((i) => i.id), [1]);
    const p = G.sheetPayload(st.get(), SAT);
    assert.deepEqual(p.open.slice(0, 3).map((o) => o.id), [3, 4, 1]);
    assert.equal(p.open[0].group, '💰 Thanh toán NCC');
    assert.equal(p.open[0].groupKey, 'vip');
    const html = R.renderBoard(st.get(), SAT).map((m) => m.html).join('\n');
    assert.ok(html.indexOf('THANH TOÁN NCC') < html.indexOf('ƯU TIÊN'));
    V.setPayKeywords([]);
    assert.equal(R.bucketize(st.get().items, SAT).pay.length, 0);
  } finally {
    V.setVipNames([]);
    V.setPayKeywords(null);
  }
});

test('việc mua hàng: nhóm 🛒 ngay sau 💰 thanh toán, trên ưu tiên; phân biệt dấu', async () => {
  const V = await load('vip.js');
  const G = await load('gsheet.js');
  V.setVipNames(['Trần Văn Bình']);
  try {
    assert.ok(V.isBuy({ title: 'Đặt 2 van giảm áp DN50 cho anh Nam' }));
    assert.ok(V.isBuy({ title: 'Hỏi giá ống HDPE D300' }));
    assert.ok(V.isBuy({ title: 'Theo dõi: cửa hàng B giao 57 vòi xịt' }));
    assert.ok(V.isBuy({ title: 'Chốt NCC que dò mực nước' }));
    assert.ok(!V.isBuy({ title: 'Hỏi nắp che mưa' }));
    assert.ok(!V.isBuy({ title: 'Chị Hoa (Cty Đạt XYZ) gửi hình' }));
    assert.ok(!V.isBuy({ title: 'Thay thanh đồng nối đất' }));
    assert.ok(!V.isBuy({ title: 'Chào giá phát sinh cho anh Nam' }));
    const st = new S.TodoStore(path.join(tmp(), 'todos.json'));
    st.add({ title: 'Việc anh Bình', due: null, source: 'ai', conv: 'Trần Văn Bình Công ty A' });
    st.add({ title: 'Đặt hàng vật tư xưởng', due: null, source: 'ai', conv: 'NHÓM ĐẶT HÀNG' });
    st.add({ title: 'Làm hồ sơ thanh toán Vật Tư ABC', due: null, source: 'ai', conv: 'Vật Tư ABC' });
    st.add({ title: 'Việc thường', due: null, source: 'ai', conv: 'Bảo Lê' });
    const b = R.bucketize(st.get().items, SAT);
    assert.deepEqual(b.pay.map((i) => i.id), [3]);
    assert.deepEqual(b.buy.map((i) => i.id), [2]);
    assert.deepEqual(b.vip.map((i) => i.id), [1]);
    const p = G.sheetPayload(st.get(), SAT);
    assert.deepEqual(p.open.slice(0, 4).map((o) => o.id), [3, 2, 1, 4]);
    assert.equal(p.open[1].group, '🛒 Mua hàng');
    const html = R.renderBoard(st.get(), SAT).map((m) => m.html).join('\n');
    assert.ok(html.indexOf('THANH TOÁN NCC') < html.indexOf('MUA HÀNG'));
    assert.ok(html.indexOf('MUA HÀNG') < html.indexOf('ƯU TIÊN'));
    V.setBuyKeywords([]);
    assert.equal(R.bucketize(st.get().items, SAT).buy.length, 0);
  } finally {
    V.setVipNames([]);
    V.setBuyKeywords(null);
  }
});

test('người quan trọng: việc của người trong danh sách luôn đứng đầu bảng', async () => {
  const V = await load('vip.js');
  V.setVipNames(['Trần Văn Bình', 'Công ty B - Lan']);
  try {
    assert.ok(V.isVip({ conv: 'Trần Văn Bình Công ty A' }));
    assert.ok(V.isVip({ from: 'Công ty B - Lan', conv: 'NHÓM ĐẶT HÀNG' }));
    assert.ok(!V.isVip({ from: 'Minh Lan', conv: 'Lan can tầng 3' }));
    assert.ok(!V.isVip({ from: 'Thái Bình' }));
    const st = new S.TodoStore(path.join(tmp(), 'todos.json'));
    st.add({ title: 'Việc thường quá hạn', due: '2026-09-20', source: 'ai', conv: 'Bảo Lê' });
    st.add({ title: 'Việc anh Bình chưa rõ hạn', due: null, source: 'ai', conv: 'Trần Văn Bình Công ty A' });
    const b = R.bucketize(st.get().items, SAT);
    assert.deepEqual(b.vip.map((i) => i.id), [2]);
    assert.deepEqual(b.overdue.map((i) => i.id), [1]);
    const html = R.renderBoard(st.get(), SAT).map((m) => m.html).join('\n');
    assert.ok(html.indexOf('ƯU TIÊN') < html.indexOf('QUÁ HẠN'));
  } finally {
    V.setVipNames([]);
  }
});
