import { existsSync, readFileSync, renameSync } from 'fs';
import path from 'path';
import type { ZaloQuoteData } from './store.js';
import { isValidZaloMsgId } from './utils/zalo-id.js';

/**
 * Lưu ánh xạ tin nhắn Zalo ↔ Telegram bằng SQLite.
 *
 * VÌ SAO CẦN:
 * Bản JSON phải ghi lại TOÀN BỘ file mỗi lần lưu, nên buộc phải giới hạn ~3.000
 * quote — tức là chỉ trả lời (reply) được những tin trong khoảng 1-2 ngày gần
 * nhất. Cũ hơn thì tin gửi sang Zalo mất dấu trả lời. SQLite ghi từng dòng nên
 * giữ được hàng trăm nghìn tin mà không tốn thêm gì.
 *
 * KHÔNG CẦN CÀI THÊM THƯ VIỆN: dùng `node:sqlite` có sẵn trong Node.
 * Cần Node 22.13 trở lên thì chạy thẳng, không cần cờ.
 * Nếu chạy trên Node cũ không có `node:sqlite`, hàm openMsgDb() trả về null và
 * store.ts tự động quay về bản JSON — bot vẫn chạy bình thường.
 */

export interface MsgDb {
  saveMapping(tgMsgId: number, zaloMsgIds: string[], quote: ZaloQuoteData): void;
  getTgMsgId(zaloMsgId: string): number | undefined;
  getQuote(tgMsgId: number): ZaloQuoteData | undefined;
  stats(): { keys: number; quotes: number };
  close(): void;
}

/** Giữ tối đa bao nhiêu tin. 200k ≈ vài tháng lưu lượng, file chỉ vài chục MB. */
const MAX_MESSAGES = 200_000;
/** Cứ sau bao nhiêu lần ghi thì dọn bớt tin cũ (dọn mỗi lần thì tốn vô ích). */
const PRUNE_EVERY = 500;

type SqliteDb = any;

/**
 * Mở (hoặc tạo) cơ sở dữ liệu. Trả về null nếu Node không hỗ trợ `node:sqlite`
 * hoặc file hỏng — khi đó store.ts dùng bản JSON.
 */
export async function openMsgDb(dataDir: string): Promise<MsgDb | null> {
  let DatabaseSync: new (p: string) => SqliteDb;
  try {
    // Tên module để trong BIẾN, không viết thẳng vào import().
    // Lý do: gói @types/node của dự án (v20) chưa khai báo 'node:sqlite' nên
    // viết thẳng sẽ làm TypeScript báo lỗi biên dịch. Để trong biến thì
    // TypeScript bỏ qua, còn lúc chạy Node vẫn nạp bình thường.
    // Node cũ không có module này → nhảy xuống catch và dùng bản JSON.
    const moduleName = 'node:sqlite';
    const mod = await import(moduleName) as { DatabaseSync?: new (p: string) => SqliteDb };
    if (typeof mod.DatabaseSync !== 'function') {
      console.warn('[MsgDb] node:sqlite không khả dụng — dùng bản JSON.');
      return null;
    }
    DatabaseSync = mod.DatabaseSync;
  } catch {
    console.warn('[MsgDb] Node không hỗ trợ node:sqlite — dùng bản JSON.');
    return null;
  }

  const file = path.resolve(dataDir, 'messages.db');
  let db: SqliteDb;
  try {
    db = new DatabaseSync(file);
    // WAL: đọc và ghi không chặn nhau; synchronous=NORMAL đủ an toàn và nhanh
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS msg_key (
        zalo_msg_id TEXT PRIMARY KEY,
        tg_msg_id   INTEGER NOT NULL,
        created_at  INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS quote (
        tg_msg_id  INTEGER PRIMARY KEY,
        data       TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_msg_key_created ON msg_key(created_at);
      CREATE INDEX IF NOT EXISTS idx_quote_created   ON quote(created_at);
    `);
  } catch (err) {
    console.error('[MsgDb] Không mở được messages.db, dùng bản JSON:', err);
    return null;
  }

  const insKey = db.prepare(
    'INSERT INTO msg_key (zalo_msg_id, tg_msg_id, created_at) VALUES (?, ?, ?) ' +
    'ON CONFLICT(zalo_msg_id) DO UPDATE SET tg_msg_id = excluded.tg_msg_id, created_at = excluded.created_at',
  );
  const insQuote = db.prepare(
    'INSERT INTO quote (tg_msg_id, data, created_at) VALUES (?, ?, ?) ' +
    'ON CONFLICT(tg_msg_id) DO UPDATE SET data = excluded.data, created_at = excluded.created_at',
  );
  const selKey   = db.prepare('SELECT tg_msg_id FROM msg_key WHERE zalo_msg_id = ?');
  const selQuote = db.prepare('SELECT data FROM quote WHERE tg_msg_id = ?');
  const cntKey   = db.prepare('SELECT COUNT(*) AS n FROM msg_key');
  const cntQuote = db.prepare('SELECT COUNT(*) AS n FROM quote');
  const pruneKey = db.prepare(
    'DELETE FROM msg_key WHERE zalo_msg_id IN (SELECT zalo_msg_id FROM msg_key ORDER BY created_at DESC LIMIT -1 OFFSET ?)',
  );
  const pruneQuote = db.prepare(
    'DELETE FROM quote WHERE tg_msg_id IN (SELECT tg_msg_id FROM quote ORDER BY created_at DESC LIMIT -1 OFFSET ?)',
  );

  let writesSincePrune = 0;

  const impl: MsgDb = {
    saveMapping(tgMsgId, zaloMsgIds, quote) {
      const now = Date.now();
      try {
        for (const id of zaloMsgIds) insKey.run(id, tgMsgId, now);
        insQuote.run(tgMsgId, JSON.stringify(quote), now);
      } catch (err) {
        console.warn('[MsgDb] Lỗi khi ghi:', err);
        return;
      }
      if (++writesSincePrune >= PRUNE_EVERY) {
        writesSincePrune = 0;
        try {
          pruneKey.run(MAX_MESSAGES);
          pruneQuote.run(MAX_MESSAGES);
        } catch (err) { console.warn('[MsgDb] Lỗi khi dọn tin cũ:', err); }
      }
    },

    getTgMsgId(zaloMsgId) {
      try {
        const row = selKey.get(zaloMsgId) as { tg_msg_id?: number } | undefined;
        return row?.tg_msg_id;
      } catch { return undefined; }
    },

    getQuote(tgMsgId) {
      try {
        const row = selQuote.get(tgMsgId) as { data?: string } | undefined;
        return row?.data ? (JSON.parse(row.data) as ZaloQuoteData) : undefined;
      } catch { return undefined; }
    },

    stats() {
      try {
        return {
          keys:   (cntKey.get()   as { n: number }).n,
          quotes: (cntQuote.get() as { n: number }).n,
        };
      } catch { return { keys: 0, quotes: 0 }; }
    },

    close() {
      try { db.close(); } catch { /* đang thoát rồi */ }
    },
  };

  migrateFromJson(dataDir, {
    putKey:   (zaloMsgId, tgMsgId, ts) => { insKey.run(zaloMsgId, tgMsgId, ts); },
    putQuote: (tgMsgId, data, ts)      => { insQuote.run(tgMsgId, data, ts); },
  });

  const s = impl.stats();
  console.log(`[MsgDb] SQLite sẵn sàng: ${s.keys} khoá + ${s.quotes} quote (${file})`);
  return impl;
}

/** Ghi trực tiếp từng bảng — chỉ dùng cho việc chuyển dữ liệu cũ. */
interface RawWriter {
  putKey(zaloMsgId: string, tgMsgId: number, ts: number): void;
  putQuote(tgMsgId: number, data: string, ts: number): void;
}

/**
 * Chuyển dữ liệu từ synced_msgs.json (bản cũ) sang SQLite, một lần duy nhất.
 * Xong thì đổi tên file cũ thành .migrated để không nhập lại lần sau — vẫn giữ
 * file lại phòng khi cần đối chiếu.
 */
function migrateFromJson(dataDir: string, w: RawWriter): void {
  const jsonFile = path.resolve(dataDir, 'synced_msgs.json');
  if (!existsSync(jsonFile)) return;

  try {
    const raw = JSON.parse(readFileSync(jsonFile, 'utf8')) as {
      version?: number;
      keys?:      [string, number][];
      quotes?:    [number, ZaloQuoteData][];
      keyOrder?:  [string, number][];       // định dạng v1
      tgToQuote?: [number, ZaloQuoteData][];// định dạng v1
    };
    const keys   = raw.keys   ?? raw.keyOrder  ?? [];
    const quotes = raw.quotes ?? raw.tgToQuote ?? [];
    if (keys.length === 0 && quotes.length === 0) return;

    const now = Date.now();

    // Khoá và quote được chuyển ĐỘC LẬP với nhau.
    //
    // Bản đầu tiên của hàm này chỉ chuyển khoá NÀO CÓ quote đi kèm, nên
    // phần lớn khoá hợp lệ bị mất oan.
    // Khoá không có quote vẫn có ích: dùng để nối chuỗi trả lời chiều Zalo→TG
    // và để /sync_history biết tin nào đã đồng bộ rồi.
    let movedKeys = 0, skippedKeys = 0;
    for (const [zaloId, tgId] of keys) {
      if (typeof tgId !== 'number' || tgId <= 0) { skippedKeys++; continue; }
      // Lọc khoá rác ("0", rỗng…) — nếu không chúng sẽ chui vào cả SQLite
      if (!isValidZaloMsgId(zaloId)) { skippedKeys++; continue; }
      w.putKey(String(zaloId).trim(), tgId, now);
      movedKeys++;
    }

    let movedQuotes = 0;
    for (const [tgId, q] of quotes) {
      if (typeof tgId !== 'number' || !q) continue;
      w.putQuote(tgId, JSON.stringify(q), now);
      movedQuotes++;
    }

    renameSync(jsonFile, `${jsonFile}.migrated`);
    console.log(
      `[MsgDb] Đã chuyển ${movedKeys} khoá + ${movedQuotes} quote sang SQLite` +
      (skippedKeys > 0 ? ` (bỏ ${skippedKeys} khoá rác)` : '') + '.',
    );
  } catch (err) {
    console.warn('[MsgDb] Không chuyển được dữ liệu cũ (bỏ qua, bắt đầu rỗng):', err);
  }
}
