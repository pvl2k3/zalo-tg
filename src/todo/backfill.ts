/**
 * LẤY BÙ TIN ZALO LÚC BOT TẮT / MẤT KẾT NỐI
 *
 * VẤN ĐỀ: tin Zalo gửi tới lúc máy tắt hoặc lúc bot lỗi thì bridge KHÔNG BAO GIỜ
 * nhận được. Claude quét theo mốc nên không bỏ sót tin ĐÃ CÓ, nhưng tin chưa từng
 * vào DB thì chịu.
 *
 * CÁCH LÀM:
 *   1. Bot sống + Zalo kết nối tốt → mỗi phút ghi mốc "còn sống" (lastAliveTs).
 *   2. Mỗi lần listener Zalo kết nối (bật bot, đăng nhập lại, mạng rớt rồi nối
 *      lại) → khoảng trống = từ lastAliveTs (lùi thêm 15 phút cho chắc) tới giờ.
 *   3. Hỏi Zalo tin cũ bằng 2 đường:
 *      a) requestOldMessages qua WebSocket — cách Zalo Web tự đồng bộ khi mở lại,
 *         gồm cả chat riêng lẫn nhóm; lật trang lùi dần tới đầu khoảng trống.
 *      b) Nếu (a) không lùi tới được đầu khoảng trống thì hỏi từng nhóm bằng
 *         getGroupChatHistory (50 tin gần nhất/nhóm) — chậm nhưng chắc cho nhóm.
 *   4. Tin chưa có trong kho → ghi vào data/todo-backfill.jsonl để Claude đọc.
 *      KHÔNG đăng lại lên Telegram (tránh dội hàng trăm tin cũ vào topic).
 *
 * Chạy nền, lỗi gì cũng chỉ ghi log — không bao giờ làm sập bridge.
 */
import { ThreadType } from 'zca-js';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import path from 'path';
import { config } from '../config.js';
import { msgStore, store as topicStore } from '../store.js';
import { getHealthState } from '../zalo/health.js';
import { captureMedia } from './media.js';
import type { ZaloAPI } from '../zalo/types.js';

const STATE_FILE = path.resolve(config.dataDir, 'todo-backfill-state.json');
const LOG_FILE   = path.resolve(config.dataDir, 'todo-backfill.jsonl');
/**
 * MỌI tin Zalo bot vừa nhận, ghi NGAY lúc nhận — trước khi chuyển sang Telegram.
 * Lý do: messages.db chỉ có tin chuyển Telegram THÀNH CÔNG. Gửi Telegram lỗi
 * ("file must be non-empty", "message thread not found"…, nhất là album ảnh)
 * thì tin mất khỏi nhắc việc.
 * todo-export.py đọc file này, lấy những tin KHÔNG có trong messages.db.
 */
const INBOUND_FILE = path.resolve(config.dataDir, 'todo-inbound.jsonl');
const INBOUND_KEEP_DAYS = 7;

/** Ghi mốc "còn sống" mỗi ngần này */
const HEARTBEAT_MS = 60_000;
/** Watchdog cần tới ~10 phút mới phát hiện phiên chết → lùi mốc 15 phút cho chắc */
const GAP_MARGIN_MS = 15 * 60_000;
/** Khoảng trống ngắn hơn thì bỏ qua (khởi động lại nhanh) */
const MIN_GAP_MS = 30_000; // [VA01] truoc la 3 phut - chuyen may nhanh van phai lay bu
/** Lùi xa nhất 10 ngày (nghỉ lễ dài). Xa hơn thì Zalo cũng khó trả đủ. */
const MAX_GAP_MS = 10 * 24 * 60 * 60_000;
/** Lần đầu chưa có mốc: lấy bù 16 giờ (một đêm) */
const FIRST_RUN_GAP_MS = 16 * 60 * 60_000;
/** Chờ bridge ổn định (nạp tên, topic…) rồi mới lấy bù */
const START_DELAY_MS = 30_000;
/** requestOldMessages: tối đa bao nhiêu trang mỗi loại, chờ mỗi trang bao lâu */
const WS_MAX_PAGES = 40;
const WS_PAGE_TIMEOUT_MS = 15_000;
const WS_PAGE_GAP_MS = 1_500;
/** getGroupChatHistory: số tin/nhóm, giãn cách giữa các nhóm, nghỉ khi bị 221 */
const REST_COUNT = 50;
const REST_GAP_MS = 4_000;
const REST_BACKOFF_221_MS = 30_000;
/** Giữ file jsonl bao nhiêu ngày */
const KEEP_DAYS = 14;

export interface BackfillRecord {
  ts: number;
  savedAt: number;
  msgId: string;
  zaloId: string;
  type: 0 | 1;
  uidFrom: string;
  dName?: string;
  isSelf: boolean;
  msgType: string;
  content: unknown;
  /** Tin này TRẢ LỜI (reply) tin nào, để quét việc biết "file này" là file gì */
  reply?: ReplyInfo;
  /** ws/rest = lấy bù; live = ghi ngay lúc nhận (recordInbound) */
  via: 'ws' | 'rest' | 'live';
}

export interface BackfillRun {
  at: number;
  from: number;
  to: number;
  written: number;
  wsUser: { pages: number; msgs: number; reached: boolean };
  wsGroup: { pages: number; msgs: number; reached: boolean };
  restGroups: number;
  /** Nhóm mà 50 tin gần nhất đều nằm trong khoảng trống → có thể còn thiếu tin cũ hơn */
  truncatedGroups: string[];
  error?: string;
}

interface State { lastAliveTs: number | null; runs: BackfillRun[] }

// ── Hàm thuần (có test) ────────────────────────────────────────────────────────

/** Khoảng cần lấy bù, null = không cần. */
export function computeGap(lastAliveTs: number | null, now: number): { from: number; to: number } | null {
  if (lastAliveTs === null) return { from: now - FIRST_RUN_GAP_MS, to: now };
  if (now - lastAliveTs < MIN_GAP_MS) return null;
  const from = Math.max(lastAliveTs - GAP_MARGIN_MS, now - MAX_GAP_MS);
  return { from, to: now };
}

export interface ReplyInfo { uid: string; name?: string; msg?: string; title?: string; msgId?: string; ts?: number }

/** Tóm tắt tin được reply (data.quote của zca-js). undefined = tin không reply gì. */
export function replyOf(q: any): ReplyInfo | undefined {
  if (!q || typeof q !== 'object') return undefined;
  let title: string | undefined;
  if (typeof q.attach === 'string' && q.attach.trim().startsWith('{')) {
    try {
      const a = JSON.parse(q.attach);
      if (a && typeof a.title === 'string' && a.title.trim()) title = a.title.trim().slice(0, 200);
    } catch { /* attach hỏng → bỏ */ }
  }
  const msg = typeof q.msg === 'string' && q.msg.trim() ? q.msg.trim().slice(0, 300) : undefined;
  const uid = String(q.ownerId ?? '');
  if (!uid && !msg && !title) return undefined;
  const ts = Number(q.ts);
  return {
    uid,
    ...(typeof q.fromD === 'string' && q.fromD ? { name: q.fromD } : {}),
    ...(msg ? { msg } : {}),
    ...(title ? { title } : {}),
    ...(q.globalMsgId ? { msgId: String(q.globalMsgId) } : {}),
    ...(Number.isFinite(ts) && ts > 0 ? { ts } : {}),
  };
}

/** Đổi 1 tin zca-js (UserMessage/GroupMessage) thành dòng ghi file. null = bỏ. */
export function toRecord(m: any, via: BackfillRecord['via'], savedAt: number): BackfillRecord | null {
  const d = m?.data;
  if (!d) return null;
  const ts = Number(d.ts);
  const msgId = String(d.msgId ?? '').trim();
  if (!Number.isFinite(ts) || ts <= 0 || !msgId || msgId === '0') return null;
  const type: 0 | 1 = m.type === ThreadType.Group ? 1 : 0;
  const zaloId = String(m.threadId ?? (type === 1 ? d.idTo : d.uidFrom) ?? '');
  if (!zaloId) return null;
  const reply = replyOf(d.quote);
  return {
    ts, savedAt, msgId, zaloId, type,
    uidFrom: String(d.uidFrom ?? ''),
    dName: typeof d.dName === 'string' && d.dName ? d.dName : undefined,
    isSelf: Boolean(m.isSelf),
    msgType: String(d.msgType ?? ''),
    content: d.content,
    ...(reply ? { reply } : {}),
    via,
  };
}

/** Ghi 1 tin vừa nhận vào todo-inbound.jsonl. Không bao giờ ném lỗi. */
let inboundTrimDay = '';
export function recordInbound(m: any): void {
  try {
    const r = toRecord(m, 'live', Date.now());
    if (!r) return;
    const day = new Date().toISOString().slice(0, 10);
    if (day !== inboundTrimDay) { inboundTrimDay = day; trimInbound(); }
    appendFileSync(INBOUND_FILE, `${JSON.stringify(r)}\n`, 'utf8');
  } catch (err) {
    console.warn('[Inbound] Ghi todo-inbound.jsonl lỗi:', err);
  }
}

/** Mỗi ngày một lần: bỏ dòng cũ hơn INBOUND_KEEP_DAYS ngày. */
function trimInbound(): void {
  try {
    if (!existsSync(INBOUND_FILE)) return;
    const cutoff = Date.now() - INBOUND_KEEP_DAYS * 24 * 60 * 60_000;
    const lines = readFileSync(INBOUND_FILE, 'utf8').split('\n').filter(Boolean);
    const keep = lines.filter((l) => {
      try { return (JSON.parse(l) as BackfillRecord).savedAt >= cutoff; } catch { return false; }
    });
    if (keep.length === lines.length) return;
    const tmp = `${INBOUND_FILE}.tmp`;
    writeFileSync(tmp, keep.map((l) => `${l}\n`).join(''), 'utf8');
    renameSync(tmp, INBOUND_FILE);
  } catch (err) {
    console.warn('[Inbound] Dọn todo-inbound.jsonl lỗi:', err);
  }
}

// ── Trạng thái ────────────────────────────────────────────────────────────────

function loadState(): State {
  try {
    if (existsSync(STATE_FILE)) {
      const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      return {
        lastAliveTs: typeof s.lastAliveTs === 'number' ? s.lastAliveTs : null,
        runs: Array.isArray(s.runs) ? s.runs.slice(-30) : [],
      };
    }
  } catch (err) {
    console.warn('[Backfill] Đọc trạng thái lỗi, coi như lần đầu:', err);
  }
  return { lastAliveTs: null, runs: [] };
}

const state: State = loadState();

function saveState(): void {
  try {
    mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = `${STATE_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 1), 'utf8');
    try { renameSync(tmp, STATE_FILE); } catch { writeFileSync(STATE_FILE, JSON.stringify(state, null, 1), 'utf8'); }
  } catch (err) {
    console.warn('[Backfill] Không ghi được trạng thái:', err);
  }
}

/** msgId đã ghi vào jsonl — không ghi trùng khi nối lại nhiều lần. Đồng thời dọn dòng cũ. */
function loadWrittenIds(): Set<string> {
  const ids = new Set<string>();
  if (!existsSync(LOG_FILE)) return ids;
  try {
    const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60_000;
    const lines = readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean);
    const keep: string[] = [];
    for (const l of lines) {
      try {
        const r = JSON.parse(l) as BackfillRecord;
        if (r.savedAt >= cutoff) { keep.push(l); ids.add(r.msgId); }
      } catch { /* dòng hỏng → bỏ */ }
    }
    if (keep.length !== lines.length) {
      const tmp = `${LOG_FILE}.tmp`;
      writeFileSync(tmp, keep.map((l) => `${l}\n`).join(''), 'utf8');
      renameSync(tmp, LOG_FILE);
    }
  } catch (err) {
    console.warn('[Backfill] Đọc todo-backfill.jsonl lỗi:', err);
  }
  return ids;
}

// ── Hỏi Zalo ──────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Một trang requestOldMessages. null = hết giờ chờ / lỗi. */
function requestPage(api: ZaloAPI, type: ThreadType, lastId: string | null): Promise<any[] | null> {
  const listener: any = api.listener;
  if (typeof listener?.requestOldMessages !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: any[] | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      listener.off?.('old_messages', onOld);
      resolve(v);
    };
    const onOld = (msgs: any[], t: ThreadType) => { if (t === type) finish(Array.isArray(msgs) ? msgs : []); };
    const timer = setTimeout(() => finish(null), WS_PAGE_TIMEOUT_MS);
    listener.on('old_messages', onOld);
    try { listener.requestOldMessages(type, lastId); } catch (err) {
      console.warn('[Backfill] requestOldMessages lỗi:', err);
      finish(null);
    }
  });
}

/**
 * Lật trang lùi dần tới khi gặp tin cũ hơn `from`, hết tin, hoặc trang không có
 * tin mới. Không giả định Zalo trả theo thứ tự nào — tự tìm tin cũ nhất mỗi trang.
 */
async function pullWs(api: ZaloAPI, type: ThreadType, from: number, sink: (m: any, via: 'ws') => void) {
  const seen = new Set<string>();
  let lastId: string | null = null;
  let pages = 0; let msgs = 0; let reached = false;
  while (pages < WS_MAX_PAGES) {
    const batch = await requestPage(api, type, lastId);
    if (!batch || batch.length === 0) { console.log(`[Backfill/VA02] ${type === ThreadType.User ? 'RIENG' : 'NHOM'} trang ${pages + 1}: ${batch ? 'rong' : 'HET GIO CHO (khong tra loi)'} · lastId=${lastId}`); break; }
    pages++;
    { // [VA02]
      const tss = batch.map((m: any) => Number(m?.data?.ts)).filter((x: number) => x > 0);
      const inStore = batch.filter((m: any) => msgStore.getTgMsgId(String(m?.data?.msgId ?? '')) !== undefined).length;
      const f = (ms: number) => new Date(ms).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
      console.log(`[Backfill/VA02] ${type === ThreadType.User ? 'RIENG' : 'NHOM'} trang ${pages}: ${batch.length} tin · cu nhat ${tss.length ? f(Math.min(...tss)) : '-'} · moi nhat ${tss.length ? f(Math.max(...tss)) : '-'} · da co trong kho ${inStore} · can tu ${f(from)}`);
    }
    let fresh = 0;
    let oldest: any = null;
    for (const m of batch) {
      const id = String(m?.data?.msgId ?? '');
      if (!id || seen.has(id)) continue;
      seen.add(id); fresh++; msgs++;
      sink(m, 'ws');
      if (!oldest || Number(m.data.ts) < Number(oldest.data.ts)) oldest = m;
    }
    if (fresh === 0 || !oldest) break;
    if (Number(oldest.data.ts) <= from) { reached = true; break; }
    lastId = String(oldest.data.msgId);
    await sleep(WS_PAGE_GAP_MS);
  }
  return { pages, msgs, reached };
}

const is221 = (err: unknown): boolean => {
  const e = err as { code?: number; message?: string } | undefined;
  return e?.code === 221 || /Vượt quá số request|code:?\s*221/i.test(e?.message ?? String(err));
};

// ── Chạy lấy bù ───────────────────────────────────────────────────────────────

let running = false;

export async function runBackfill(api: ZaloAPI, from: number, to: number): Promise<BackfillRun | null> {
  if (running) { console.log('[Backfill] Đang chạy dở, bỏ qua lượt này.'); return null; }
  running = true;
  const run: BackfillRun = {
    at: Date.now(), from, to, written: 0,
    wsUser: { pages: 0, msgs: 0, reached: false }, wsGroup: { pages: 0, msgs: 0, reached: false },
    restGroups: 0, truncatedGroups: [],
  };
  const fmt = (ms: number) => new Date(ms).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  console.log(`[Backfill] Lấy bù tin Zalo từ ${fmt(from)} tới ${fmt(to)}…`);
  const written = loadWrittenIds();
  const fwd: any[] = []; // [VA01]

  const sink = (m: any, via: 'ws' | 'rest') => {
    const r = toRecord(m, via, Date.now());
    if (!r || r.ts <= from) return;
    if (FORWARD_GAP && m?.threadId && m?.data && msgStore.getTgMsgId(r.msgId) === undefined) fwd.push(m); // [VA01]
    if (written.has(r.msgId)) return;
    if (msgStore.getTgMsgId(r.msgId) !== undefined) return;   // bridge đã nhận lúc đang chạy
    written.add(r.msgId);
    try {
      appendFileSync(LOG_FILE, `${JSON.stringify(r)}\n`, 'utf8');
      run.written++;
      // Ảnh/ghi âm gửi lúc bot tắt: thử tải luôn (link có thể đã hết hạn → chỉ ghi log)
      captureMedia({ msgId: r.msgId, msgType: r.msgType, content: r.content });
    } catch (err) { console.warn('[Backfill] Ghi jsonl lỗi:', err); }
  };

  try {
    run.wsUser  = await pullWs(api, ThreadType.User,  from, sink);
    run.wsGroup = await pullWs(api, ThreadType.Group, from, sink);
    { // [VA04] lat trang TOI
      const fu = await pullWsForward(api, ThreadType.User, from, to, sink, lastKnownId(0, from));
      run.wsUser.pages += fu.pages; run.wsUser.msgs += fu.msgs; run.wsUser.reached = fu.reached;
      const fg = await pullWsForward(api, ThreadType.Group, from, to, sink, lastKnownId(1, from));
      run.wsGroup.pages += fg.pages; run.wsGroup.msgs += fg.msgs; run.wsGroup.reached = fg.reached;
    }

    // Đường WebSocket không lùi tới đầu khoảng trống → hỏi từng nhóm
    if (!run.wsGroup.reached && typeof (api as any).getGroupChatHistory === 'function') {
      const groups = topicStore.all().filter((e) => e.type === 1);
      console.log(`[Backfill] WebSocket chưa phủ hết khoảng trống của nhóm → hỏi lần lượt ${groups.length} nhóm (mất ~${Math.ceil(groups.length * REST_GAP_MS / 60000)} phút).`);
      for (const g of groups) {
        let hist: any = null;
        for (let attempt = 0; attempt < 3 && !hist; attempt++) {
          try {
            hist = await (api as any).getGroupChatHistory(g.zaloId, REST_COUNT);
          } catch (err) {
            if (is221(err)) { await sleep(REST_BACKOFF_221_MS); continue; }
            break;   // nhóm đã rời / bị xoá… → bỏ qua
          }
        }
        const msgs: any[] = hist?.groupMsgs ?? [];
        run.restGroups++;
        for (const m of msgs) sink(m, 'rest');
        if (msgs.length >= REST_COUNT && msgs.every((m) => Number(m?.data?.ts) > from)) {
          run.truncatedGroups.push(g.name);
        }
        await sleep(REST_GAP_MS);
      }
    }
  } catch (err) {
    run.error = String(err instanceof Error ? err.message : err);
    console.error('[Backfill] Lỗi:', err);
  } finally {
    running = false;
  }

  await forwardGap(api, fwd); // [VA01]
  state.runs = [...state.runs, run].slice(-30);
  saveState();
  console.log(
    `[Backfill] Xong: ghi ${run.written} tin bù · WS riêng ${run.wsUser.msgs} tin/${run.wsUser.pages} trang` +
    `${run.wsUser.reached ? '' : ' (CHƯA lùi tới đầu khoảng trống)'} · WS nhóm ${run.wsGroup.msgs} tin/${run.wsGroup.pages} trang` +
    `${run.wsGroup.reached ? '' : ' (chưa tới đầu)'} · hỏi ${run.restGroups} nhóm` +
    (run.truncatedGroups.length ? ` · CÓ THỂ THIẾU ở: ${run.truncatedGroups.join(', ')}` : ''),
  );
  return run;
}

// ── Gắn vào API Zalo ──────────────────────────────────────────────────────────

let heartbeat: ReturnType<typeof setInterval> | null = null;
let currentApi: ZaloAPI | null = null;
let connected = false;

function beat(): void {
  if (!connected || getHealthState() !== 'ok') return;
  try { // [VA03] lay bu theo yeu cau
    const req = path.resolve(config.dataDir, 'lay-bu-ngay.txt');
    if (existsSync(req) && currentApi) {
      const mins = Math.max(1, Math.min(14 * 24 * 60, Number(readFileSync(req, 'utf8').trim()) || 60));
      try { renameSync(req, req + '.da-doc'); } catch { /* bo qua */ }
      const now = Date.now();
      console.log(`[Backfill/VA03] Lay bu theo yeu cau: ${mins} phut gan nhat`);
      void runBackfill(currentApi, now - mins * 60_000, now).catch((err: unknown) => console.error('[Backfill/VA03] Loi:', err));
    }
  } catch (err) { console.warn('[Backfill/VA03] Loi doc yeu cau:', err); }
  state.lastAliveTs = Date.now();
  saveState();
}

/**
 * Gọi TRƯỚC api.listener.start() — để bắt được sự kiện 'connected' đầu tiên.
 * Gọi lại với API mới sau mỗi lần /login.
 */
export function attachBackfill(api: ZaloAPI): void {
  currentApi = api;
  const listener: any = api.listener;
  listener.on('connected', () => {
    if (currentApi !== api) return;            // API cũ sau /login → bỏ
    // Chụp mốc TRƯỚC khi nhịp tim ghi đè
    const gap = computeGap(state.lastAliveTs, Date.now());
    connected = true;
    beat();
    if (!gap) return;
    setTimeout(() => {
      if (currentApi !== api) return;
      void runBackfill(api, gap.from, gap.to).catch((err: unknown) => console.error('[Backfill] Lỗi ngoài dự kiến:', err));
    }, START_DELAY_MS).unref?.();
  });
  const down = () => { if (currentApi === api) connected = false; };
  listener.on('disconnected', down);
  listener.on('closed', down);
  if (!heartbeat) heartbeat = setInterval(beat, HEARTBEAT_MS);
}

/** API Zalo đang dùng (cho trợ lý /hoi lấy lịch sử nhóm). null = chưa đăng nhập. */
export function zaloApi(): ZaloAPI | null { return currentApi ?? null; }

export function stopBackfill(): void {
  if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
  // Tắt bot chủ động: ghi mốc lần cuối để lần sau tính khoảng trống chính xác
  beat();
  connected = false;
}


// ── [VA01] Đẩy tin lấy bù lên Telegram ───────────────────────────────────────
// Tin lấy bù cũng phải lên Telegram ĐẦY ĐỦ, kể cả tin gửi lúc bot tắt hoặc đang chuyển máy.
// Chỉ ghi cho Claude đọc mà KHÔNG lên Telegram thì hụt tin trong topic.
// Cách làm: đưa từng tin lấy bù (chưa có trong kho = chưa từng lên Telegram) qua
// ĐÚNG đường xử lý tin sống (emit 'message') → định dạng, topic, chống dội y như cũ.
// Tắt bằng BACKFILL_FORWARD_TG=0 trong .env.
const FORWARD_GAP = process.env.BACKFILL_FORWARD_TG !== '0';
const FORWARD_MAX = 2000;
const FORWARD_GAP_MS = 1_200;
async function forwardGap(api: ZaloAPI, list: any[]): Promise<void> {
  if (!FORWARD_GAP || list.length === 0) return;
  const uniq = new Map<string, any>();
  for (const m of list) uniq.set(String(m.data.msgId), m);
  let arr = [...uniq.values()].sort((a, b) => Number(a.data.ts) - Number(b.data.ts));
  if (arr.length > FORWARD_MAX) {
    console.warn(`[Backfill→TG] ${arr.length} tin — chỉ đẩy ${FORWARD_MAX} tin mới nhất.`);
    arr = arr.slice(-FORWARD_MAX);
  }
  console.log(`[Backfill→TG] Đẩy ${arr.length} tin lấy bù lên Telegram…`);
  let n = 0;
  for (const m of arr) {
    if (currentApi !== api) break;
    if (msgStore.getTgMsgId(String(m.data.msgId)) !== undefined) continue;
    try { (api.listener as any).emit('message', m); n++; } catch (err) { console.warn('[Backfill→TG] Lỗi:', err); }
    await sleep(FORWARD_GAP_MS);
  }
  console.log(`[Backfill→TG] Xong: đã đẩy ${n} tin.`);
}


// ── [VA04] Lật trang TỚI ─────────────────────────────────────────────────────
const FWD_MAX_PAGES = 400;
/** msgId của tin (riêng=0 / nhóm=1) gần nhất TRƯỚC mốc from, đọc từ todo-inbound.jsonl. null = không có. */
function lastKnownId(type: 0 | 1, from: number): string | null {
  try {
    if (!existsSync(INBOUND_FILE)) return null;
    let best: { ts: number; id: string } | null = null;
    for (const line of readFileSync(INBOUND_FILE, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const r = JSON.parse(line);
        if (r.type === type && r.ts <= from && r.msgId && (!best || r.ts > best.ts)) best = { ts: r.ts, id: String(r.msgId) };
      } catch { /* dong hong */ }
    }
    return best?.id ?? null;
  } catch { return null; }
}
async function pullWsForward(api: ZaloAPI, type: ThreadType, from: number, to: number, sink: (m: any, via: 'ws') => void, startId: string | null) {
  const seen = new Set<string>();
  const name = type === ThreadType.User ? 'RIENG' : 'NHOM';
  const f = (ms: number) => new Date(ms).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  let lastId: string | null = startId;
  let pages = 0; let msgs = 0; let reached = false;
  console.log(`[Backfill/VA04] ${name}: lat toi tu lastId=${lastId}`);
  while (pages < FWD_MAX_PAGES) {
    const batch = await requestPage(api, type, lastId);
    if (!batch || batch.length === 0) {
      console.log(`[Backfill/VA04] ${name} trang toi ${pages + 1}: ${batch ? 'rong' : 'HET GIO CHO'} (lastId=${lastId})`);
      if (pages === 0 && lastId !== null && lastId === startId) { lastId = null; startId = null; continue; } // thu lai tu con tro cua Zalo
      if (pages > 0 && batch) reached = true; // [VA05] het tin moi hon = da phu toi hien tai
      break;
    }
    pages++;
    let fresh = 0; let newest: any = null; let oldest: any = null;
    for (const m of batch) {
      const id = String(m?.data?.msgId ?? '');
      if (!id || seen.has(id)) continue;
      seen.add(id); fresh++; msgs++;
      sink(m, 'ws');
      if (!newest || Number(m.data.ts) > Number(newest.data.ts)) newest = m;
      if (!oldest || Number(m.data.ts) < Number(oldest.data.ts)) oldest = m;
    }
    if (pages <= 3 || pages % 20 === 0) console.log(`[Backfill/VA04] ${name} trang toi ${pages}: ${batch.length} tin (${fresh} moi) · ${oldest ? f(Number(oldest.data.ts)) : '-'} -> ${newest ? f(Number(newest.data.ts)) : '-'}`);
    if (fresh === 0 || !newest) break;
    if (Number(newest.data.ts) >= to - 60_000) { reached = true; break; }
    if (String(newest.data.msgId) === lastId) break;
    lastId = String(newest.data.msgId);
    await sleep(WS_PAGE_GAP_MS);
  }
  console.log(`[Backfill/VA04] ${name} xong: ${pages} trang, ${msgs} tin, ${reached ? 'DA PHU toi hien tai' : 'CHUA phu het'}`);
  return { pages, msgs, reached };
}
