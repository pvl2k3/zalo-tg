/**
 * Đồng bộ sổ việc với Google Sheets (qua web app Apps Script — scripts/google-sheet-apps-script.gs).
 *
 *   Bot → Sheet: mỗi khi todos.json đổi (thêm việc, bấm ✅/⏰/❌, lệnh /xong…) thì
 *                đẩy lại toàn bộ bảng, trễ vài giây để gộp nhiều thay đổi liền nhau.
 *   Sheet → Bot: bạn tick ô "Xong"/"Bỏ" trên Sheet → Apps Script ghi vào hàng đợi;
 *                cứ 30 giây bot lấy hàng đợi về, đánh dấu việc, rồi đẩy lại bảng.
 *
 * Bật bằng .env:
 *   TODO_SHEET_URL=https://script.google.com/macros/s/…/exec
 *   TODO_SHEET_SECRET=chuỗi-bí-mật (trùng với SECRET trong Apps Script)
 * Không có 2 dòng này thì module im lặng, không làm gì.
 *
 * Lỗi mạng/Google chỉ ghi log — không bao giờ làm hỏng bot hay bảng nhắc Telegram.
 */
import axios from 'axios';
import { addDays, diffDays, shortLabel, vnDate, vnMinuteOfDay, vnStamp } from './dates.js';
import { bucketize, LOOKAHEAD_DAYS } from './render.js';
import type { TodoFile, TodoItem, TodoStore } from './store.js';

const URL = process.env.TODO_SHEET_URL?.trim() ?? '';
const SECRET = process.env.TODO_SHEET_SECRET?.trim() ?? '';

const PUSH_DELAY_MS = 4_000;
const PULL_EVERY_MS = 30_000;
/** Đẩy lại định kỳ dù không đổi gì — để nhóm hạn (quá hạn/hôm nay) và cảnh báo "chưa quét" tự cập nhật theo giờ */
const REFRESH_EVERY_MS = 30 * 60_000;

export interface SheetEvent { ts: number; id: number; action: 'done' | 'drop' | string; value: boolean }

export function sheetEnabled(): boolean { return !!(URL && SECRET); }

const dmy = (iso: string) => { const [y, m, d] = iso.split('-'); return `${d}/${m}/${y}`; };
const dateOfMs = (ms: number) => dmy(vnDate(ms));

/** Dựng dữ liệu gửi lên Sheet. Hàm thuần — test được. */
export function sheetPayload(file: Readonly<TodoFile>, today: string, nowMs = Date.now()) {
  const b = bucketize(file.items, today);
  const groups: [string, string, TodoItem[]][] = [
    ['vip', '💰 Thanh toán NCC', b.pay],
    ['vip', '🛒 Mua hàng', b.buy],
    ['vip', '⭐ Ưu tiên', b.vip],
    ['overdue', '🔴 Quá hạn', b.overdue],
    ['today', '🟠 Hôm nay', b.today],
    ['week', `🟡 ${LOOKAHEAD_DAYS} ngày tới`, b.week],
    ['none', '⚪ Chưa rõ hạn', b.noDue],
    ['far', `📅 Sau ${shortLabel(addDays(today, LOOKAHEAD_DAYS))}`, b.far],
    ['snoozed', '😴 Đang hoãn', b.snoozed],
  ];
  const open = groups.flatMap(([groupKey, group, list]) => list.map((it) => ({
    id: it.id, group, groupKey, title: it.title,
    due: it.due ? `${shortLabel(it.due).split(' ')[0]} ${dmy(it.due)}` : '',
    late: it.due && it.due < today ? diffDays(it.due, today) : null,
    dueNote: it.dueNote ?? '', from: it.from ?? '', conv: it.conv ?? '',
    quote: it.quote ? it.quote.replace(/\s+/g, ' ').slice(0, 300) : '',
    source: it.source === 'tay' ? 'Tự thêm' : 'Claude',
    created: dateOfMs(it.createdAt),
  })));
  const byLabel: Record<string, string> = { nut: 'Bấm nút', lenh: 'Gõ lệnh', ai: 'Claude đoán', sheet: 'Tick trên Sheet' };
  const closed = file.items
    .filter((it) => it.status !== 'open')
    .sort((p, q) => (q.closedAt ?? q.updatedAt) - (p.closedAt ?? p.updatedAt))
    .map((it) => ({
      id: it.id, title: it.title, result: it.status === 'done' ? '✅ Xong' : '❌ Bỏ',
      by: it.closedBy ? byLabel[it.closedBy] ?? it.closedBy : '',
      closed: dateOfMs(it.closedAt ?? it.updatedAt), note: it.closeNote ?? '',
      from: it.from ?? '', conv: it.conv ?? '',
    }));
  // Tình trạng quét tin của Claude — không còn bảng nhắc Telegram nên báo ngay trên Sheet
  const scannedToday = file.lastScanDate === today;
  const scan = file.lastScanTs
    ? `Claude đã đọc tin Zalo tới ${vnStamp(file.lastScanTs)}` + (scannedToday || vnMinuteOfDay(nowMs) < 9 * 60 + 30 ? '' : '  ⚠ HÔM NAY CHƯA QUÉT (máy tắt hoặc lịch quét không chạy)')
    : '⚠ Claude chưa quét tin lần nào';
  return {
    title: `📋 VIỆC CẦN LÀM — cập nhật ${vnStamp(nowMs)}/${today.slice(0, 4)}   ·   ${scan}`,
    summary: `${open.length} việc đang mở · thanh toán NCC ${b.pay.length} · mua hàng ${b.buy.length} · ưu tiên ${b.vip.length} · quá hạn ${b.overdue.length} · hôm nay ${b.today.length} · ` +
      `${LOOKAHEAD_DAYS} ngày tới ${b.week.length} · chưa rõ hạn ${b.noDue.length}   ` +
      '— Tick ô Xong/Bỏ, bot tự cập nhật trong ~1 phút (tối đa). Sửa ô khác sẽ bị ghi đè.',
    open, closed,
  };
}

/**
 * Áp các ô vừa tick trên Sheet vào sổ. Trả về số việc đã đổi.
 * Tick → đóng việc; bỏ tick → mở lại (chỉ khi việc đang đóng đúng kiểu đó).
 */
export function applySheetEvents(store: TodoStore, events: readonly SheetEvent[]): number {
  let n = 0;
  for (const ev of [...events].sort((a, b) => a.ts - b.ts)) {
    const it = store.find(ev.id);
    if (!it) continue;
    const want = ev.action === 'done' ? 'done' : ev.action === 'drop' ? 'dropped' : null;
    if (!want) continue;
    if (ev.value && it.status === 'open') {
      store.setStatus(ev.id, want, 'sheet', want === 'dropped' ? 'tick Bỏ trên Google Sheet' : undefined, false); n++;
    } else if (!ev.value && it.status === want) {
      store.setStatus(ev.id, 'open', undefined, undefined, false); n++;
    }
  }
  if (n) store.save();
  return n;
}

// ── Chạy nền ──────────────────────────────────────────────────────────────────

let store: TodoStore | null = null;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let pullTimer: ReturnType<typeof setInterval> | null = null;
let busy = false;
let dirty = false;
let lastErrLog = 0;
let lastPush = 0;
/** Gọi khi Sheet vừa đổi trạng thái việc — để index.ts báo lên Telegram */
let onSheetChange: ((n: number) => void) | undefined;

async function call(body: Record<string, unknown>): Promise<any> {
  const res = await axios.post(URL, JSON.stringify({ ...body, secret: SECRET }), {
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    timeout: 60_000, maxRedirects: 5, responseType: 'json',
  });
  const data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
  if (!data?.ok) throw new Error(`Apps Script trả lỗi: ${data?.error ?? JSON.stringify(data).slice(0, 200)}`);
  return data;
}

function logErr(what: string, err: unknown): void {
  // Google chập chờn thì đừng xả log mỗi phút
  if (Date.now() - lastErrLog < 10 * 60_000) return;
  lastErrLog = Date.now();
  console.warn(`[Todo/Sheet] ${what} thất bại:`, err instanceof Error ? err.message : err);
}

async function sync(pushAnyway: boolean): Promise<void> {
  if (!store || busy) { if (pushAnyway) dirty = true; return; }
  busy = true;
  try {
    let changed = 0;
    try {
      const r = await call({ action: 'pull' });
      const events: SheetEvent[] = Array.isArray(r.events) ? r.events : [];
      if (events.length) {
        changed = applySheetEvents(store, events);
        console.log(`[Todo/Sheet] Nhận ${events.length} thao tác từ Sheet → đổi ${changed} việc`);
        if (changed) onSheetChange?.(changed);
      }
    } catch (err) { logErr('Lấy thao tác từ Sheet', err); }
    if (pushAnyway || dirty || changed || Date.now() - lastPush > REFRESH_EVERY_MS) {
      dirty = false;
      try { await call({ action: 'push', ...sheetPayload(store.get(), vnDate()) }); lastPush = Date.now(); }
      catch (err) { dirty = true; logErr('Đẩy bảng lên Sheet', err); }
    }
  } finally {
    busy = false;
  }
}

/** Gọi mỗi khi todos.json vừa được lưu. */
export function scheduleSheetPush(): void {
  if (!store) return;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => { pushTimer = null; void sync(true); }, PUSH_DELAY_MS);
  pushTimer.unref?.();
}

export function startSheetSync(s: TodoStore, onChange?: (n: number) => void): void {
  if (!sheetEnabled()) return;
  store = s;
  onSheetChange = onChange;
  console.log('[Todo/Sheet] Bật đồng bộ Google Sheets.');
  void sync(true);
  pullTimer = setInterval(() => { void sync(false); }, PULL_EVERY_MS);
}

export function stopSheetSync(): void {
  if (pullTimer) clearInterval(pullTimer);
  if (pushTimer) clearTimeout(pushTimer);
  pullTimer = null; pushTimer = null;
}
