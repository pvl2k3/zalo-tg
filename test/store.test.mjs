/**
 * Test cho store.ts — an toàn dữ liệu và các bug đã sửa ở Đợt 1 & Đợt 3.
 *
 * Chạy: npm test   (dùng bộ test có sẵn của Node, KHÔNG cần cài thêm gì)
 * Yêu cầu: đã chạy `npm run build` trước.
 *
 * Test tự tạo thư mục dữ liệu tạm riêng, KHÔNG đụng vào data/ thật.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STORE = path.resolve(HERE, '..', 'dist', 'store.js');
/**
 * BẮT BUỘC đổi sang dạng URL trước khi import().
 * Trên Linux thì "/duong/dan/store.js" tình cờ vẫn chạy, nhưng trên Windows
 * "C:\..." không phải URL hợp lệ và Node báo ERR_UNSUPPORTED_ESM_URL_SCHEME.
 */
const STORE_URL = pathToFileURL(STORE).href;

const DATA_DIR = mkdtempSync(path.join(tmpdir(), 'zalo-tg-test-'));
process.env.TG_TOKEN = '0:test';
process.env.TG_GROUP_ID = '-1001234567890';
process.env.DATA_DIR = DATA_DIR;
process.env.ZALO_CREDENTIALS_PATH = path.join(DATA_DIR, 'creds.json');

const S = await import(STORE_URL);

const quote = (msgId) => ({
  msgId, cliMsgId: '', uidFrom: 'u1', ts: '1', msgType: 'webchat',
  content: 'xin chào', ttl: 0, propertyExt: undefined, zaloId: 'g1', threadType: 1,
});

// ── Đợt 1: msgId="0" ─────────────────────────────────────────────────────────

test('msgId="0" không được dùng làm khoá', () => {
  S.msgStore.save(1001, ['0'], quote('0'));
  assert.equal(S.msgStore.getTgMsgId('0'), undefined);
  S.msgStore.save(1002, ['0'], quote('0'));
  assert.equal(S.msgStore.getTgMsgId('0'), undefined, 'tin thứ hai vẫn không được tra ra tin thứ nhất');
});

test('msgId="0" vẫn giữ được quote để trả lời từ Telegram sang Zalo', () => {
  S.msgStore.save(1003, ['0'], quote('0'));
  assert.ok(S.msgStore.getQuote(1003), 'quote phải còn dù msgId không hợp lệ');
});

test('msgId hợp lệ tra ra đúng tin', () => {
  S.msgStore.save(2001, ['8000000000001'], quote('8000000000001'));
  assert.equal(S.msgStore.getTgMsgId('8000000000001'), 2001);
});

test('isValidZaloMsgId lọc đúng', () => {
  for (const bad of ['0', '-1', '', '  ', 'abc', 'ab123', null, undefined]) {
    assert.equal(S.isValidZaloMsgId(bad), false, `phải loại: ${JSON.stringify(bad)}`);
  }
  assert.equal(S.isValidZaloMsgId('8000000000001'), true);
});

test('sentMsgStore: msgId="0" không làm bot nuốt tin người dùng tự gõ trên Zalo', () => {
  S.sentMsgStore.save(3001, { msgId: '0', zaloId: 'g1', threadType: 1 });
  assert.equal(S.sentMsgStore.getByZaloMsgId('0'), undefined);
  S.sentMsgStore.save(3002, { msgId: '9999999999999', zaloId: 'g1', threadType: 1 });
  assert.equal(S.sentMsgStore.getByZaloMsgId('9999999999999'), 3002);
});

// ── Đợt 1: eviction không xoá nhầm ───────────────────────────────────────────

test('đẩy nhiều key không làm hỏng giới hạn của hai cache (LRU độc lập)', () => {
  for (let i = 0; i < 25000; i++) {
    const id = String(7000000000000 + i);
    S.msgStore.save(500000 + i, [id], quote(id));
  }
  const st = S.msgStore.stats();
  assert.ok(st.keys <= 20000, `keys=${st.keys}`);
  assert.ok(st.quotes <= 3000, `quotes=${st.quotes}`);
});

// ── Đợt 3: userCache theo nhóm ───────────────────────────────────────────────

test('tên trùng ở hai nhóm khác nhau không tag nhầm người', () => {
  S.userCache.saveInGroup('nhomA', 'uid_A', 'Anh Tuấn');
  S.userCache.saveInGroup('nhomB', 'uid_B', 'Anh Tuấn');
  assert.equal(S.userCache.resolveByName('Anh Tuấn', 'nhomA'), 'uid_A');
  assert.equal(S.userCache.resolveByName('Anh Tuấn', 'nhomB'), 'uid_B');
});

test('gõ không dấu vẫn khớp tên có dấu', () => {
  assert.equal(S.userCache.resolveByName('anh tuan', 'nhomA'), 'uid_A');
});

test('nạp nhóm lớn không đẩy nhóm khác ra khỏi cache', () => {
  for (let i = 0; i < 3000; i++) S.userCache.saveInGroup('nhomA', 'u' + i, 'Người ' + i);
  assert.ok(S.userCache.groupSize('nhomA') > 2000);
  assert.equal(S.userCache.resolveByName('Anh Tuấn', 'nhomB'), 'uid_B', 'nhóm B không được mất');
});

test('hasGroup phân biệt được nhóm đã nạp và chưa nạp', () => {
  assert.equal(S.userCache.hasGroup('nhomA'), true);
  assert.equal(S.userCache.hasGroup('nhomChuaCo'), false);
});

// ── Đợt 3: pollStore sống qua restart ────────────────────────────────────────

test('bình chọn được ghi xuống đĩa và đọc lại được ở tiến trình mới', () => {
  S.pollStore.save({
    pollId: 777, zaloGroupId: 'g1', tgPollMsgId: 10, tgPollUUID: 'uuid-777',
    tgScoreMsgId: 11, tgThreadId: 5,
    options: [{ option_id: 0, content: 'A' }, { option_id: 1, content: 'B' }],
  });
  S.pollStore.flushSync();
  assert.ok(existsSync(path.join(DATA_DIR, 'polls.json')));

  // Đọc lại trong một tiến trình Node HOÀN TOÀN MỚI
  const script = `
    process.env.TG_TOKEN='0:test'; process.env.TG_GROUP_ID='-1001234567890';
    process.env.DATA_DIR=${JSON.stringify(DATA_DIR)};
    process.env.ZALO_CREDENTIALS_PATH=${JSON.stringify(path.join(DATA_DIR, 'c.json'))};
    const S = await import(${JSON.stringify(STORE_URL)});
    const e = S.pollStore.getByPollId(777);
    console.log(JSON.stringify({ found: !!e, byUuid: !!S.pollStore.getByTgPollUUID('uuid-777') }));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  const line = r.stdout.trim().split('\n').pop();
  assert.deepEqual(JSON.parse(line), { found: true, byUuid: true });
});

// ── Đợt 1: an toàn dữ liệu khi file hỏng ─────────────────────────────────────

test('file chính hỏng → khôi phục từ .bak, KHÔNG khởi động lại với 0 topic', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'zalo-tg-recover-'));
  const topicsFile = path.join(dir, 'topics.json');
  const run = (topicId) => {
    const script = `
      process.env.TG_TOKEN='0:test'; process.env.TG_GROUP_ID='-1001234567890';
      process.env.DATA_DIR=${JSON.stringify(dir)};
      process.env.ZALO_CREDENTIALS_PATH=${JSON.stringify(path.join(dir, 'c.json'))};
      const { store } = await import(${JSON.stringify(STORE_URL)});
      const id = ${JSON.stringify(topicId)};
      if (id) store.set({ topicId: id, zaloId: 'z' + id, type: 1, name: 'Nhóm ' + id });
      console.log('COUNT=' + store.all().length);
    `;
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  };

  // Lần ghi ĐẦU TIÊN chưa có file cũ nên chưa có gì để sao lưu — đúng như thiết kế.
  assert.match(run(42).stdout, /COUNT=1/);
  assert.equal(existsSync(topicsFile + '.bak'), false, 'lần ghi đầu chưa cần .bak');

  // Lần ghi THỨ HAI mới tạo .bak (là bản tốt của lần ghi trước)
  assert.match(run(43).stdout, /COUNT=2/);
  assert.ok(existsSync(topicsFile + '.bak'), 'phải tạo bản .bak từ lần ghi thứ hai');

  writeFileSync(topicsFile, '{"topics":{"1":{"cut', 'utf8');   // làm hỏng file chính
  const r = run(0);
  assert.match(r.stdout, /COUNT=1/, 'khôi phục từ .bak (bản trước khi ghi topic 43)');
  assert.match(r.stderr + r.stdout, /KHÔI PHỤC/, 'phải báo là đã khôi phục');
  assert.doesNotMatch(readFileSync(topicsFile, 'utf8'), /cut$/, 'phải tự ghi đè lại file chính');

  rmSync(dir, { recursive: true, force: true });
});

test('cả file chính lẫn .bak đều hỏng → DỪNG HẲN chứ không chạy tiếp với dữ liệu rỗng', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'zalo-tg-fatal-'));
  writeFileSync(path.join(dir, 'topics.json'), 'rác', 'utf8');
  writeFileSync(path.join(dir, 'topics.json.bak'), 'rác', 'utf8');
  const script = `
    process.env.TG_TOKEN='0:test'; process.env.TG_GROUP_ID='-1001234567890';
    process.env.DATA_DIR=${JSON.stringify(dir)};
    process.env.ZALO_CREDENTIALS_PATH=${JSON.stringify(path.join(dir, 'c.json'))};
    const { store } = await import(${JSON.stringify(STORE_URL)});
    console.log('COUNT=' + store.all().length);
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.notEqual(r.status, 0, 'phải thoát với mã lỗi');
  assert.doesNotMatch(r.stdout, /COUNT=/, 'tuyệt đối không được chạy tiếp');
  rmSync(dir, { recursive: true, force: true });
});

test.after(() => rmSync(DATA_DIR, { recursive: true, force: true }));
