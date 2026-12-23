/**
 * Dựng bảng nhắc việc gửi lên Telegram. Hàm thuần — không gọi mạng, không đọc
 * file — để test được.
 */
import { escapeHtml } from '../utils/format.js';
import { addDays, diffDays, longLabel, shortLabel } from './dates.js';
import type { TodoFile, TodoItem } from './store.js';
import { isBuy, isPay, isVip } from './vip.js';

export interface Button { text: string; callback_data: string }
export interface BoardMessage { html: string; keyboard: Button[][] }

/** Hiện trước bao nhiêu ngày. Nhắc việc có hạn trong 7 ngày tới. */
export const LOOKAHEAD_DAYS = 7;

/** Giới hạn Telegram là 4096 ký tự; chừa chỗ cho phần đầu/cuối. */
const MSG_BUDGET = 3500;
/** Bàn phím quá dài thì khó bấm trên điện thoại; tách sang tin kế tiếp. */
const ROWS_PER_MSG = 25;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface Buckets {
  /** Việc làm bill / hồ sơ thanh toán / công nợ NCC (xem vip.ts isPay) — đứng đầu tiên, mọi hạn */
  pay: TodoItem[];
  /** Việc mua hàng: đặt hàng, hỏi giá, chốt NCC, ĐĐH/PO, theo dõi giao (xem vip.ts isBuy) — ngay sau thanh toán */
  buy: TodoItem[];
  /** Việc của người quan trọng (xem vip.ts) — luôn đứng đầu, mọi hạn */
  vip: TodoItem[];
  overdue: TodoItem[]; today: TodoItem[]; week: TodoItem[]; far: TodoItem[]; noDue: TodoItem[];
  snoozed: TodoItem[];
}

export function bucketize(items: readonly TodoItem[], today: string): Buckets {
  const b: Buckets = { pay: [], buy: [], vip: [], overdue: [], today: [], week: [], far: [], noDue: [], snoozed: [] };
  const limit = addDays(today, LOOKAHEAD_DAYS);
  for (const it of items) {
    if (it.status !== 'open') continue;
    if (it.snoozeUntil && it.snoozeUntil > today) { b.snoozed.push(it); continue; }
    if (isPay(it)) { b.pay.push(it); continue; }
    if (isBuy(it)) { b.buy.push(it); continue; }
    if (isVip(it)) { b.vip.push(it); continue; }
    if (!it.due) b.noDue.push(it);
    else if (it.due < today) b.overdue.push(it);
    else if (it.due === today) b.today.push(it);
    else if (it.due <= limit) b.week.push(it);
    else b.far.push(it);
  }
  const byDue = (x: TodoItem, y: TodoItem) => (x.due ?? '').localeCompare(y.due ?? '') || x.id - y.id;
  // Ưu tiên: có hạn trước (sớm nhất lên đầu), chưa rõ hạn xuống cuối
  b.vip.sort((x, y) => (x.due ?? '9999').localeCompare(y.due ?? '9999') || x.id - y.id);
  b.pay.sort((x, y) => (x.due ?? '9999').localeCompare(y.due ?? '9999') || x.id - y.id);
  b.buy.sort((x, y) => (x.due ?? '9999').localeCompare(y.due ?? '9999') || x.id - y.id);
  b.overdue.sort(byDue); b.week.sort(byDue); b.far.sort(byDue);
  b.today.sort((x, y) => x.id - y.id); b.noDue.sort((x, y) => x.id - y.id);
  return b;
}

function itemBlock(it: TodoItem, today: string, showDate: boolean): string {
  let line = `<b>#${it.id}</b>${it.source === 'tay' ? ' ✍️' : ''} ${escapeHtml(cut(it.title, 200))}`;
  const when: string[] = [];
  if (it.due && showDate) when.push(shortLabel(it.due));
  if (it.due && it.due < today) when.push(`trễ ${diffDays(it.due, today)} ngày`);
  if (it.dueNote) when.push(cut(it.dueNote, 60));
  if (when.length) line += ` — <i>${escapeHtml(when.join(', '))}</i>`;
  const meta = [it.from, it.conv].filter(Boolean).map((s) => cut(String(s), 60));
  if (meta.length) line += `\n    ↳ ${escapeHtml(meta.join(' · '))}`;
  if (it.quote) line += `\n    <i>“${escapeHtml(cut(it.quote.replace(/\s+/g, ' '), 140))}”</i>`;
  return line;
}

function buttonsFor(it: TodoItem): Button[] {
  return [
    { text: `✅ ${it.id}`, callback_data: `td:x:${it.id}` },
    { text: `⏰ ${it.id}`, callback_data: `td:s:${it.id}` },
    { text: `❌ ${it.id}`, callback_data: `td:d:${it.id}` },
  ];
}

interface Block { html: string; rows: Button[][] }

export interface BoardOptions {
  /** Dòng tóm tắt đặt dưới tiêu đề (kết quả quét, cảnh báo…) — ĐÃ escape */
  summaryHtml?: string;
  /** Việc Claude vừa đoán là đã xong — hiện kèm nút mở lại */
  justClosedByAi?: readonly TodoItem[];
  /** Hiện đầy đủ việc hạn xa (lệnh /viec tatca) */
  showFar?: boolean;
}

export function renderBoard(file: Readonly<TodoFile>, today: string, opts: BoardOptions = {}): BoardMessage[] {
  const b = bucketize(file.items, today);
  const blocks: Block[] = [];

  let head = `📋 <b>VIỆC CẦN LÀM — ${escapeHtml(longLabel(today))}</b>`;
  if (opts.summaryHtml) head += `\n${opts.summaryHtml}`;
  blocks.push({ html: head, rows: [] });

  const section = (title: string, list: TodoItem[], showDate: boolean) => {
    if (!list.length) return;
    blocks.push({ html: `\n${title}`, rows: [] });
    for (const it of list) blocks.push({ html: itemBlock(it, today, showDate), rows: [buttonsFor(it)] });
  };

  section(`💰 <b>THANH TOÁN NCC</b> (${b.pay.length})`, b.pay, true);
  section(`🛒 <b>MUA HÀNG</b> (${b.buy.length})`, b.buy, true);
  section(`⭐ <b>ƯU TIÊN</b> (${b.vip.length})`, b.vip, true);
  section(`🔴 <b>QUÁ HẠN</b> (${b.overdue.length})`, b.overdue, true);
  section(`🟠 <b>HÔM NAY</b> (${b.today.length})`, b.today, false);
  if (b.week.length) {
    blocks.push({ html: `\n🟡 <b>7 NGÀY TỚI</b> (${b.week.length})`, rows: [] });
    let lastDay = '';
    for (const it of b.week) {
      if (it.due !== lastDay) {
        lastDay = it.due ?? '';
        blocks.push({ html: `<u>${escapeHtml(shortLabel(lastDay))}</u>`, rows: [] });
      }
      blocks.push({ html: itemBlock(it, today, false), rows: [buttonsFor(it)] });
    }
  }
  section(`⚪ <b>CHƯA RÕ HẠN</b> (${b.noDue.length})`, b.noDue, false);

  if (b.far.length) {
    if (opts.showFar) section(`📅 <b>HẠN SAU 7 NGÀY</b> (${b.far.length})`, b.far, true);
    else blocks.push({ html: `\n📅 Còn ${b.far.length} việc hạn sau ${escapeHtml(shortLabel(addDays(today, LOOKAHEAD_DAYS)))} — gõ /viec tatca để xem.`, rows: [] });
  }
  if (b.snoozed.length) {
    blocks.push({ html: `😴 Đang hoãn: ${b.snoozed.map((it) => `#${it.id}`).join(', ')} (sẽ hiện lại khi hết hoãn)`, rows: [] });
  }

  if (opts.justClosedByAi?.length) {
    blocks.push({ html: '\n✔️ <b>Claude đoán đã xong</b> (sai thì bấm ↩ để mở lại):', rows: [] });
    for (const it of opts.justClosedByAi) {
      let line = `<s>#${it.id} ${escapeHtml(cut(it.title, 150))}</s>`;
      if (it.closeNote) line += `\n    <i>${escapeHtml(cut(it.closeNote, 140))}</i>`;
      blocks.push({ html: line, rows: [[{ text: `↩ Mở lại ${it.id}`, callback_data: `td:u:${it.id}` }]] });
    }
  }

  const total = b.pay.length + b.buy.length + b.vip.length + b.overdue.length + b.today.length + b.week.length + b.noDue.length;
  if (total === 0) blocks.push({ html: '\n🎉 Không có việc nào trong 7 ngày tới.', rows: [] });
  blocks.push({
    html: '\n<i>✅ xong · ⏰ hoãn sang mai · ❌ không phải việc\n' +
      'Thêm tay: reply 1 tin rồi gõ /todo nội dung @hạn (vd @thứ 6, @mai, @05/10)</i>',
    rows: [],
  });

  // Ghép khối thành tin, không vượt giới hạn ký tự và số hàng nút
  const out: BoardMessage[] = [];
  let cur: BoardMessage = { html: '', keyboard: [] };
  for (const blk of blocks) {
    const tooLong = cur.html.length + blk.html.length + 1 > MSG_BUDGET;
    const tooManyRows = cur.keyboard.length + blk.rows.length > ROWS_PER_MSG;
    if (cur.html && (tooLong || tooManyRows)) { out.push(cur); cur = { html: '', keyboard: [] }; }
    cur.html += (cur.html ? '\n' : '') + blk.html;
    cur.keyboard.push(...blk.rows);
  }
  if (cur.html) out.push(cur);
  return out;
}
