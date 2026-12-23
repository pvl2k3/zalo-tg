/**
 * MODULE NHẮC VIỆC
 *
 * Luồng hằng ngày:
 *   xx:50  Mỗi giờ, scripts/quet-viec-vps.sh nhờ Claude đọc data/messages.db (tin Zalo đã qua bridge),
 *          lọc ra việc cần làm, thả kết quả vào data/todo-inbox/*.json
 *   ≤30s   Bot nhặt file đó, gộp vào data/todos.json, gửi BẢNG NHẮC vào chat
 *          riêng giữa chủ và bot (KHÔNG gửi vào nhóm)
 *   09:30  Nếu đã từng quét mà tới giờ này hôm nay vẫn chưa có bảng nào (máy tắt, lịch quét
 *          hỏng…) thì bot tự gửi bảng từ danh sách đang có, kèm cảnh báo.
 *
 * Lệnh (chỉ chủ dùng được):
 *   /nhacviec           đăng ký nhận bảng nhắc (gõ trong chat riêng với bot)
 *   /viec [tatca]       xem bảng ngay
 *   /excel              gửi bảng việc dạng file Excel (tự gửi kèm bảng nhắc mỗi sáng)
 *   /todo nội dung @hạn thêm việc bằng tay; reply vào một tin để kèm câu gốc
 *   /xong 12 13         đánh dấu xong
 *   /hoan 12 [hạn]      hoãn sang mai, hoặc dời hạn: /hoan 12 thứ 6
 *
 * QUAN TRỌNG: setupTodo() phải được gọi TRƯỚC setupTelegramHandler(). Telegraf chạy
 * middleware theo thứ tự đăng ký; lệnh /todo gõ trong một topic mà không được
 * bắt trước thì handler 'message' sẽ chuyển nguyên câu "/todo …" sang Zalo —
 * tức là gửi thẳng cho người bên Zalo.
 */
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, appendFileSync } from 'fs';
import path from 'path';
import type { Context } from 'telegraf';
import { tgBot, tg } from '../telegram/bot.js';
import { coQuyen } from '../telegram/quyen.js';
import { config } from '../config.js';
import { store as topicStore, userCache, selfInfo } from '../store.js';
import { escapeHtml } from '../utils/format.js';
import { addDays, parseDue, vnDate, vnMinuteOfDay, vnStamp, longLabel, shortLabel } from './dates.js';
import { TodoStore, type TodoItem } from './store.js';
import { applyInbox, archiveInbox, listInbox, parseInbox, readInboxFile } from './inbox.js';
import { renderBoard, type BoardOptions, type Button } from './render.js';
import { buildTodoXlsx } from './xlsx.js';
import { buyKeywords, payKeywords, setBuyKeywords, setPayKeywords, setVipNames, vipNames } from './vip.js';
import { scheduleSheetPush, sheetEnabled, startSheetSync, stopSheetSync } from './gsheet.js';
import { catchUpMedia, cleanupMedia, saveManual, transcribe, whisperReady } from './media.js';
import { registerHoi } from '../hoi/index.js';
import { registerDieuKhien } from './dieu-khien.js';

const TODO_FILE  = path.resolve(config.dataDir, 'todos.json');
const INBOX_DIR  = path.resolve(config.dataDir, 'todo-inbox');
const NAMES_FILE = path.resolve(config.dataDir, 'zalo-names.json');
const CONFIG_FILE = path.resolve(config.dataDir, 'todo-config.json');
const OUTGOING_FILE = path.resolve(config.dataDir, 'todo-outgoing.jsonl');
/** Giữ nhật ký tin gõ từ Telegram bao nhiêu ngày */
const OUTGOING_KEEP_DAYS = 14;

/** 09:30 — giờ bot tự gửi bảng nếu hôm nay chưa nhận kết quả quét của Claude */
const FALLBACK_MINUTE = 9 * 60 + 30;

let todo: TodoStore | null = null;
const timers: ReturnType<typeof setInterval>[] = [];
let inboxBusy = false;
/** File đã xử lý trong lần chạy này — phòng khi chuyển sang done/ bị lỗi thì không gộp lặp */
const processed = new Set<string>();

// ── Tiện ích ─────────────────────────────────────────────────────────────────

function ownerId(): number | null { return todo?.get().ownerChatId ?? null; }

function isOwner(ctx: Context): boolean {
  const o = ownerId();
  return o !== null && ctx.from?.id === o;
}

async function sendBoard(opts: BoardOptions = {}): Promise<boolean> {
  const chat = ownerId();
  if (!todo || chat === null) return false;
  const today = vnDate();
  for (const m of renderBoard(todo.get(), today, opts)) {
    await tg.sendMessage(chat, m.html, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(m.keyboard.length ? { reply_markup: { inline_keyboard: m.keyboard } } : {}),
    });
  }
  todo.patch({ lastReminderDate: today });
  return true;
}

/**
 * Gửi kèm file Excel của sổ việc (để mở, lọc, in).
 * Lỗi ở đây chỉ ghi log — không được làm hỏng việc gửi bảng nhắc.
 */
async function sendExcel(summaryHtml?: string): Promise<void> {
  const chat = ownerId();
  if (!todo || chat === null) return;
  try {
    const today = vnDate();
    const summary = summaryHtml
      ? summaryHtml.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s*\n\s*/g, ' · ')
      : undefined;
    const buf = buildTodoXlsx(todo.get(), today, { summary });
    const [y, m, d] = today.split('-');
    await tg.sendDocument(chat, { source: buf, filename: `Viec-can-lam_${d}-${m}-${y}.xlsx` },
      { caption: '📊 Bảng việc dạng Excel (trang 2: việc đã đóng)' });
  } catch (err) {
    console.warn('[Todo] Gửi file Excel thất bại:', err);
  }
}

async function dm(html: string): Promise<void> {
  const chat = ownerId();
  if (chat === null) return;
  await tg.sendMessage(chat, html, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } })
    .catch((err: unknown) => console.warn('[Todo] Gửi tin riêng thất bại:', err));
}

/** Xoá tin lệnh trong nhóm cho gọn. */
async function deleteIfGroup(ctx: Context): Promise<void> {
  if (ctx.chat?.id !== config.telegram.groupId || !ctx.message) return;
  await tg.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => undefined);
}

function commandArgs(ctx: Context): string {
  const text = ctx.message && 'text' in ctx.message ? ctx.message.text : '';
  return text.replace(/^\/\S+\s*/, '').trim();
}

function idsFrom(s: string): number[] {
  return [...s.matchAll(/#?(\d+)/g)].map((m) => Number(m[1])).filter((n) => n > 0);
}

// ── Người quan trọng (data/todo-config.json → nguoiQuanTrong) ────────────────
// Đọc lại mỗi phút: sửa file là có hiệu lực, khỏi khởi động lại bot.

let vipSig = '';
/** todo-config.json → guiBangTelegram: false = chỉ dùng Google Sheet, không tự gửi bảng/file lên Telegram */
let sendTelegram = true;
/** todo-config.json → nhanTinThang: false = tắt việc "nhắn thẳng cho bot là thành việc" (vẫn dùng /them) */
let nhanTinThang = true;
function loadVip(): void {
  try {
    const raw = existsSync(CONFIG_FILE) ? readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '') : '{}';
    if (raw === vipSig) return;
    vipSig = raw;
    const cfg = JSON.parse(raw) ?? {};
    const list = cfg.nguoiQuanTrong;
    setVipNames(Array.isArray(list) ? list : []);
    setPayKeywords(Array.isArray(cfg.tuKhoaThanhToan) ? cfg.tuKhoaThanhToan : null);
    setBuyKeywords(Array.isArray(cfg.tuKhoaMuaHang) ? cfg.tuKhoaMuaHang : null);
    sendTelegram = cfg.guiBangTelegram !== false;
    nhanTinThang = cfg.nhanTinThang !== false;
    console.log(`[Todo] Tự gửi bảng nhắc lên Telegram: ${sendTelegram ? 'BẬT' : 'TẮT (chỉ Google Sheet)'}`);
    console.log(`[Todo] Nhắn thẳng cho bot (chat riêng) = thêm việc: ${nhanTinThang ? 'BẬT' : 'TẮT'}`);
    console.log(`[Todo] Người quan trọng: ${vipNames().length ? vipNames().join(' · ') : '(chưa có)'}`);
    console.log(`[Todo] Từ khoá việc thanh toán NCC (lên đầu bảng): ${payKeywords().join(' · ') || '(tắt)'}`);
    console.log(`[Todo] Từ khoá việc mua hàng (ngay sau thanh toán): ${buyKeywords().join(' · ') || '(tắt)'}`);
    scheduleSheetPush();
  } catch (err) {
    console.warn('[Todo] Không đọc được todo-config.json:', err);
  }
}

// ── Sổ tên Zalo ───────────────────────────────────────────────────────────────
// messages.db chỉ lưu uid người gửi. Tên nằm trong bộ nhớ (userCache) và mất khi
// tắt bot, nên cứ 10 phút ghi ra file một lần, GỘP với tên đã lưu từ trước.

function dumpNames(): void {
  try {
    let old: { names?: Record<string, string>; self?: { uid?: string; name?: string } } = {};
    if (existsSync(NAMES_FILE)) {
      try { old = JSON.parse(readFileSync(NAMES_FILE, 'utf8')); } catch { old = {}; }
    }
    const names: Record<string, string> = { ...(old.names ?? {}) };
    let changed = false;
    for (const [uid, name] of userCache.entries()) {
      if (name && names[uid] !== name) { names[uid] = name; changed = true; }
    }
    const self = {
      uid:  selfInfo.getUid()  ?? old.self?.uid,
      name: selfInfo.getName() ?? old.self?.name,
    };
    if (self.uid !== old.self?.uid || self.name !== old.self?.name) changed = true;
    if (!changed) return;
    mkdirSync(path.dirname(NAMES_FILE), { recursive: true });
    const tmp = `${NAMES_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), self, names }, null, 1), 'utf8');
    try { renameSync(tmp, NAMES_FILE); } catch { writeFileSync(NAMES_FILE, JSON.stringify({ updatedAt: Date.now(), self, names }, null, 1), 'utf8'); }
  } catch (err) {
    console.warn('[Todo] Không ghi được sổ tên Zalo:', err);
  }
}

// ── Nhật ký tin gõ từ Telegram ────────────────────────────────────────────────
// messages.db CHỈ lưu tin chiều Zalo → Telegram. Câu chủ gõ trong topic Telegram
// (bot chuyển sang Zalo) không nằm trong đó — mà đó lại là chỗ hay có câu hứa
// kiểu "để em gửi báo giá thứ 6". Không ghi lại thì Claude không bao giờ thấy.
// Chỉ ĐỌC rồi cho đi tiếp (next), không đụng gì tới việc chuyển tin sang Zalo.

function logOutgoing(ctx: Context): void {
  const msg = ctx.message;
  if (!msg || ctx.chat?.id !== config.telegram.groupId || !ctx.from || ctx.from.is_bot) return;
  const text = ('text' in msg && msg.text) || ('caption' in msg && msg.caption) || '';
  if (!text || text.startsWith('/')) return;
  // Tin cũ bị Telegram phát lại lúc khởi động — handler chính cũng bỏ qua, ở đây cũng bỏ
  if (msg.date && Date.now() / 1000 - msg.date > config.telegram.maxMessageAgeSec) return;
  const topicId = 'message_thread_id' in msg ? msg.message_thread_id : undefined;
  const entry = topicId ? topicStore.getEntryByTopic(topicId) : undefined;
  if (!entry) return;
  const line = JSON.stringify({
    ts: msg.date * 1000, zaloId: entry.zaloId, type: entry.type, conv: entry.name,
    fromTg: ctx.from.id, isOwner: ctx.from.id === ownerId(),
    name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' '),
    text: text.slice(0, 2000),
  });
  appendFileSync(OUTGOING_FILE, `${line}\n`, 'utf8');
}

/** Bỏ dòng cũ hơn OUTGOING_KEEP_DAYS ngày — chạy lúc khởi động. */
function trimOutgoing(): void {
  if (!existsSync(OUTGOING_FILE)) return;
  try {
    const cutoff = Date.now() - OUTGOING_KEEP_DAYS * 24 * 60 * 60 * 1000;
    const lines = readFileSync(OUTGOING_FILE, 'utf8').split('\n').filter(Boolean);
    const keep = lines.filter((l) => { try { return JSON.parse(l).ts >= cutoff; } catch { return false; } });
    if (keep.length === lines.length) return;
    const tmp = `${OUTGOING_FILE}.tmp`;
    writeFileSync(tmp, keep.map((l) => `${l}\n`).join(''), 'utf8');
    renameSync(tmp, OUTGOING_FILE);
  } catch (err) {
    console.warn('[Todo] Không dọn được nhật ký tin gõ từ Telegram:', err);
  }
}

// ── Hộp thư kết quả của Claude ────────────────────────────────────────────────

async function processInbox(): Promise<void> {
  if (!todo || inboxBusy) return;
  inboxBusy = true;
  try {
    for (const file of listInbox(INBOX_DIR)) {
      if (processed.has(file)) continue;
      processed.add(file);
      let parsed;
      try {
        parsed = parseInbox(readInboxFile(file));
      } catch (err) {
        console.error(`[Todo] File kết quả hỏng ${path.basename(file)}:`, err);
        archiveInbox(file, 'bad');
        await dm(`⚠️ File kết quả quét tin <code>${escapeHtml(path.basename(file))}</code> bị hỏng, đã bỏ qua ` +
          `(chuyển sang todo-inbox/bad/).\nLỗi: ${escapeHtml(String(err instanceof Error ? err.message : err))}`);
        continue;
      }
      const { inbox, problems } = parsed;
      const res = applyInbox(todo, inbox);
      todo.patch({ lastScanDate: vnDate() });
      archiveInbox(file, 'done');

      const skipped = [...problems, ...res.skipped];
      console.log(`[Todo] Nhận ${path.basename(file)}: +${res.added.length} việc, đóng ${res.closed.length}, ` +
        `sửa ${res.updated.length}, bỏ qua ${skipped.length}`);
      for (const s of skipped) console.log(`[Todo]   bỏ qua: ${s}`);

      const range = inbox.scannedFrom && inbox.scannedUntil
        ? ` (${vnStamp(inbox.scannedFrom)} → ${vnStamp(inbox.scannedUntil)})` : '';
      let summary = `🤖 Claude đã đọc ${inbox.messageCount} tin Zalo${escapeHtml(range)}: ` +
        `<b>+${res.added.length}</b> việc mới` +
        (res.updated.length ? `, sửa ${res.updated.length}` : '') +
        (res.closed.length ? `, đoán xong ${res.closed.length}` : '') + '.';
      if (res.added.length) summary += `\nMới: ${res.added.map((it) => `#${it.id}`).join(', ')}`;
      if (inbox.note) summary += `\n📝 ${escapeHtml(inbox.note)}`;
      if (skipped.length) summary += `\n<i>Bỏ qua ${skipped.length} mục lỗi/trùng (xem log).</i>`;

      if (!sendTelegram) { todo.patch({ lastReminderDate: vnDate() }); continue; }
      // Quét mỗi giờ: lượt không có gì đổi mà hôm nay đã gửi bảng rồi thì thôi, khỏi dội cùng một bảng cả ngày
      if (!res.added.length && !res.updated.length && !res.closed.length && !inbox.note && !skipped.length
        && todo.get().lastReminderDate === vnDate()) continue;
      if (ownerId() === null) {
        console.warn('[Todo] Chưa có ai đăng ký nhận bảng nhắc — gõ /nhacviec trong chat riêng với bot.');
        continue;
      }
      await sendBoard({ summaryHtml: summary, justClosedByAi: res.closed });
      await sendExcel(summary);
    }
  } catch (err) {
    console.error('[Todo] Lỗi xử lý hộp thư:', err);
  } finally {
    inboxBusy = false;
  }
}

async function fallbackCheck(): Promise<void> {
  if (!todo || ownerId() === null || !sendTelegram) return;
  const today = vnDate();
  if (todo.get().lastReminderDate === today) return;
  if (vnMinuteOfDay() < FALLBACK_MINUTE) return;
  if (listInbox(INBOX_DIR).some((f) => !processed.has(f))) return;   // kết quả vừa tới, để processInbox gửi
  const last = todo.get().lastScanDate;
  if (!last) return;   // chưa bật quét bằng Claude bao giờ thì không có gì để nhắc
  const summary = '⚠️ <b>Hôm nay Claude chưa quét tin Zalo</b> (máy tắt hoặc lịch quét không chạy). ' +
    'Danh sách dưới đây là việc đã có từ trước, <u>chưa có việc mới từ tin nhắn</u>.' +
    `\nLần quét gần nhất: ${escapeHtml(longLabel(last))}.`;
  const sent = await sendBoard({ summaryHtml: summary })
    .catch((err: unknown) => { console.warn('[Todo] Gửi bảng dự phòng thất bại:', err); return false; });
  if (sent) await sendExcel(summary);
}

// ── Nút bấm ───────────────────────────────────────────────────────────────────

function doneRow(id: number, label: string): Button[] {
  return [{ text: `${label} · ↩ mở lại`, callback_data: `td:u:${id}` }];
}
function openRow(id: number): Button[] {
  return [
    { text: `✅ ${id}`, callback_data: `td:x:${id}` },
    { text: `⏰ ${id}`, callback_data: `td:s:${id}` },
    { text: `❌ ${id}`, callback_data: `td:d:${id}` },
  ];
}

async function onButton(ctx: Context, action: string, id: number): Promise<void> {
  if (!todo) return;
  if (!isOwner(ctx)) { await ctx.answerCbQuery('⛔ Chỉ chủ bot dùng được nút này.'); return; }
  const it = todo.find(id);
  if (!it) { await ctx.answerCbQuery(`Không tìm thấy việc #${id}`); return; }

  let row: Button[];
  let toast: string;
  const tomorrow = addDays(vnDate(), 1);
  switch (action) {
    case 'x': todo.setStatus(id, 'done', 'nut'); row = doneRow(id, `✔ #${id} xong`); toast = `✅ Xong #${id}`; break;
    case 'd': todo.setStatus(id, 'dropped', 'nut', 'bấm ❌ không phải việc'); row = doneRow(id, `🗑 #${id} bỏ`); toast = `❌ Đã bỏ #${id}`; break;
    case 's': todo.snooze(id, tomorrow); row = doneRow(id, `😴 #${id} hoãn tới ${shortLabel(tomorrow)}`); toast = `⏰ Hoãn #${id} sang mai`; break;
    case 'u': todo.setStatus(id, 'open', undefined); row = openRow(id); toast = `↩ Mở lại #${id}`; break;
    default: await ctx.answerCbQuery(); return;
  }
  await ctx.answerCbQuery(toast).catch(() => undefined);

  // Chỉ thay hàng nút của việc này — không dựng lại cả tin, đỡ nhảy màn hình
  const msg = ctx.callbackQuery?.message;
  const kb: Button[][] | undefined = msg && 'reply_markup' in msg ? (msg.reply_markup?.inline_keyboard as Button[][] | undefined) : undefined;
  if (!kb) return;
  const newKb = kb.map((r) => (r.some((b) => typeof b.callback_data === 'string' && b.callback_data.endsWith(`:${id}`)) ? row : r));
  await ctx.editMessageReplyMarkup({ inline_keyboard: newKb }).catch(() => undefined);
}

// ── Tự thêm việc: nhắn thẳng cho bot ─────────────────────────────────────────
// Trong CHAT RIÊNG với bot, chủ nhắn chữ / gửi ảnh / gửi ghi âm (không phải lệnh) là thành một việc.
//   - chữ: "gửi báo giá ống PPR @thứ 6" → việc có hạn thứ 6
//   - ảnh: caption là nội dung việc; không caption → Claude xem ảnh ở lần quét tới rồi đặt tiêu đề
//   - ghi âm: Whisper chép chữ ngay trên máy → tiêu đề có "(?)" vì chép tự động có thể sai
// Mỗi việc mới kèm nút ✅ ⏰ ❌ — gõ nhầm thì bấm ❌.

type ManualMedia = { kind: 'photo' | 'voice'; fileId: string };

async function addFromOwnerMessage(ctx: Context): Promise<void> {
  const store = todo;
  const chat = ownerId();
  const msg = ctx.message;
  if (!store || chat === null || !msg) return;

  let raw = (('text' in msg && msg.text) || ('caption' in msg && msg.caption) || '').trim();
  let media: ManualMedia | null = null;
  if ('photo' in msg && msg.photo?.length) media = { kind: 'photo', fileId: msg.photo[msg.photo.length - 1].file_id };
  else if ('voice' in msg && msg.voice) media = { kind: 'voice', fileId: msg.voice.file_id };
  else if ('audio' in msg && msg.audio) media = { kind: 'voice', fileId: msg.audio.file_id };
  if (!raw && !media) return;

  // "@hạn" ở CUỐI câu, trước nó phải là dấu cách (giống /todo)
  let due: string | null = null;
  const m = /(?:^|\s)@([^@]+)$/.exec(raw);
  if (m) {
    due = parseDue(m[1], vnDate());
    if (!due) {
      await dm(`❌ Không hiểu hạn "<b>${escapeHtml(m[1])}</b>". Chưa thêm việc — gõ lại.\n` +
        'Dùng: @hôm nay, @mai, @mốt, @thứ 6, @cn, @05/10, @05/10/2026');
      return;
    }
    raw = raw.slice(0, m.index).trim();
  }

  const title = raw
    ? raw.replace(/\s+/g, ' ').slice(0, 150)
    : media?.kind === 'voice' ? '(?) Ghi âm — đang chép chữ…' : '(?) Xem ảnh đính kèm';
  const it = store.add({ title, due, source: 'tay', ...(media?.kind === 'photo' && !raw ? { needsRead: true } : {}) });
  await tg.sendMessage(chat,
    `✍️ Đã thêm <b>#${it.id}</b> ${escapeHtml(it.title)}` +
    (it.due ? ` — hạn <b>${escapeHtml(shortLabel(it.due))}</b>` : ' — chưa có hạn') +
    (media ? `\n📎 đang lưu ${media.kind === 'voice' ? 'ghi âm' : 'ảnh'}…` : ''),
    { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [openRow(it.id)] } },
  );
  if (media) void attachManualMedia(store, it, media, raw);
}

/** Tải ảnh/ghi âm chủ gửi về máy, chép chữ nếu là ghi âm. Chạy nền, lỗi chỉ báo lại cho chủ. */
async function attachManualMedia(store: TodoStore, it: TodoItem, media: ManualMedia, caption: string): Promise<void> {
  const what = media.kind === 'voice' ? 'ghi âm' : 'ảnh';
  try {
    const link = await tg.getFileLink(media.fileId);
    const file = await saveManual(link.href, it.id, media.kind);
    if (!file) {
      delete it.needsRead;
      if (!caption) it.title = `(?) ${what} đính kèm — không tải được về máy`;
      it.updatedAt = Date.now();
      store.save();
      await dm(`⚠️ #${it.id}: không tải được ${what} về máy, việc chỉ có phần chữ.`);
      return;
    }
    it.attach = path.basename(file);
    if (media.kind === 'voice') {
      const text = await transcribe(file);
      if (text) {
        const flat = text.replace(/\s+/g, ' ').trim();
        if (!caption) it.title = `(?) ${flat.slice(0, 140)}`;
        it.quote = flat.slice(0, 500);
        await dm(`🎙 <b>#${it.id}</b> chép chữ ghi âm (tự động, có thể nghe sai — kiểm tra lại):\n<i>${escapeHtml(flat.slice(0, 800))}</i>`);
      } else {
        if (!caption) it.title = '(?) Ghi âm — chưa chép được chữ, tự nghe lại';
        await dm(`⚠️ #${it.id}: lưu được ghi âm nhưng chưa chép được chữ${whisperReady() ? '' : ' (Whisper chưa cài)'}.`);
      }
    } else if (!caption) {
      await dm(`🖼 #${it.id}: đã lưu ảnh. Lần quét tới Claude sẽ xem ảnh rồi đặt lại tiêu đề.`);
    }
    it.updatedAt = Date.now();
    store.save();
  } catch (err) {
    console.error(`[Todo] Lỗi lưu ${what} cho #${it.id}:`, err);
  }
}

// ── Đăng ký lệnh ──────────────────────────────────────────────────────────────

/**
 * Bọc mọi handler trong try/catch.
 * Dự án KHÔNG đặt tgBot.catch(), nên một lỗi lọt ra ngoài handler (ví dụ
 * Telegram trả 403 vì chủ đã chặn bot) sẽ làm Telegraf dừng vòng nhận tin →
 * bot thoát → run-bot.bat khởi động lại. Nhắc việc hỏng không được kéo sập bridge.
 */
function safe<C extends Context>(name: string, fn: (ctx: C) => Promise<void>): (ctx: C) => Promise<void> {
  return async (ctx) => {
    try { await fn(ctx); } catch (err) { console.error(`[Todo] Lỗi ${name}:`, err); }
  };
}

/**
 * Đăng ký chat riêng hiện tại làm nơi nhận bảng nhắc.
 * Dùng chung cho /nhacviec và nút Start (bấm Start là đủ, khỏi gõ thêm lệnh).
 */
async function registerOwner(ctx: Context): Promise<void> {
  if (!todo || !ctx.from || !ctx.chat || ctx.chat.type !== 'private') return;
  const cur = ownerId();
  if (cur !== null && cur !== ctx.from.id) {
    await ctx.reply('⛔ Bot đã có chủ nhận nhắc việc rồi.');
    return;
  }
  // Chỉ người quản trị supergroup bridge mới được đăng ký — người lạ nhắn bot
  // không được nhận danh sách việc (trong đó có trích tin nhắn công việc).
  if (!(await coQuyen((nhom, nguoi) => tg.getChatMember(nhom, nguoi), config.telegram.groupId, ctx.from.id))) {
    await ctx.reply('⛔ Chỉ quản trị viên của nhóm bridge mới đăng ký được.');
    console.warn(`[Todo] Từ chối /nhacviec từ user ${ctx.from.id}`);
    return;
  }
  todo.patch({ ownerChatId: ctx.chat.id });
  console.log(`[Todo] Đã đăng ký nhận bảng nhắc: chat ${ctx.chat.id}`);
  await ctx.reply(`✅ Đã đăng ký. Bảng nhắc việc sẽ gửi vào chat này.\n\n${HELP}`, { parse_mode: 'HTML' });
  await sendBoard({});
}

const HELP =
  '<b>Nhắc việc</b>\n' +
  'Đã bật lịch quét thì Claude đọc tin Zalo mỗi giờ, lọc việc cần làm và gửi bảng vào đây.\n\n' +
  '/viec — xem bảng ngay (/viec tatca: cả việc hạn xa)\n' +
  '/excel — gửi bảng việc dạng file Excel\n' +
  '✍️ <b>Thêm việc:</b> cứ nhắn thẳng cho bot ở đây (chữ, ảnh, ghi âm) — ví dụ <code>gửi báo giá ống PPR @thứ 6</code>. ' +
  'Ảnh: caption là nội dung, không caption thì Claude xem ảnh giúp. Ghi âm: bot chép chữ tự động. Gõ nhầm thì bấm ❌.\n' +
  '/them nội dung @hạn — cách gõ lệnh tương đương (/todo cũng được). Trong topic Zalo: reply vào tin rồi gõ /todo để kèm câu gốc\n' +
  '   hạn hiểu được: @hôm nay, @mai, @mốt, @thứ 6, @cn, @05/10, @05/10/2026\n' +
  '/xong 12 — đánh dấu xong (nhiều số cách nhau bằng dấu cách)\n' +
  '/hoan 12 — hoãn sang mai · /hoan 12 thứ 6 — dời hạn';

function register(): void {
  // Đăng ký ĐẦU TIÊN để thấy mọi tin; luôn gọi next() để các handler khác chạy bình thường
  tgBot.on('message', async (ctx, next) => {
    try { logOutgoing(ctx); } catch (err) { console.warn('[Todo] Ghi nhật ký tin gõ lỗi:', err); }
    await next();
  });

  tgBot.command('nhacviec', safe('/nhacviec', async (ctx) => {
    if (!todo) return;
    console.log(`[Todo] Nhận /nhacviec từ user ${ctx.from.id} trong chat ${ctx.chat.id} (${ctx.chat.type})`);
    if (ctx.chat.type !== 'private') {
      // Trước đây chỉ xoá lệnh rồi im lặng → chủ gõ trong nhóm, lệnh biến mất,
      // không biết vì sao không đăng ký được.
      // Giờ trả lời ngay trong topic kèm link chat riêng, 60 giây sau tự xoá cả hai.
      const threadId = ctx.message && 'message_thread_id' in ctx.message ? ctx.message.message_thread_id : undefined;
      const botName = ctx.botInfo?.username ?? '';
      const hint = await ctx.reply(
        `👉 Lệnh /nhacviec phải gõ trong CHAT RIÊNG với bot${botName ? `: https://t.me/${botName}?start=nhacviec` : ''}\n` +
        '(Bấm link → bấm Start là xong. Tin này tự xoá sau 60 giây.)',
        threadId ? { message_thread_id: threadId } : {},
      ).catch(() => undefined);
      const cmdId = ctx.message?.message_id;
      setTimeout(() => {
        if (cmdId) void tg.deleteMessage(ctx.chat.id, cmdId).catch(() => undefined);
        if (hint) void tg.deleteMessage(ctx.chat.id, hint.message_id).catch(() => undefined);
      }, 60_000).unref?.();
      return;
    }
    await registerOwner(ctx);
  }));

  tgBot.command('start', safe('/start', async (ctx) => {
    if (ctx.chat.type !== 'private') return;
    console.log(`[Todo] Nhận /start từ user ${ctx.from.id}`);
    if (isOwner(ctx)) await ctx.reply(HELP, { parse_mode: 'HTML' });
    else await registerOwner(ctx);   // bấm Start = đăng ký luôn (vẫn kiểm tra quyền admin)
  }));

  tgBot.command('viec', safe('/viec', async (ctx) => {
    if (!todo || !isOwner(ctx)) return;
    await deleteIfGroup(ctx);
    const showFar = /tat\s*ca|tất\s*cả|all/i.test(commandArgs(ctx));
    await sendBoard({ showFar }).catch((err: unknown) => console.warn('[Todo] /viec lỗi:', err));
  }));

  tgBot.command(['excel', 'xlsx'], safe('/excel', async (ctx) => {
    if (!todo || !isOwner(ctx)) return;
    await deleteIfGroup(ctx);
    await sendExcel();
  }));

  tgBot.command(['todo', 'them'], safe('/todo', async (ctx) => {
    if (!todo) return;
    if (!isOwner(ctx)) {
      // Không chuyển sang Zalo, không trả lời trong nhóm. Chỉ ghi log.
      console.warn(`[Todo] Bỏ qua /todo từ user ${ctx.from?.id ?? '?'} (không phải chủ hoặc chưa /nhacviec)`);
      return;
    }
    await deleteIfGroup(ctx);

    let text = commandArgs(ctx);
    let due: string | null = null;
    // "@hạn" ở CUỐI câu, trước nó phải là dấu cách — email kiểu a@b.com không bị hiểu nhầm
    const m = /(?:^|\s)@([^@]+)$/.exec(text);
    if (m) {
      due = parseDue(m[1], vnDate());
      if (!due) {
        await dm(`❌ Không hiểu hạn "<b>${escapeHtml(m[1])}</b>". Chưa thêm việc.\n` +
          'Dùng: @hôm nay, @mai, @mốt, @thứ 6, @cn, @05/10, @05/10/2026');
        return;
      }
      text = text.slice(0, m.index).trim();
    }

    // Reply vào một tin Zalo trong topic → lấy câu gốc + tên hội thoại
    const reply = ctx.message && 'reply_to_message' in ctx.message ? ctx.message.reply_to_message : undefined;
    let quote: string | undefined;
    let from: string | undefined;
    let conv: string | undefined;
    if (reply) {
      const raw = ('text' in reply && reply.text) || ('caption' in reply && reply.caption) || '';
      // Tin nhóm có dạng "Tên:\nnội dung" (xem formatGroupMsg)
      const mm = /^([^\n]{1,64}):\n([\s\S]*)$/.exec(raw);
      if (mm) { from = mm[1].trim(); quote = mm[2].trim(); } else quote = raw.trim();
      const threadId = ctx.message && 'message_thread_id' in ctx.message ? ctx.message.message_thread_id : undefined;
      const entry = threadId ? topicStore.getEntryByTopic(threadId) : undefined;
      if (entry) {
        conv = entry.name;
        if (!from && entry.type === 0) from = entry.name;
      }
    }
    if (!text) text = quote ? quote.replace(/\s+/g, ' ').slice(0, 150) : '';
    if (!text) {
      await dm('❌ Thiếu nội dung. Ví dụ: <code>/todo gửi báo giá ống PPR @thứ 6</code>');
      return;
    }
    const it = todo.add({ title: text, due, from, conv, quote: quote?.slice(0, 500), source: 'tay' });
    await dm(`✍️ Đã thêm <b>#${it.id}</b> ${escapeHtml(it.title)}` +
      (it.due ? ` — hạn <b>${escapeHtml(shortLabel(it.due))}</b>` : ' — chưa có hạn') +
      (conv ? `\n↳ ${escapeHtml(conv)}` : ''));
  }));

  tgBot.command('xong', safe('/xong', async (ctx) => {
    if (!todo || !isOwner(ctx)) return;
    await deleteIfGroup(ctx);
    const ids = idsFrom(commandArgs(ctx));
    if (!ids.length) { await dm('Dùng: <code>/xong 12</code> hoặc <code>/xong 12 13</code>'); return; }
    const ok: number[] = []; const miss: number[] = [];
    for (const id of ids) (todo.setStatus(id, 'done', 'lenh') ? ok : miss).push(id);
    await dm((ok.length ? `✅ Xong: ${ok.map((i) => `#${i}`).join(', ')}` : '') +
      (miss.length ? `\n❓ Không thấy: ${miss.map((i) => `#${i}`).join(', ')}` : ''));
  }));

  tgBot.command('hoan', safe('/hoan', async (ctx) => {
    if (!todo || !isOwner(ctx)) return;
    await deleteIfGroup(ctx);
    const args = commandArgs(ctx);
    const m = /^#?(\d+)\s*(.*)$/.exec(args);
    if (!m) { await dm('Dùng: <code>/hoan 12</code> (sang mai) hoặc <code>/hoan 12 thứ 6</code> (dời hạn)'); return; }
    const id = Number(m[1]);
    const it: TodoItem | undefined = todo.find(id);
    if (!it || it.status !== 'open') { await dm(`❓ Không có việc đang mở #${id}`); return; }
    if (m[2]) {
      const due = parseDue(m[2], vnDate());
      if (!due) { await dm(`❌ Không hiểu hạn "<b>${escapeHtml(m[2])}</b>".`); return; }
      todo.setDue(id, due);
      await dm(`📅 #${id} dời hạn sang <b>${escapeHtml(shortLabel(due))}</b>`);
    } else {
      const t = addDays(vnDate(), 1);
      todo.snooze(id, t);
      await dm(`😴 #${id} hoãn tới ${escapeHtml(shortLabel(t))}`);
    }
  }));

  // Trợ lý tra cứu tin Zalo (/hoi) — phải đứng TRƯỚC handler nhắn thẳng = thêm việc (reply hỏi tiếp)
  registerHoi(tgBot, isOwner, () => todo?.get().lastScanTs ?? null);

  // Điều khiển từ xa trong chat riêng: /tinhtrang, /khoidonglai (todo/dieu-khien.ts)
  registerDieuKhien(tgBot, isOwner, () => todo?.get().lastScanTs);

  // Nhắn thẳng cho bot trong chat riêng = thêm việc. Đăng ký SAU các lệnh nên lệnh luôn được xử lý trước.
  // Tin không phải của chủ / không phải chat riêng / bắt đầu bằng "/" thì cho đi tiếp (next).
  tgBot.on(['text', 'photo', 'voice', 'audio'], async (ctx, next) => {
    let mine = false;
    try {
      mine = nhanTinThang && !!todo && ctx.chat?.type === 'private' && isOwner(ctx);
      if (mine) {
        const msg = ctx.message;
        const t = ('text' in msg && msg.text) || ('caption' in msg && msg.caption) || '';
        if (t.trim().startsWith('/')) mine = false;
      }
      if (mine) { await addFromOwnerMessage(ctx); return; }
    } catch (err) {
      console.error('[Todo] Lỗi thêm việc từ tin nhắn:', err);
      if (mine) return;   // đã là tin của chủ: đừng đẩy sang handler khác
    }
    await next();
  });

  tgBot.action(/^td:([xsdu]):(\d+)$/, async (ctx) => {
    try {
      await onButton(ctx, ctx.match[1], Number(ctx.match[2]));
    } catch (err) {
      console.error('[Todo] Lỗi nút bấm:', err);
      await ctx.answerCbQuery('❌ Lỗi, thử lại').catch(() => undefined);
    }
  });
}

// ── Vòng đời ──────────────────────────────────────────────────────────────────

/** Gọi TRƯỚC setupTelegramHandler() — xem ghi chú đầu file. */
export function setupTodo(): void {
  try {
    todo = new TodoStore(TODO_FILE);
  } catch (err) {
    console.error('[Todo] ❌ TẮT module nhắc việc vì không đọc được todos.json:', err);
    return;
  }
  const pruned = todo.prune();
  if (pruned) { todo.save(); console.log(`[Todo] Dọn ${pruned} việc đã đóng quá 60 ngày.`); }
  trimOutgoing();
  todo.onSave = scheduleSheetPush;
  loadVip();
  register();
  const f = todo.get();
  const open = f.items.filter((it) => it.status === 'open').length;
  console.log(`[Todo] Sẵn sàng: ${open} việc đang mở · ` +
    (f.ownerChatId ? 'đã có người nhận bảng nhắc' : 'CHƯA đăng ký — gõ /nhacviec trong chat riêng với bot') +
    (sheetEnabled() ? ' · đồng bộ Google Sheet: BẬT' : ''));
}

/** Gọi SAU khi bot Telegram đã kết nối. */
export function startTodoTimers(): void {
  if (!todo) return;
  timers.push(setInterval(() => { void processInbox(); }, 30_000));
  timers.push(setInterval(() => { void fallbackCheck(); }, 60_000));
  timers.push(setInterval(dumpNames, 10 * 60_000));
  timers.push(setInterval(loadVip, 60_000));
  // Dọn ảnh/ghi âm cũ (giữ 7 ngày; file chủ tự gửi giữ 60 ngày)
  timers.push(setInterval(() => { cleanupMedia(); }, 6 * 60 * 60_000));
  cleanupMedia();
  // Tải bù ảnh/ghi âm 48 giờ gần nhất chưa có file — chờ 90 giây cho bridge ổn định rồi mới chạy
  setTimeout(() => { void catchUpMedia(48); }, 90_000).unref?.();
  console.log(`[Todo] Chép chữ ghi âm (Whisper): ${whisperReady() ? 'SẴN SÀNG' : 'CHƯA cài'}`);
  // Chạy ngay 1 lần: kết quả có thể đã nằm sẵn trong hộp thư từ lúc bot còn tắt.
  // Sổ tên thì chờ 2 phút cho Zalo kịp đăng nhập + nạp tên.
  void processInbox();
  startSheetSync(todo);
  setTimeout(dumpNames, 2 * 60_000).unref?.();
}

export function stopTodoTimers(): void {
  for (const t of timers.splice(0)) clearInterval(t);
  stopSheetSync();
  dumpNames();
}
