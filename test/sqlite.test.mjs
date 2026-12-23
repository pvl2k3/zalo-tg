/**
 * Test cho kho lưu tin nhắn bằng SQLite (src/msgdb.ts).
 *
 * Chạy: npm test
 * Nếu Node không hỗ trợ `node:sqlite` thì toàn bộ test ở đây tự bỏ qua (skip)
 * và bot vẫn chạy được bằng bản JSON — đó chính là hành vi mong muốn.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const toUrl = (p) => pathToFileURL(path.resolve(HERE, '..', 'dist', p)).href;

// Node có node:sqlite không?
let sqliteAvailable = true;
try { await import('node:sqlite'); } catch { sqliteAvailable = false; }

const opts = { skip: sqliteAvailable ? false : 'Node nay khong co node:sqlite' };

const quote = (msgId) => ({
  msgId, cliMsgId: '', uidFrom: 'u1', ts: '1', msgType: 'webchat',
  content: 'xin chào', ttl: 0, propertyExt: undefined, zaloId: 'g1', threadType: 1,
});

test('mở được cơ sở dữ liệu và lưu/đọc đúng', opts, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'zalo-db-'));
  const { openMsgDb } = await import(toUrl('msgdb.js'));
  const db = await openMsgDb(dir);
  assert.ok(db, 'phải mở được');

  db.saveMapping(100, ['8000000000001', '8000000000002'], quote('8000000000001'));
  assert.equal(db.getTgMsgId('8000000000001'), 100);
  assert.equal(db.getTgMsgId('8000000000002'), 100, 'realMsgId cũng phải tra ra');
  assert.equal(db.getTgMsgId('khong-co'), undefined);
  assert.equal(db.getQuote(100).msgId, '8000000000001');
  assert.equal(db.getQuote(999), undefined);

  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('dữ liệu còn nguyên sau khi đóng và mở lại (khác hẳn cache trong RAM)', opts, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'zalo-db-'));
  const { openMsgDb } = await import(toUrl('msgdb.js'));

  let db = await openMsgDb(dir);
  db.saveMapping(200, ['7000000000001'], quote('7000000000001'));
  db.close();

  db = await openMsgDb(dir);
  assert.equal(db.getTgMsgId('7000000000001'), 200);
  assert.equal(db.getQuote(200).content, 'xin chào');
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('giữ được 20.000 tin — gấp nhiều lần giới hạn 3.000 của bản JSON', opts, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'zalo-db-'));
  const { openMsgDb } = await import(toUrl('msgdb.js'));
  const db = await openMsgDb(dir);

  for (let i = 0; i < 20000; i++) {
    const id = String(9000000000000 + i);
    db.saveMapping(300000 + i, [id], quote(id));
  }
  const st = db.stats();
  assert.ok(st.keys >= 20000, `keys=${st.keys}`);
  assert.ok(st.quotes >= 20000, `quotes=${st.quotes}`);

  // Tin ĐẦU TIÊN vẫn tra được — đây chính là điều bản JSON không làm nổi
  assert.equal(db.getTgMsgId('9000000000000'), 300000);
  assert.ok(db.getQuote(300000), 'quote của tin đầu tiên vẫn còn');

  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('tự chuyển dữ liệu từ synced_msgs.json cũ sang SQLite', opts, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'zalo-db-'));
  const jsonFile = path.join(dir, 'synced_msgs.json');
  writeFileSync(jsonFile, JSON.stringify({
    version: 2,
    keys:   [['8000000000001', 500], ['8000000000132', 501]],
    quotes: [[500, quote('8000000000001')], [501, quote('8000000000132')]],
  }), 'utf8');

  const { openMsgDb } = await import(toUrl('msgdb.js'));
  const db = await openMsgDb(dir);

  assert.equal(db.getTgMsgId('8000000000001'), 500, 'ánh xạ cũ phải chuyển sang');
  assert.equal(db.getQuote(501).msgId, '8000000000132');
  assert.equal(existsSync(jsonFile), false, 'file cũ phải được đổi tên');
  assert.ok(existsSync(jsonFile + '.migrated'), 'nhưng vẫn giữ lại để đối chiếu');

  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('chuyển dữ liệu: giữ TẤT CẢ khoá hợp lệ, kể cả khoá không có quote', opts, async () => {
  // Bản đầu chỉ chuyển khoá NÀO CÓ quote đi kèm nên phần lớn khoá bị mất oan.
  const dir = mkdtempSync(path.join(tmpdir(), 'zalo-db-'));
  writeFileSync(path.join(dir, 'synced_msgs.json'), JSON.stringify({
    version: 1,
    keyOrder: [
      ['8000000000001', 500],   // có quote
      ['8000000000132', 501],   // KHÔNG có quote — vẫn phải giữ
      ['8000000000133', 502],   // KHÔNG có quote — vẫn phải giữ
      ['0', 503],               // khoá rác — phải loại
      ['0', 504],               // khoá rác — phải loại
      ['', 505],                // khoá rác — phải loại
    ],
    tgToQuote: [[500, quote('8000000000001')]],
  }), 'utf8');

  const { openMsgDb } = await import(toUrl('msgdb.js'));
  const db = await openMsgDb(dir);

  assert.equal(db.getTgMsgId('8000000000001'), 500);
  assert.equal(db.getTgMsgId('8000000000132'), 501, 'khoá không có quote vẫn phải giữ');
  assert.equal(db.getTgMsgId('8000000000133'), 502, 'khoá không có quote vẫn phải giữ');
  assert.equal(db.getTgMsgId('0'), undefined, 'khoá rác "0" tuyệt đối không được vào DB');
  assert.equal(db.stats().keys, 3, 'đúng 3 khoá hợp lệ, không dính khoá rác');

  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('msgStore dùng SQLite và hành vi lọc msgId="0" vẫn y như cũ', opts, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'zalo-store-sqlite-'));
  process.env.TG_TOKEN = '0:test';
  process.env.TG_GROUP_ID = '-1001234567890';
  process.env.DATA_DIR = dir;
  process.env.ZALO_CREDENTIALS_PATH = path.join(dir, 'c.json');

  const S = await import(toUrl('store.js'));
  await S.initMsgDb();
  assert.equal(S.msgStore.backend(), 'sqlite', 'phải đang dùng SQLite');

  // msgId rác vẫn bị loại, nhưng quote vẫn giữ được (giống hệt bản JSON)
  S.msgStore.save(1001, ['0'], quote('0'));
  assert.equal(S.msgStore.getTgMsgId('0'), undefined);
  assert.ok(S.msgStore.getQuote(1001), 'quote vẫn phải lưu được');

  S.msgStore.save(2001, ['8000000000001'], quote('8000000000001'));
  assert.equal(S.msgStore.getTgMsgId('8000000000001'), 2001);

  S.closeMsgDb();
  rmSync(dir, { recursive: true, force: true });
});
