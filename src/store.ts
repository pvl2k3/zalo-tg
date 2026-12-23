import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, copyFileSync, statSync } from 'fs';
import { writeFile, copyFile, rename, mkdir } from 'fs/promises';
import path from 'path';
import { config } from './config.js';
import { isValidZaloMsgId } from './utils/zalo-id.js';

// ── Atomic JSON persistence ───────────────────────────────────────────────────
// Trước đây dùng writeFileSync trực tiếp lên file chính: mất điện / kill process
// giữa lúc ghi làm file JSON cụt, và load() nuốt lỗi trả về object rỗng
// → mất toàn bộ mapping topic (hàng trăm topic) và bot tự tạo lại topic trùng.
//
// Quy trình an toàn:
//   1. ghi ra <file>.tmp
//   2. copy <file> hiện tại sang <file>.bak (bản tốt gần nhất)
//   3. rename <file>.tmp → <file>  (atomic trên cùng ổ đĩa, kể cả Windows)

function writeJsonAtomic(filePath: string, json: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  const bak = `${filePath}.bak`;
  writeFileSync(tmp, json, 'utf8');
  if (existsSync(filePath)) {
    try { copyFileSync(filePath, bak); } catch { /* bak là best-effort */ }
  }
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    // Windows: rename có thể fail EPERM/EBUSY nếu file đang bị process khác giữ
    // (antivirus, editor, backup agent). Thà ghi đè trực tiếp còn hơn mất dữ liệu —
    // vẫn còn .bak vừa tạo ở trên để cứu nếu lần ghi này bị cắt ngang.
    console.warn(`[Store] rename ${tmp} → ${filePath} thất bại, ghi đè trực tiếp:`, err);
    writeFileSync(filePath, json, 'utf8');
  }
}

/**
 * Bản BẤT ĐỒNG BỘ của writeJsonAtomic.
 *
 * Dùng cho các file ghi thường xuyên (synced_msgs.json ~4 MB, cứ vài giây một
 * lần). writeFileSync chặn toàn bộ event loop trong lúc ghi — bot đứng hình,
 * tin nhắn đến bị treo lại. Bản async nhường CPU cho việc khác trong lúc chờ đĩa.
 *
 * Vẫn giữ nguyên đảm bảo an toàn: ghi .tmp → sao lưu .bak → rename atomic.
 */
async function writeJsonAtomicAsync(filePath: string, json: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  const bak = `${filePath}.bak`;
  await writeFile(tmp, json, 'utf8');
  if (existsSync(filePath)) {
    try { await copyFile(filePath, bak); } catch { /* bak là best-effort */ }
  }
  try {
    await rename(tmp, filePath);
  } catch (err) {
    console.warn(`[Store] rename ${tmp} → ${filePath} thất bại, ghi đè trực tiếp:`, err);
    await writeFile(filePath, json, 'utf8');
  }
}

/**
 * Đọc JSON an toàn: file chính hỏng → thử .bak → cả 2 hỏng thì THROW.
 *
 * Không bao giờ trả về giá trị rỗng khi file tồn tại nhưng parse lỗi — im lặng
 * bắt đầu lại từ số 0 nguy hiểm hơn nhiều so với việc bot không khởi động được.
 *
 * @returns `{ data: undefined }` CHỈ khi cả file chính lẫn .bak đều không tồn tại (lần chạy đầu).
 *          `recovered = true` nghĩa là đã phải đọc từ .bak → caller nên ghi đè lại file chính ngay.
 */
function readJsonSafe<T>(filePath: string, label: string): { data?: T; recovered: boolean } {
  const bak = `${filePath}.bak`;
  const mainExists = existsSync(filePath);
  const bakExists  = existsSync(bak);

  if (!mainExists && !bakExists) return { recovered: false };

  if (mainExists) {
    try {
      return { data: JSON.parse(readFileSync(filePath, 'utf8')) as T, recovered: false };
    } catch (err) {
      console.error(`[Store] ${label}: file chính hỏng (${filePath}):`, err);
    }
  }

  if (bakExists) {
    try {
      const data = JSON.parse(readFileSync(bak, 'utf8')) as T;
      const size = (() => { try { return statSync(bak).size; } catch { return 0; } })();
      console.warn(`[Store] ${label}: ĐÃ KHÔI PHỤC từ bản backup ${bak} (${size} bytes) — ` +
                   `đang ghi đè lại file chính.`);
      return { data, recovered: true };
    } catch (err) {
      console.error(`[Store] ${label}: bản backup cũng hỏng (${bak}):`, err);
    }
  }

  throw new Error(
    `[Store] ${label}: KHÔNG đọc được ${filePath} lẫn ${bak}. ` +
    `Dừng bot để tránh mất dữ liệu — hãy khôi phục file thủ công rồi chạy lại.`,
  );
}

/** msgId hợp lệ của Zalo — định nghĩa nằm ở utils/zalo-id.ts (msgdb.ts cũng dùng). */
export { isValidZaloMsgId } from './utils/zalo-id.js';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface TopicEntry {
  topicId: number;
  zaloId:  string;   // threadId (UID for DMs, groupId for groups)
  type:    0 | 1;    // 0 = ThreadType.User, 1 = ThreadType.Group
  name:    string;   // contact name or group name
  /**
   * Mốc thời gian (ms) phát hiện topic này ĐÃ BỊ XOÁ trên Telegram.
   * Có trường này → bot ngừng chuyển tin Zalo của hội thoại vào topic
   * (xem noteTopicSendError trong zalo/handler.ts). Tạo topic mới cho hội
   * thoại bằng /search thì mapping mới thay thế và mọi thứ chạy lại.
   */
  dead?:   number;
}

interface StoreData {
  /** topicId (as string key) → entry */
  topics:    Record<string, TopicEntry>;
  /** `${type}:${zaloId}` → topicId */
  zaloIndex: Record<string, number>;
}

// ── Internal ──────────────────────────────────────────────────────────────────

const filePath = path.resolve(config.dataDir, 'topics.json');

function load(): StoreData {
  const { data, recovered } = readJsonSafe<StoreData>(filePath, 'topics.json');
  if (!data) return { topics: {}, zaloIndex: {} };
  // Chuẩn hoá phòng trường hợp file thiếu field
  const topics    = data.topics    ?? {};
  const zaloIndex = data.zaloIndex ?? {};
  console.log(`[Store] Loaded ${Object.keys(topics).length} topic mappings từ ${filePath}`);
  const result: StoreData = { topics, zaloIndex };
  // Tự chữa: file chính đang hỏng, ghi đè ngay bằng dữ liệu vừa cứu từ .bak
  if (recovered) {
    try { persist(result); } catch (err) { console.error('[Store] Ghi đè topics.json sau khôi phục thất bại:', err); }
  }
  return result;
}

function persist(data: StoreData): void {
  writeJsonAtomic(filePath, JSON.stringify(data, null, 2));
}

function zaloKey(zaloId: string, type: 0 | 1): string {
  return `${type}:${zaloId}`;
}

// ── Public API ────────────────────────────────────────────────────────────────

let _data: StoreData = load();

export const store = {
  /** Find an existing Telegram topic ID for a given Zalo conversation. */
  getTopicByZalo(zaloId: string, type: 0 | 1): number | undefined {
    return _data.zaloIndex[zaloKey(zaloId, type)];
  },

  /** Look up the Zalo conversation linked to a Telegram topic. */
  getEntryByTopic(topicId: number): TopicEntry | undefined {
    return _data.topics[String(topicId)];
  },

  /** Persist a new topic ↔ Zalo mapping. */
  set(entry: TopicEntry): void {
    _data.topics[String(entry.topicId)] = entry;
    _data.zaloIndex[zaloKey(entry.zaloId, entry.type)] = entry.topicId;
    persist(_data);
  },

  /** Topic này đã bị đánh dấu "đã xoá trên Telegram" chưa? */
  isDead(topicId: number): boolean {
    return !!_data.topics[String(topicId)]?.dead;
  },

  /** Đánh dấu topic đã bị xoá trên Telegram. Trả về entry, hoặc undefined nếu không có. */
  markDead(topicId: number): TopicEntry | undefined {
    const entry = _data.topics[String(topicId)];
    if (!entry) return undefined;
    if (!entry.dead) { entry.dead = Date.now(); persist(_data); }
    return entry;
  },

  /** All entries (for diagnostics). */
  all(): TopicEntry[] {
    return Object.values(_data.topics);
  },

  /** Remove a mapping by Telegram topicId. Returns the removed entry or undefined. */
  remove(topicId: number): TopicEntry | undefined {
    const entry = _data.topics[String(topicId)];
    if (!entry) return undefined;
    delete _data.topics[String(topicId)];
    const key = zaloKey(entry.zaloId, entry.type);
    if (_data.zaloIndex[key] === topicId) {
      delete _data.zaloIndex[key];
    }
    persist(_data);
    return entry;
  },

  /** Re-read from disk (useful after external edits). */
  reload(): void {
    _data = load();
  },
};

// ── Message ID mapping (PERSISTED to data/synced_msgs.json) ───────────────────
// Persisted across restarts so /sync_history can de-dupe correctly after a bot
// restart. Writes are debounced 2s to avoid hammering disk on busy chats.

/**
 * Data needed to quote a Zalo message when replying.
 * Field names match what zca-js sendMessage reads from the `quote` param.
 */
export interface ZaloQuoteData {
  msgId:    string;
  cliMsgId: string;
  uidFrom:  string;
  ts:       string;
  msgType:  string;
  content:  string | Record<string, unknown>;
  ttl:      number;
  /**
   * Định dạng chữ của tin gốc. zca-js dùng làm `qmsgAttach` khi quote một tin
   * VĂN BẢN trong NHÓM. Trước đây không lưu trường này nên quote hay bị Zalo
   * trả mã 114, và code phải gửi lại không kèm quote → reply mất dấu trả lời.
   *
   * Khai báo là BẮT BUỘC-nhưng-được-phép-undefined (không dùng `?`) để TypeScript
   * ép mọi chỗ dựng quote phải nghĩ tới nó. Dữ liệu cũ trên đĩa không có trường
   * này → đọc lên là undefined, vẫn chạy bình thường.
   */
  propertyExt: { color: number; size: number; type: number; subType: number; ext: string } | undefined;
  /** The Zalo conversation ID (group ID or peer UID) this message belongs to. */
  zaloId:   string;
  /** 0 = DM, 1 = Group */
  threadType: 0 | 1;
}

/**
 * Số key zaloMsgId → tgMsgId giữ trong RAM. Dùng cho:
 *   - resolve reply chain (Zalo quote → TG reply target)
 *   - de-dupe trong /sync_history
 * Key rất nhẹ (~30 byte) nên giữ nhiều được.
 */
const MSG_CACHE_MAX = 20000;

/**
 * Số bản ghi quote (dữ liệu đầy đủ để quote ngược lại Zalo) giữ trong RAM.
 * Nặng hơn nhiều (~1-2 KB/bản vì chứa cả content media) nên giới hạn riêng.
 *
 * QUAN TRỌNG: đây là 2 LRU ĐỘC LẬP. Bản cũ dùng chung một vòng đời — evict một
 * key zaloMsgId là xoá luôn quote của tin đó, kể cả khi tin vẫn còn key khác
 * đang sống. Cộng với việc msgId="0" bị dùng làm key (chiếm gần nửa số
 * slot), evict một key "0" cũ sẽ tra ra tgMsgId HIỆN TẠI và xoá nhầm quote
 * đang sống → phần lớn quote bị mất.
 */
const QUOTE_CACHE_MAX = 3000;

/** zaloMsgId → Telegram message_id (used to find TG reply target) */
const _zaloToTg = new Map<string, number>();
/** LRU order cho _zaloToTg — mỗi key xuất hiện ĐÚNG 1 lần */
const _msgKeyOrder: string[] = [];

/** Telegram message_id → Zalo quote data (used when TG user replies) */
const _tgToQuote = new Map<number, ZaloQuoteData>();
/** LRU order riêng cho _tgToQuote */
const _quoteOrder: number[] = [];

// ── Persistence ───────────────────────────────────────────────────────────────
const _msgStoreFile = path.resolve(config.dataDir, 'synced_msgs.json');

/** Format v2. v1 (tgToQuote/keyOrder) vẫn đọc được và tự migrate. */
interface MsgStorePersistedV2 {
  version: 2;
  /** [zaloMsgId, tgMsgId] theo thứ tự LRU cũ → mới */
  keys:    [string, number][];
  /** [tgMsgId, quoteData] theo thứ tự LRU cũ → mới */
  quotes:  [number, ZaloQuoteData][];
}
interface MsgStorePersistedV1 {
  tgToQuote: [number, ZaloQuoteData][];
  keyOrder:  [string, number][];
}

function setKey(key: string, tgMsgId: number): void {
  if (!_zaloToTg.has(key)) _msgKeyOrder.push(key);   // không push trùng
  _zaloToTg.set(key, tgMsgId);
  while (_msgKeyOrder.length > MSG_CACHE_MAX) {
    const old = _msgKeyOrder.shift();
    if (old === undefined) break;
    _zaloToTg.delete(old);          // KHÔNG đụng tới _tgToQuote
  }
}

function setQuote(tgMsgId: number, quote: ZaloQuoteData): void {
  if (!_tgToQuote.has(tgMsgId)) _quoteOrder.push(tgMsgId);
  _tgToQuote.set(tgMsgId, quote);
  while (_quoteOrder.length > QUOTE_CACHE_MAX) {
    const old = _quoteOrder.shift();
    if (old === undefined) break;
    _tgToQuote.delete(old);
  }
}

function loadMsgStore(): void {
  const { data: raw, recovered } = readJsonSafe<MsgStorePersistedV2 | MsgStorePersistedV1>(
    _msgStoreFile, 'synced_msgs.json',
  );
  if (!raw) return;
  if (recovered) _needsRewrite = true;

  let keys:   [string, number][] = [];
  let quotes: [number, ZaloQuoteData][] = [];

  if ('version' in raw && raw.version === 2) {
    keys   = Array.isArray(raw.keys)   ? raw.keys   : [];
    quotes = Array.isArray(raw.quotes) ? raw.quotes : [];
  } else {
    const v1 = raw as MsgStorePersistedV1;
    keys   = Array.isArray(v1.keyOrder)  ? v1.keyOrder  : [];
    quotes = Array.isArray(v1.tgToQuote) ? v1.tgToQuote : [];
    console.log('[Store] synced_msgs.json ở format v1 — đang migrate sang v2.');
  }

  // Lọc key rác ("0", rỗng, không phải số) — nguyên nhân gốc của bug reply sai tin
  let dropped = 0;
  for (const [key, tgId] of keys) {
    if (!isValidZaloMsgId(key) || typeof tgId !== 'number' || tgId <= 0) { dropped++; continue; }
    setKey(key, tgId);
  }
  for (const [tgId, quote] of quotes) {
    if (typeof tgId !== 'number' || !quote) continue;
    setQuote(tgId, quote);
  }

  console.log(
    `[Store] Loaded ${_zaloToTg.size} msg keys + ${_tgToQuote.size} quotes từ ${_msgStoreFile}` +
    (dropped > 0 ? ` (bỏ ${dropped} key rác, chủ yếu msgId="0")` : ''),
  );
}

function buildPersisted(): string {
  const data: MsgStorePersistedV2 = {
    version: 2,
    keys:    _msgKeyOrder.map(k => [k, _zaloToTg.get(k) ?? 0] as [string, number]),
    quotes:  _quoteOrder
      .map(t => [t, _tgToQuote.get(t)] as [number, ZaloQuoteData | undefined])
      .filter((e): e is [number, ZaloQuoteData] => e[1] !== undefined),
  };
  return JSON.stringify(data);
}

// Ghi gộp mỗi 10s và BẤT ĐỒNG BỘ. File này ~4 MB và được đụng tới sau mỗi tin
// nhắn; ghi đồng bộ sẽ làm bot khựng vài chục ms mỗi lần → cảm giác "lag".
const PERSIST_DEBOUNCE_MS = 10_000;
let _persistTimer: NodeJS.Timeout | undefined;
/** Đang có một lượt ghi chạy dở → không khởi động lượt thứ hai chồng lên. */
let _persistInFlight = false;
/** Có thay đổi mới trong lúc đang ghi → ghi lại ngay sau khi xong. */
let _persistDirtyAgain = false;

async function runPersist(): Promise<void> {
  if (_persistInFlight) { _persistDirtyAgain = true; return; }
  _persistInFlight = true;
  try {
    await writeJsonAtomicAsync(_msgStoreFile, buildPersisted());
  } catch (err) {
    console.warn('[Store] Failed to persist synced_msgs.json:', err);
  } finally {
    _persistInFlight = false;
    if (_persistDirtyAgain) {
      _persistDirtyAgain = false;
      schedulePersist();
    }
  }
}

function schedulePersist(): void {
  if (_persistTimer) return;  // already scheduled
  _persistTimer = setTimeout(() => {
    _persistTimer = undefined;
    void runPersist();
  }, PERSIST_DEBOUNCE_MS);
  // Không giữ process sống chỉ vì timer này
  _persistTimer.unref?.();
}

/** Đặt true khi phải khôi phục từ .bak → ghi đè lại file chính ngay sau khi load. */
let _needsRewrite = false;

// Load on module init
loadMsgStore();
if (_needsRewrite) {
  try { writeJsonAtomic(_msgStoreFile, buildPersisted()); }
  catch (err) { console.error('[Store] Ghi đè synced_msgs.json sau khôi phục thất bại:', err); }
}

/**
 * Ghi ngay lập tức mọi thay đổi đang chờ. index.ts gọi hàm này trong shutdown.
 *
 * Trước đây store.ts tự đăng ký SIGINT/SIGTERM và gọi process.exit(0) ngay tại
 * chỗ — vì store.ts được import trước main() nên handler của nó chạy TRƯỚC và
 * thoát luôn, khiến shutdown trong index.ts (stop listener Zalo + stop bot TG)
 * không bao giờ chạy. Giờ chỉ export hàm, để index.ts điều phối.
 */
export function flushStoreNow(): void {
  if (_persistTimer) {
    clearTimeout(_persistTimer);
    _persistTimer = undefined;
  }
  // Dùng SQLite thì mỗi lần lưu đã ghi thẳng xuống đĩa, không cần xả gì thêm.
  // Chỉ cần đóng cơ sở dữ liệu cho sạch.
  if (_db) {
    closeMsgDb();
  } else {
    // Bản JSON: lúc tắt bot bắt buộc dùng bản ĐỒNG BỘ vì process sắp thoát,
    // promise async sẽ không kịp chạy xong.
    try {
      writeJsonAtomic(_msgStoreFile, buildPersisted());
    } catch (err) {
      console.warn('[Store] flushStoreNow failed:', err);
    }
  }
  try {
    pollStore.flushSync();
  } catch (err) {
    console.warn('[Store] flush polls failed:', err);
  }
}
process.once('beforeExit', flushStoreNow);

// ── Tầng SQLite (tuỳ chọn) ───────────────────────────────────────────────────
// Nếu mở được thì mọi thao tác đọc/ghi đi qua SQLite: giữ được ~200.000 tin
// thay vì 3.000 như bản JSON, nghĩa là reply vào tin cũ vài tháng vẫn quote
// đúng. Không mở được (Node cũ, đĩa lỗi) thì tự động dùng bản JSON bên dưới —
// bot vẫn chạy y như trước, chỉ là lịch sử ngắn hơn.
let _db: import('./msgdb.js').MsgDb | null = null;

/** Gọi một lần lúc khởi động, TRƯỚC khi bot nhận tin. */
export async function initMsgDb(): Promise<void> {
  try {
    const { openMsgDb } = await import('./msgdb.js');
    _db = await openMsgDb(config.dataDir);
  } catch (err) {
    console.warn('[Store] Không dùng được SQLite, giữ bản JSON:', err);
    _db = null;
  }
  if (!_db) console.log('[Store] Dùng bản lưu JSON (giới hạn 3.000 quote).');
}

export function closeMsgDb(): void {
  try { _db?.close(); } catch { /* đang thoát */ }
  _db = null;
}

export const msgStore = {
  /**
   * Save a bidirectional mapping after a Zalo message is forwarded to Telegram.
   * @param tgMsgId      The Telegram message_id of the forwarded message.
   * @param zaloMsgIds   One or more Zalo IDs (msgId, realMsgId) that refer to the same message.
   * @param quote        Data needed to quote this message in future sends.
   *
   * Zalo trả msgId="0" cho khá nhiều loại tin. Những id đó bị BỎ QUA khi lập
   * chỉ mục (nếu không, mọi tin "0" sẽ trỏ về cùng một tgMsgId → reply sai tin
   * và /sync_history skip nhầm). Quote vẫn được lưu theo tgMsgId nên reply
   * TG→Zalo vào những tin đó vẫn hoạt động bình thường.
   */
  save(tgMsgId: number, zaloMsgIds: string[], quote: ZaloQuoteData): void {
    if (!Number.isFinite(tgMsgId) || tgMsgId <= 0) return;

    const validKeys: string[] = [];
    const seen = new Set<string>();
    for (const id of zaloMsgIds) {
      if (!isValidZaloMsgId(id)) continue;
      const key = String(id).trim();
      if (seen.has(key)) continue;
      seen.add(key);
      validKeys.push(key);
    }

    if (_db) { _db.saveMapping(tgMsgId, validKeys, quote); return; }

    for (const key of validKeys) setKey(key, tgMsgId);
    setQuote(tgMsgId, quote);
    schedulePersist();
  },

  /**
   * Tra cứu chính xác. Dùng cho de-dupe (/sync_history).
   * Trả về undefined với id không hợp lệ ("0") thay vì tra nhầm.
   */
  getTgMsgId(zaloMsgId: string): number | undefined {
    if (!isValidZaloMsgId(zaloMsgId)) return undefined;
    const key = String(zaloMsgId).trim();
    if (_db) return _db.getTgMsgId(key);
    return _zaloToTg.get(key);
  },

  /**
   * Tra cứu cho reply chain.
   *
   * Bản cũ có cơ chế fallback theo 16 ký tự đầu, dựa trên giả định msgId dài
   * 18-19 chữ số (mất precision khi JSON parse). Đo trên dữ liệu thực: msgId
   * dài 13 chữ số → fallback KHÔNG BAO GIỜ chạy, và nếu chạy thì các msgId gần
   * nhau về thời gian sẽ va chạm hàng loạt. Đã bỏ.
   *
   * Nếu về sau gặp id > 15 chữ số (vượt Number.MAX_SAFE_INTEGER), giải pháp
   * đúng là parse JSON bằng reviver giữ nguyên chuỗi, không phải so prefix.
   */
  getTgMsgIdFuzzy(zaloMsgId: string): number | undefined {
    return msgStore.getTgMsgId(zaloMsgId);
  },

  /** Get the Zalo quote data for a given Telegram message_id (for TG→Zalo replies). */
  getQuote(tgMsgId: number): ZaloQuoteData | undefined {
    if (_db) return _db.getQuote(tgMsgId);
    return _tgToQuote.get(tgMsgId);
  },

  /** Số liệu chẩn đoán (dùng cho log/health-check). */
  stats(): { keys: number; quotes: number } {
    if (_db) return _db.stats();
    return { keys: _zaloToTg.size, quotes: _tgToQuote.size };
  },

  /** Đang dùng SQLite hay JSON? (dùng cho log và test) */
  backend(): 'sqlite' | 'json' {
    return _db ? 'sqlite' : 'json';
  },
};

// ── User cache (in-memory, not persisted) ─────────────────────────────────────

/**
 * Lightweight cache of Zalo uid ↔ display name.
 * Populated automatically as messages arrive; used to resolve TG @mention text
 * back to a Zalo UID when forwarding TG → Zalo.
 */
/**
 * Sức chứa cache tên toàn cục. Cũ là 500 — quá nhỏ khi có hàng trăm nhóm: mỗi lần nạp
 * thành viên một nhóm là đẩy sạch nhóm trước ra ngoài, nên mention TG→Zalo hỏng
 * liên tục.
 */
const USER_CACHE_MAX = 5000;
/** Số nhóm giữ danh sách thành viên riêng (LRU). */
const GROUP_MEMBER_GROUPS_MAX = 150;

const _uidToName = new Map<string, string>();
const _normToUid = new Map<string, string>();

/**
 * Bảng tên → uid RIÊNG cho từng nhóm: `groupId → (tên chuẩn hoá → uid)`.
 *
 * Cần tách theo nhóm vì tên trùng nhau rất phổ biến ("Anh Tuấn", "Chị Hoa"…).
 * Với một bảng chung, @Tuấn trong nhóm A có thể tag nhầm Tuấn ở nhóm B.
 */
const _groupMembers = new Map<string, Map<string, string>>();

function _normName(name: string): string {
  return name.toLowerCase().trim().replace(/\s+/g, ' ')
    .normalize('NFD').replace(/\p{Mn}/gu, '');   // bỏ dấu để gõ @Tuan cũng khớp @Tuấn
}

function _evictGlobalIfNeeded(): void {
  while (_uidToName.size >= USER_CACHE_MAX) {
    const firstUid = _uidToName.keys().next().value;
    if (!firstUid) break;
    const oldName = _uidToName.get(firstUid);
    _uidToName.delete(firstUid);
    if (oldName) {
      const key = _normName(oldName);
      if (_normToUid.get(key) === firstUid) _normToUid.delete(key);
    }
  }
}

export const userCache = {
  /** Record a Zalo user seen in a received message (bảng toàn cục). */
  save(uid: string, displayName: string): void {
    if (!uid || !displayName) return;
    _evictGlobalIfNeeded();
    _uidToName.set(uid, displayName);
    _normToUid.set(_normName(displayName), uid);
  },

  /** Ghi nhận một thành viên thuộc một nhóm cụ thể. */
  saveInGroup(groupId: string, uid: string, displayName: string): void {
    if (!groupId || !uid || !displayName) return;
    userCache.save(uid, displayName);

    let members = _groupMembers.get(groupId);
    if (!members) {
      while (_groupMembers.size >= GROUP_MEMBER_GROUPS_MAX) {
        const oldest = _groupMembers.keys().next().value;
        if (!oldest) break;
        _groupMembers.delete(oldest);
      }
      members = new Map();
      _groupMembers.set(groupId, members);
    }
    members.set(_normName(displayName), uid);
  },

  /** Đã có danh sách thành viên của nhóm này chưa? */
  hasGroup(groupId: string): boolean {
    return (_groupMembers.get(groupId)?.size ?? 0) > 0;
  },

  /** Số thành viên đã cache của một nhóm (dùng cho log/chẩn đoán). */
  groupSize(groupId: string): number {
    return _groupMembers.get(groupId)?.size ?? 0;
  },

  /**
   * Tìm UID theo tên hiển thị. Dùng cho mention TG→Zalo.
   * Ưu tiên tra trong đúng nhóm; không thấy mới tra bảng chung.
   */
  resolveByName(rawName: string, groupId?: string): string | undefined {
    const key = _normName(rawName);
    if (groupId) {
      const hit = _groupMembers.get(groupId)?.get(key);
      if (hit) return hit;
    }
    return _normToUid.get(key);
  },

  /** Get display name for a UID. */
  getName(uid: string): string | undefined {
    return _uidToName.get(uid);
  },

  /** Số liệu chẩn đoán. */
  stats(): { users: number; groups: number } {
    return { users: _uidToName.size, groups: _groupMembers.size };
  },

  /**
   * Toàn bộ cặp uid → tên đang có. Module nhắc việc dùng để lưu "sổ tên" ra
   * data/zalo-names.json — messages.db chỉ lưu uid người gửi, không có tên,
   * nên thiếu sổ này thì Claude đọc tin nhóm sẽ không biết ai nói.
   */
  entries(): [string, string][] {
    return [..._uidToName.entries()];
  },
};

// ── Friends cache (in-memory, TTL-refreshed) ──────────────────────────────────

export interface ZaloFriend {
  userId:      string;
  displayName: string;
}

const FRIENDS_TTL_MS = 5 * 60 * 1000; // 5 minutes

let _friends:    ZaloFriend[] = [];
let _friendsTs:  number       = 0;

export const friendsCache = {
  /** Store a fresh friends list. */
  set(list: ZaloFriend[]): void {
    _friends   = list;
    _friendsTs = Date.now();
  },

  /** Search by substring (case/diacritic-insensitive). Returns up to `limit` results. */
  search(query: string, limit = 10): ZaloFriend[] {
    const q = query.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
    return _friends
      .filter(f => {
        const n = f.displayName.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
        return n.includes(q);
      })
      .slice(0, limit);
  },

  /** True if the cache is still fresh. */
  isFresh(): boolean {
    return _friends.length > 0 && Date.now() - _friendsTs < FRIENDS_TTL_MS;
  },
};

// ── Groups cache (in-memory, TTL-refreshed) ───────────────────────────────────

export interface ZaloGroup {
  groupId:     string;
  name:        string;
  totalMember: number;
}

const GROUPS_TTL_MS = 5 * 60 * 1000; // 5 minutes
let _groups:   ZaloGroup[] = [];
let _groupsTs: number      = 0;

export const groupsCache = {
  set(list: ZaloGroup[]): void {
    _groups   = list;
    _groupsTs = Date.now();
  },

  search(query: string, limit = 10): ZaloGroup[] {
    const q = query.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
    return _groups
      .filter(g => {
        const n = g.name.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
        return n.includes(q);
      })
      .slice(0, limit);
  },

  isFresh(): boolean {
    return _groups.length > 0 && Date.now() - _groupsTs < GROUPS_TTL_MS;
  },
};

// ── Sent message store (TG→Zalo direction) ────────────────────────────────────

export interface SentMsgInfo {
  /** Zalo msgId returned by api.sendMessage / api.sendVoice */
  msgId:      string | number;
  /** Optional secondary ID (e.g. cliMsgId or realMsgId) — Zalo echo events
   *  may use a different ID than the one returned by the send HTTP call.
   *  Lưu cả 2 để chống echo lọt khi msgId/realMsgId khác nhau. */
  msgIdAlt?:  string | number;
  /** Zalo conversation ID */
  zaloId:     string;
  /** 0 = DM, 1 = Group */
  threadType: 0 | 1;
}

const SENT_MAX = 300;
const _sentMap      = new Map<number, SentMsgInfo>(); // tgMsgId → info
const _sentByZaloId = new Map<string, number>();       // String(zaloMsgId) → tgMsgId
const _sentOrder: number[] = [];

/** zaloId values currently being sent by the bot (to handle echo race condition) */
const _pendingSendConvos = new Map<string, number>(); // zaloId → timestamp

/**
 * Các FILE bot vừa gửi sang Zalo, để nhận ra tiếng dội của chính nó.
 *
 * VÌ SAO CẦN RIÊNG:
 * Cờ `_pendingSendConvos` chỉ sống 3 giây và dùng được MỘT lần. Gửi file lớn
 * mất 6-20 giây, nên tới lúc Zalo dội file về thì cờ đã hết hạn → bot tưởng là
 * tin mới và đưa ngược lên Telegram.
 *
 * Khớp theo TÊN + CỠ file nên chính xác, không nuốt nhầm tin người dùng tự gõ.
 */
interface SentFileMark { zaloId: string; fileName: string; size: number; ts: number }
const _sentFiles: SentFileMark[] = [];
/** Giữ 5 phút — thừa sức cho cả file 2 GB dội về muộn. */
const SENT_FILE_TTL_MS = 5 * 60 * 1000;

function pruneSentFiles(): void {
  const cutoff = Date.now() - SENT_FILE_TTL_MS;
  while (_sentFiles.length > 0 && _sentFiles[0]!.ts < cutoff) _sentFiles.shift();
}

/** Chuẩn hoá tên file để so khớp: Zalo hay đổi khoảng trắng ↔ gạch dưới. */
function normFileName(name: string): string {
  return name.toLowerCase().trim().replace(/[\s_]+/g, '_');
}

export const sentMsgStore = {
  /** Ghi nhận một file vừa gửi TG→Zalo, để chặn tiếng dội. */
  markSentFile(zaloId: string, fileName: string, size: number): void {
    if (!zaloId || (!fileName && !size)) return;
    pruneSentFiles();
    _sentFiles.push({ zaloId, fileName: normFileName(fileName || ''), size: size || 0, ts: Date.now() });
  },

  /**
   * Tin Zalo isSelf này có phải tiếng dội của file bot vừa gửi không?
   * Khớp cùng hội thoại VÀ (cùng tên HOẶC cùng cỡ).
   */
  isEchoOfSentFile(zaloId: string, fileName?: string, size?: number): boolean {
    pruneSentFiles();
    if (!fileName && !size) return false;
    const n = fileName ? normFileName(fileName) : '';
    for (let i = _sentFiles.length - 1; i >= 0; i--) {
      const f = _sentFiles[i]!;
      if (f.zaloId !== zaloId) continue;
      const nameMatch = !!n && !!f.fileName && f.fileName === n;
      const sizeMatch = !!size && !!f.size && f.size === size;
      if (nameMatch || sizeMatch) return true;
    }
    return false;
  },

  /**
   * Record a message we sent from TG→Zalo. tgMsgId is the user's TG message.
   *
   * Chỉ lập chỉ mục theo id HỢP LỆ. Trước đây id "0" cũng được đưa vào
   * `_sentByZaloId`, khiến `getByZaloMsgId("0")` khớp với MỌI tin có msgId="0"
   * → zalo/handler.ts tưởng là echo của bot và NUỐT LUÔN tin người dùng tự gõ
   * trên app Zalo (không forward sang Telegram).
   */
  save(tgMsgId: number, info: SentMsgInfo): void {
    if (_sentOrder.length >= SENT_MAX) {
      const old = _sentOrder.shift();
      if (old !== undefined) {
        const oldInfo = _sentMap.get(old);
        if (oldInfo) {
          for (const id of [oldInfo.msgId, oldInfo.msgIdAlt]) {
            if (isValidZaloMsgId(id)) _sentByZaloId.delete(String(id).trim());
          }
        }
        _sentMap.delete(old);
      }
    }
    _sentMap.set(tgMsgId, info);
    for (const id of [info.msgId, info.msgIdAlt]) {
      if (isValidZaloMsgId(id)) _sentByZaloId.set(String(id).trim(), tgMsgId);
    }
    _sentOrder.push(tgMsgId);
  },

  get(tgMsgId: number): SentMsgInfo | undefined {
    return _sentMap.get(tgMsgId);
  },

  /**
   * Reverse lookup: given a Zalo msgId we sent (TG→Zalo direction),
   * return the original TG message_id. Used so Zalo replies to our
   * sent messages chain correctly on the TG side.
   */
  getByZaloMsgId(zaloMsgId: string): number | undefined {
    if (!isValidZaloMsgId(zaloMsgId)) return undefined;
    return _sentByZaloId.get(String(zaloMsgId).trim());
  },

  /**
   * Mark a conversation (zaloId) as currently being sent to by the bot.
   * Call BEFORE api.sendMessage() to avoid race condition where Zalo echoes
   * back the message before the HTTP response (and sentMsgStore.save) arrives.
   */
  markSending(zaloId: string): void {
    _pendingSendConvos.set(zaloId, Date.now());
  },

  /** Call AFTER sentMsgStore.save() or on send error. */
  unmarkSending(zaloId: string): void {
    _pendingSendConvos.delete(zaloId);
  },

  /**
   * Returns true if the bot is currently sending to this zaloId — used to
   * suppress isSelf echo in the Zalo listener when the echo arrives BEFORE
   * the HTTP response (so msgId-based lookup would still miss).
   *
   * IMPORTANT: This is a ONE-SHOT consume — once it returns true, the flag
   * is cleared so subsequent messages (e.g. tin người dùng tự gõ từ app Zalo
   * ngay sau khi bot vừa gửi) are NOT mistakenly skipped.
   *
   * Also auto-expires after 3s as a safety net to avoid permanent flag leak
   * if unmarkSending somehow doesn't run.
   */
  isSendingTo(zaloId: string): boolean {
    const ts = _pendingSendConvos.get(zaloId);
    if (ts === undefined) return false;
    if (Date.now() - ts >= 3000) {
      // Stale flag (>3s) → drop and treat as not-sending
      _pendingSendConvos.delete(zaloId);
      return false;
    }
    // Consume so the next isSelf message is NOT skipped
    _pendingSendConvos.delete(zaloId);
    return true;
  },
};

// ── TG media group buffer (TG→Zalo album sync) ────────────────────────────────

export interface MediaGroupItem {
  fileId:    string;
  fname:     string;
  fileSize?: number;
  caption?:  string;
  captionMentions?: Array<{ pos: number; uid: string; len: number }>;
  /**
   * message_id của tin Telegram gốc chứa phần tử này.
   * Cần để sau khi gửi album sang Zalo còn lưu được sentMsgStore — nếu không,
   * Zalo echo album về và bot tưởng là tin mới → ảnh hiện 2 lần trên Telegram.
   */
  tgMsgId:   number;
}

interface MediaGroupBuffer {
  timer:      ReturnType<typeof setTimeout>;
  items:      MediaGroupItem[];
  topicId:    number;
  zaloId:     string;
  threadType: 0 | 1;
  replyToMsgId?: number;
}

const _mgBuffers = new Map<string, MediaGroupBuffer>();

export const mediaGroupStore = {
  /** Add a photo/video to an in-flight media group buffer. Returns the buffer. */
  add(
    groupId: string,
    item: MediaGroupItem,
    meta: Omit<MediaGroupBuffer, 'timer' | 'items'>,
    onFlush: (items: MediaGroupItem[], meta: Omit<MediaGroupBuffer, 'timer' | 'items'>) => void,
  ): void {
    const existing = _mgBuffers.get(groupId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.items.push(item);
      existing.timer = setTimeout(() => {
        _mgBuffers.delete(groupId);
        onFlush(existing.items, existing);
      }, 500);
    } else {
      const buf: MediaGroupBuffer = {
        ...meta,
        items: [item],
        timer: setTimeout(() => {
          _mgBuffers.delete(groupId);
          onFlush(buf.items, buf);
        }, 500),
      };
      _mgBuffers.set(groupId, buf);
    }
  },
};

// ── Sổ "tin do chính bot gửi sang Zalo" (LƯU XUỐNG ĐĨA) ──────────────────────
//
// Gửi tin từ Telegram sang Zalo rồi bot khởi động lại ngay sau đó: phần lấy bù hỏi
// Zalo các tin trong 15 phút gần nhất, thấy tin vừa gửi "chưa có trong kho" (tin bot
// tự gửi vốn không được lưu vào kho, và sổ sentMsgStore chỉ nằm trong RAM nên đã mất)
// → tưởng là tin bị sót → đăng lại lên Telegram, kéo theo đẩy lại cả file lớn.
//
// Sổ này ghi lại msgId của mọi tiếng dội đã nhận ra, sống qua khởi động lại,
// để tin lấy bù trùng với nó bị bỏ qua. Giữ 5.000 id gần nhất (~70 KB).
const ECHO_FILE = path.resolve(config.dataDir, 'echo-seen.json');
const ECHO_MAX = 5000;
const _echoOrder: string[] = (() => {
  try {
    const { data } = readJsonSafe<string[]>(ECHO_FILE, 'echo-seen.json');
    return Array.isArray(data) ? data.filter(x => typeof x === 'string') : [];
  } catch { return []; }   // sổ hỏng thì bắt đầu lại — không đáng làm bot đứng
})();
const _echoSet = new Set(_echoOrder);

export const echoSeenStore = {
  /** Ghi nhận các msgId Zalo là tin do chính bot gửi (tiếng dội). */
  add(ids: readonly string[]): void {
    let changed = false;
    for (const raw of ids) {
      if (!isValidZaloMsgId(raw)) continue;
      const id = String(raw).trim();
      if (_echoSet.has(id)) continue;
      _echoSet.add(id); _echoOrder.push(id); changed = true;
    }
    if (!changed) return;
    if (_echoOrder.length > ECHO_MAX) {
      for (const old of _echoOrder.splice(0, _echoOrder.length - ECHO_MAX)) _echoSet.delete(old);
    }
    // Ghi ngay (file nhỏ, tin gửi từ Telegram không dày): bot hay bị tắt ngang,
    // chờ gom rồi mới ghi là mất đúng những id vừa thêm.
    try { writeJsonAtomic(ECHO_FILE, JSON.stringify(_echoOrder)); }
    catch (err) { console.warn('[Store] Không ghi được echo-seen.json:', err); }
  },
  has(id: string | undefined): boolean {
    return !!id && _echoSet.has(String(id).trim());
  },
};

// ── Zalo album buffer (Zalo→TG multi-photo) ────────────────────────────────────

interface ZaloAlbumBuffer {
  timer:      ReturnType<typeof setTimeout>;
  urls:       string[];
  senderName: string;
  topicId:    number;
  tgBase:     { message_thread_id: number; reply_parameters?: { message_id: number; allow_sending_without_reply: boolean } };
  zaloMsgIds: string[];
  zaloQuote:  ZaloQuoteData | undefined;
}

/** Thứ callback gộp album nhận được (mọi thứ trừ timer). */
export type ZaloAlbumFlushBuf = Omit<ZaloAlbumBuffer, 'timer'>;

const _zaloAlbumBuffers = new Map<string, ZaloAlbumBuffer>(); // key = `${threadId}:${uidFrom}`

export const zaloAlbumStore = {
  add(
    key: string,
    url: string,
    msgId: string,
    meta: Omit<ZaloAlbumBuffer, 'timer' | 'urls' | 'zaloMsgIds'>,
    onFlush: (buf: Omit<ZaloAlbumBuffer, 'timer'>) => void,
  ): void {
    const existing = _zaloAlbumBuffers.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      existing.urls.push(url);
      existing.zaloMsgIds.push(msgId);
      existing.timer = setTimeout(() => {
        _zaloAlbumBuffers.delete(key);
        onFlush({ urls: existing.urls, zaloMsgIds: existing.zaloMsgIds, ...meta });
      }, 200);
    } else {
      const buf: ZaloAlbumBuffer = {
        ...meta,
        urls: [url],
        zaloMsgIds: [msgId],
        timer: setTimeout(() => {
          _zaloAlbumBuffers.delete(key);
          onFlush({ urls: buf.urls, zaloMsgIds: buf.zaloMsgIds, ...meta });
        }, 200),
      };
      _zaloAlbumBuffers.set(key, buf);
    }
  },
};

// ── Poll store (Zalo ↔ TG native poll) ───────────────────────────────────────

export interface PollEntry {
  pollId:           number;
  zaloGroupId:      string;
  tgPollMsgId:      number;    // TG message_id of the bot-owned clone poll
  tgOrigPollMsgId?: number;    // TG message_id of the user's original poll (to stopPoll on lock)
  tgPollUUID:       string;    // TG poll identifier from ctx.pollAnswer.poll_id
  tgScoreMsgId:     number;    // TG message_id of the editable vote-count text below
  tgThreadId:       number;    // Forum thread (topic) id
  options: {
    option_id: number;
    content:   string;
  }[];
}

const _pollByZaloId = new Map<number, PollEntry>();       // pollId → entry
const _pollByTgId   = new Map<number, PollEntry>();       // tgPollMsgId → entry
const _pollByUUID   = new Map<string, PollEntry>();       // tgPollUUID → entry

// ── Persistence cho poll ──────────────────────────────────────────────────────
// Trước đây pollStore chỉ nằm trong RAM: restart bot là mất sạch mapping, nút
// "Khoá bình chọn" hết tác dụng và mọi lượt vote sau đó không cập nhật được
// bảng điểm nữa (phải tạo lại bình chọn mới).
const POLL_MAX       = 500;
const _pollStoreFile = path.resolve(config.dataDir, 'polls.json');
const _pollOrder: number[] = [];   // LRU theo pollId

let _pollTimer: NodeJS.Timeout | undefined;
let _pollInFlight = false;
let _pollDirtyAgain = false;

function buildPollsJson(): string {
  const list = _pollOrder
    .map(id => _pollByZaloId.get(id))
    .filter((e): e is PollEntry => e !== undefined);
  return JSON.stringify({ version: 1, polls: list });
}

async function runPollPersist(): Promise<void> {
  if (_pollInFlight) { _pollDirtyAgain = true; return; }
  _pollInFlight = true;
  try {
    await writeJsonAtomicAsync(_pollStoreFile, buildPollsJson());
  } catch (err) {
    console.warn('[Store] Failed to persist polls.json:', err);
  } finally {
    _pollInFlight = false;
    if (_pollDirtyAgain) { _pollDirtyAgain = false; schedulePollPersist(); }
  }
}

function schedulePollPersist(): void {
  if (_pollTimer) return;
  _pollTimer = setTimeout(() => { _pollTimer = undefined; void runPollPersist(); }, 3000);
  _pollTimer.unref?.();
}

function indexPoll(entry: PollEntry): void {
  if (!_pollByZaloId.has(entry.pollId)) _pollOrder.push(entry.pollId);
  _pollByZaloId.set(entry.pollId, entry);
  _pollByTgId.set(entry.tgPollMsgId, entry);
  if (entry.tgPollUUID) _pollByUUID.set(entry.tgPollUUID, entry);

  while (_pollOrder.length > POLL_MAX) {
    const oldId = _pollOrder.shift();
    if (oldId === undefined) break;
    const old = _pollByZaloId.get(oldId);
    if (old) {
      _pollByTgId.delete(old.tgPollMsgId);
      if (old.tgPollUUID) _pollByUUID.delete(old.tgPollUUID);
    }
    _pollByZaloId.delete(oldId);
  }
}

function loadPollStore(): void {
  const { data } = readJsonSafe<{ version?: number; polls?: PollEntry[] }>(_pollStoreFile, 'polls.json');
  if (!data?.polls?.length) return;
  for (const e of data.polls) {
    if (typeof e?.pollId === 'number') indexPoll(e);
  }
  console.log(`[Store] Loaded ${_pollByZaloId.size} bình chọn từ ${_pollStoreFile}`);
}
loadPollStore();

export const pollStore = {
  save(entry: PollEntry): void {
    indexPoll(entry);
    schedulePollPersist();
  },

  getByPollId(pollId: number): PollEntry | undefined {
    return _pollByZaloId.get(pollId);
  },

  getByTgMsgId(tgMsgId: number): PollEntry | undefined {
    return _pollByTgId.get(tgMsgId);
  },

  getByTgPollUUID(uuid: string): PollEntry | undefined {
    return _pollByUUID.get(uuid);
  },

  /** Update tgScoreMsgId after editing */
  updateScoreMsg(pollId: number, newMsgId: number): void {
    const e = _pollByZaloId.get(pollId);
    if (e) { e.tgScoreMsgId = newMsgId; schedulePollPersist(); }
  },

  /** Ghi ngay xuống đĩa (gọi lúc tắt bot). */
  flushSync(): void {
    if (_pollTimer) { clearTimeout(_pollTimer); _pollTimer = undefined; }
    try { writeJsonAtomic(_pollStoreFile, buildPollsJson()); }
    catch (err) { console.warn('[Store] flush polls.json failed:', err); }
  },

  stats(): { polls: number } { return { polls: _pollByZaloId.size }; },
};

// ── Self info (logged-in Zalo account's own profile) ──────────────────────────
// Populated once after login (fetchAccountInfo). Used by zalo/handler.ts to
// label DM messages we sent ourselves from the Zalo app.
let _selfName: string | undefined;
let _selfUid:  string | undefined;

export const selfInfo = {
  set(uid: string | undefined, name: string | undefined): void {
    if (uid)  _selfUid  = uid;
    if (name) _selfName = name;
  },
  getName(): string | undefined { return _selfName; },
  getUid():  string | undefined { return _selfUid;  },
};
