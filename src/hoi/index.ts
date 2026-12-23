/**
 * LỆNH /hoi — hỏi đáp trên Telegram, trợ lý AI đọc toàn bộ kho tin Zalo rồi trả lời.
 *   - Có ANTHROPIC_API_KEY: trả lời ngay qua API (tốn tiền).
 *   - Không có: xếp hàng, lượt quét mỗi giờ bằng Claude Code (scripts/quet-viec-vps.sh) trả lời (miễn phí, chờ tới ~1 giờ).
 *
 *   /hoi đã từng mua co giảm ren 25/20 từ Vật Tư ABC chưa?
 *   Reply vào câu trả lời của bot (gõ thẳng, không cần /hoi) = hỏi tiếp cùng mạch.
 *
 * Chỉ chủ bot (người đã /nhacviec) dùng được, chỉ trong CHAT RIÊNG với bot (trong nhóm có thể có người khác).
 * Chạy NỀN: không chặn bot chuyển tin Zalo↔Telegram trong lúc Claude đang tra (có thể mất 1–3 phút).
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'fs';
import path from 'path';
import type { Context, Telegraf } from 'telegraf';
import { tg } from '../telegram/bot.js';
import { config } from '../config.js';
import { ask, costUsd, MODEL, type Turn } from './agent.js';
import { ensureReqDir, serveHistoryRequests } from './corpus.js';
import { nextRunLabel } from './lich.js';
import { downloadToTemp } from '../utils/media.js';

const LOG = path.resolve(config.dataDir, 'hoi-log.jsonl');
const MAX_PER_DAY = Number(process.env.HOI_MAX_PER_DAY ?? 60) || 60;
const SESSION_TTL_MS = 3 * 3600_000;

/*
 * CHẾ ĐỘ HÀNG CHỜ (miễn phí, khi KHÔNG có ANTHROPIC_API_KEY):
 *   /hoi → ghi câu hỏi vào data/hoi-hang-doi/<id>.json → lượt quét việc mỗi giờ (Claude Code, xx:50) đọc,
 *   tra bằng scripts/hoi.mjs, ghi câu trả lời bằng scripts/hoi-tra-loi.py → data/hoi-tra-loi/<id>.json
 *   → bot (kiểm tra mỗi 10 giây) gửi câu trả lời lên Telegram, reply đúng tin hỏi.
 * Reply vào câu trả lời = hỏi tiếp (kèm lịch sử, lưu ở data/hoi-phien.json để bot khởi động lại vẫn nhớ).
 */
const QUEUE_DIR = path.resolve(config.dataDir, 'hoi-hang-doi');
const ANSWER_DIR = path.resolve(config.dataDir, 'hoi-tra-loi');
const PHIEN_FILE = path.resolve(config.dataDir, 'hoi-phien.json');
const PHIEN_MAX = 60;

function loadPhien(): Record<string, Turn[]> {
  try { return JSON.parse(readFileSync(PHIEN_FILE, 'utf8')); } catch { return {}; }
}
function savePhien(msgIds: number[], turns: Turn[]): void {
  const p = loadPhien();
  for (const id of msgIds) p[String(id)] = turns;
  const keys = Object.keys(p);
  for (const k of keys.slice(0, Math.max(0, keys.length - PHIEN_MAX))) delete p[k];
  try { writeFileSync(PHIEN_FILE, JSON.stringify(p), 'utf8'); } catch (err) { console.warn('[Hoi] Ghi hoi-phien.json lỗi:', err); }
}
function historyFor(replyTo: number | undefined): Turn[] {
  if (!replyTo) return [];
  return sessions.get(replyTo)?.turns ?? loadPhien()[String(replyTo)] ?? [];
}
const isAnswerMsg = (id: number | undefined) => !!id && (sessions.has(id) || String(id) in loadPhien());

/*
 * FILE ĐÍNH KÈM: bot.command của Telegraf 4.16 chỉ bắt tin CHỮ, không bắt chú thích "/hoi …" của file/ảnh, nên phải
 * bắt riêng. Tải file về data/hoi-file/, ghi vào câu hỏi (files[]), lượt quét đọc file bằng Read (PDF/ảnh)
 * hoặc bản chữ do hoi-tra-loi.py trích (xlsx/docx). Bot API chỉ tải được file ≤ 20 MB.
 */
const FILE_DIR = path.resolve(config.dataDir, 'hoi-file');
const FILE_MAX = 20 * 1024 * 1024;
const FILE_KEEP_MS = 30 * 24 * 3600_000;
export type HoiFile = { name: string; file?: string; size?: number; mime?: string; error?: string };

const vnStamp = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 19).replace(/[-:T]/g, '');
const fmtMb = (n?: number) => (n ? `${(n / 1024 / 1024).toFixed(1)} MB` : '');

/** Tin có file/ảnh → { fileId, tên, cỡ }. Không có → null. */
function attachmentOf(msg: any): { fileId: string; name: string; size?: number; mime?: string } | null {
  if (msg?.document) return { fileId: msg.document.file_id, name: msg.document.file_name || `file-${msg.message_id}`, size: msg.document.file_size, mime: msg.document.mime_type };
  if (Array.isArray(msg?.photo) && msg.photo.length) {
    const ph = msg.photo[msg.photo.length - 1];
    return { fileId: ph.file_id, name: `anh-${msg.message_id}.jpg`, size: ph.file_size, mime: 'image/jpeg' };
  }
  return null;
}

/** Tải file Telegram về data/hoi-file/. Lỗi thì trả { error } (vẫn xếp hàng câu hỏi, Claude sẽ nói rõ không đọc được file). */
async function saveAttachment(msg: any): Promise<HoiFile | null> {
  const a = attachmentOf(msg);
  if (!a) return null;
  const base: HoiFile = { name: a.name, ...(a.size ? { size: a.size } : {}), ...(a.mime ? { mime: a.mime } : {}) };
  if (a.size && a.size > FILE_MAX) return { ...base, error: `file ${fmtMb(a.size)} > 20 MB, bot Telegram không tải được` };
  try {
    mkdirSync(FILE_DIR, { recursive: true });
    const link = await tg.getFileLink(a.fileId);
    const tmp = await downloadToTemp(link.href, a.name);
    const safe = [...a.name.normalize('NFC')].filter((c) => c.charCodeAt(0) >= 32).join('').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(-120) || 'file';
    const dest = path.join(FILE_DIR, `${vnStamp()}-${msg.message_id}-${safe}`);
    copyFileSync(tmp, dest);
    try { unlinkSync(tmp); } catch { /* bỏ */ }
    return { ...base, file: path.basename(dest), size: statSync(dest).size };
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    console.warn(`[Hoi] Tải file đính kèm "${a.name}" lỗi:`, m);
    return { ...base, error: `tải về lỗi: ${m.slice(0, 200)}` };
  }
}

function cleanupFiles(): void {
  try {
    for (const f of readdirSync(FILE_DIR)) {
      const p = path.join(FILE_DIR, f);
      if (Date.now() - statSync(p).mtimeMs > FILE_KEEP_MS) rmSync(p, { force: true });
    }
  } catch { /* bỏ */ }
}

/** album (nhiều file gửi một lần, chỉ file đầu có chú thích) → id câu hỏi đã xếp hàng */
const albumToQ = new Map<string, { id: string; at: number }>();

function appendFileToQueue(id: string, f: HoiFile): boolean {
  const p = path.join(QUEUE_DIR, `${id}.json`);
  try {
    const it = JSON.parse(readFileSync(p, 'utf8'));
    it.files = [...(Array.isArray(it.files) ? it.files : []), f];
    writeFileSync(`${p}.tmp`, JSON.stringify(it, null, 1), 'utf8');
    renameSync(`${p}.tmp`, p);
    return true;
  } catch { return false; }
}

/** Mốc lượt quét gần nhất của Claude Code, null = chưa quét bao giờ. registerHoi gán lại. */
let lanQuetCuoi: () => number | null = () => null;
/** Quá ngần này mà không có lượt quét nào thì coi như lịch quét hỏng (đủ rộng cho một đêm không quét). */
const LAU_KHONG_QUET_MS = 26 * 3600_000;

/** Khi nào có câu trả lời. Chưa bật quét mà báo "lượt kế tiếp" thì người hỏi chờ mãi, nên nói thẳng. */
function henTraLoi(): string {
  const last = lanQuetCuoi();
  if (last === null) {
    return '⚠️ Chưa có lượt quét nào chạy nên chưa có ai trả lời. Bật quét mỗi giờ hoặc điền ANTHROPIC_API_KEY, cách làm ở mục "Lọc việc và trả lời /hoi" trong README.';
  }
  const hen = `Claude sẽ tra và trả lời ở lượt quét kế tiếp ~${nextRunLabel(Date.now())}${process.platform === 'win32' ? ' (máy phải đang mở)' : ''}.`;
  return Date.now() - last > LAU_KHONG_QUET_MS ? `${hen}\n⚠️ Hơn một ngày rồi không có lượt quét nào, xem nhật ký ở logs/quet.` : hen;
}

async function enqueue(chatId: number, msgId: number, q: string, history: Turn[], files: HoiFile[] = []): Promise<string> {
  mkdirSync(QUEUE_DIR, { recursive: true });
  const id = `${vnStamp()}-${msgId}`;
  const item = { id, ts: Date.now(), chatId, msgId, q, history, ...(files.length ? { files } : {}) };
  writeFileSync(path.join(QUEUE_DIR, `${id}.json.tmp`), JSON.stringify(item, null, 1), 'utf8');
  renameSync(path.join(QUEUE_DIR, `${id}.json.tmp`), path.join(QUEUE_DIR, `${id}.json`));
  const waiting = readdirSync(QUEUE_DIR).filter((f) => f.endsWith('.json')).length;
  console.log(`[Hoi] Xếp hàng câu hỏi ${id}${files.length ? ` (+${files.length} file)` : ''}: ${q.slice(0, 80)}`);
  const fileLine = files.map((f) => `\n📎 ${f.name}${f.size ? ` (${fmtMb(f.size)})` : ''}${f.error ? ` — ⚠️ ${f.error}` : ' — đã lưu, Claude sẽ đọc'}`).join('');
  await tg.sendMessage(chatId,
    `📝 Đã ghi câu hỏi${history.length ? ' (hỏi tiếp)' : ''}.${fileLine}\n${henTraLoi()}${waiting > 1 ? `\nĐang chờ: ${waiting} câu.` : ''}`,
    { reply_parameters: { message_id: msgId, allow_sending_without_reply: true } }).catch(() => undefined);
  return id;
}

let delivering = false;
async function deliverAnswers(): Promise<void> {
  if (delivering || !existsSync(ANSWER_DIR)) return;
  delivering = true;
  try {
    for (const f of readdirSync(ANSWER_DIR).filter((x) => x.endsWith('.json')).sort()) {
      const p = path.join(ANSWER_DIR, f);
      let a: any;
      try { a = JSON.parse(readFileSync(p, 'utf8')); } catch { continue; }
      const parts = chunks(`${String(a.answer ?? '').trim()}\n\n— Claude trả lời lúc ${new Date(Date.now() + 7 * 3600_000).toISOString().slice(11, 16)}\n↩ Reply tin này để hỏi tiếp.`);
      const ids: number[] = [];
      try {
        for (const [i, part] of parts.entries()) {
          const m = await tg.sendMessage(Number(a.chatId), part, {
            link_preview_options: { is_disabled: true },
            ...(i === 0 && a.msgId ? { reply_parameters: { message_id: Number(a.msgId), allow_sending_without_reply: true } } : {}),
          });
          ids.push(m.message_id);
        }
      } catch (err) {
        console.warn(`[Hoi] Gửi câu trả lời ${f} lỗi (thử lại sau):`, err);
        continue;
      }
      const turns: Turn[] = [...(Array.isArray(a.history) ? a.history : []), { role: 'user', content: String(a.q ?? '') }, { role: 'assistant', content: String(a.answer ?? '') }];
      for (const id of ids) sessions.set(id, { at: Date.now(), turns });
      savePhien(ids, turns);
      mkdirSync(path.join(ANSWER_DIR, 'da-gui'), { recursive: true });
      try { renameSync(p, path.join(ANSWER_DIR, 'da-gui', f)); } catch { /* bỏ */ }
      try { appendFileSync(LOG, `${JSON.stringify({ ts: Date.now(), q: a.q, follow: turns.length > 2, model: 'app-claude', answer: a.answer, msg: ids[ids.length - 1] })}\n`, 'utf8'); } catch { /* bỏ */ }
      console.log(`[Hoi] Đã gửi câu trả lời ${f}`);
    }
  } finally {
    delivering = false;
  }
}

/** message_id câu trả lời của bot → lịch sử hỏi đáp (để reply hỏi tiếp) */
const sessions = new Map<number, { at: number; turns: Turn[] }>();
let running = 0;
let dayKey = '';
let dayCount = 0;

const vnDay = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);

function chunks(s: string, n = 3900): string[] {
  const out: string[] = [];
  let rest = s;
  while (rest.length > n) {
    let cut = rest.lastIndexOf('\n', n);
    if (cut < n / 2) cut = n;
    out.push(rest.slice(0, cut)); rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest) out.push(rest);
  return out;
}

async function answer(chatId: number, replyTo: number, question: string, history: Turn[]): Promise<void> {
  if (vnDay() !== dayKey) { dayKey = vnDay(); dayCount = 0; }
  if (dayCount >= MAX_PER_DAY) {
    await tg.sendMessage(chatId, `⛔ Hôm nay đã hỏi ${dayCount} câu (giới hạn HOI_MAX_PER_DAY=${MAX_PER_DAY} để tránh tốn tiền API). Sửa trong .env nếu cần.`);
    return;
  }
  if (running >= 2) { await tg.sendMessage(chatId, '⏳ Đang tra 2 câu khác, đợi xong rồi hỏi lại nhé.'); return; }
  dayCount++; running++;
  const t0 = Date.now();
  const wait = await tg.sendMessage(chatId, '🔎 Đang đọc kho tin Zalo…', { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }).catch(() => undefined);
  const typing = setInterval(() => { void tg.sendChatAction(chatId, 'typing').catch(() => undefined); }, 5000);
  let nTools = 0;
  try {
    const r = await ask(question, history, () => {
      nTools++;
      if (wait && nTools % 4 === 0) void tg.editMessageText(chatId, wait.message_id, undefined, `🔎 Đang đọc kho tin Zalo… (${nTools} lượt tra)`).catch(() => undefined);
    });
    const cost = costUsd(r.usage);
    const foot = `\n\n— ${r.tools.length} lượt tra · ${Math.round((Date.now() - t0) / 1000)}s · ` +
      `${cost === null ? '' : `~$${cost.toFixed(3)} · `}${MODEL}\n↩ Reply tin này để hỏi tiếp.`;
    const parts = chunks(r.answer + foot);
    let lastId = 0;
    for (const [i, p] of parts.entries()) {
      const m = await tg.sendMessage(chatId, p, {
        link_preview_options: { is_disabled: true },
        ...(i === 0 ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      });
      lastId = m.message_id;
      sessions.set(m.message_id, { at: Date.now(), turns: [...history, { role: 'user', content: question }, { role: 'assistant', content: r.answer }] });
    }
    for (const [k, v] of sessions) if (Date.now() - v.at > SESSION_TTL_MS) sessions.delete(k);
    appendFileSync(LOG, `${JSON.stringify({ ts: Date.now(), q: question, follow: history.length > 0, model: MODEL, steps: r.steps, tools: r.tools, usage: r.usage, usd: cost, ms: Date.now() - t0, answer: r.answer, msg: lastId })}\n`, 'utf8');
    console.log(`[Hoi] Trả lời "${question.slice(0, 60)}" — ${r.tools.length} lượt tra, ${r.usage.input + r.usage.cacheRead + r.usage.cacheWrite} token vào, ${r.usage.output} ra, ~$${cost?.toFixed(3) ?? '?'}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[Hoi] Lỗi:', err);
    await tg.sendMessage(chatId, `❌ Không tra được: ${msg}`).catch(() => undefined);
    try { appendFileSync(LOG, `${JSON.stringify({ ts: Date.now(), q: question, error: msg })}\n`, 'utf8'); } catch { /* bỏ */ }
  } finally {
    clearInterval(typing); running--;
    if (wait) void tg.deleteMessage(chatId, wait.message_id).catch(() => undefined);
  }
}


/**
 * Đăng ký lệnh. Gọi TRONG register() của module nhắc việc, TRƯỚC handler "nhắn thẳng = thêm việc",
 * để tin reply vào câu trả lời /hoi không bị biến thành việc.
 */
export function registerHoi(bot: Telegraf, isOwner: (ctx: Context) => boolean, lastScanTs: () => number | null): void {
  lanQuetCuoi = lastScanTs;
  // Phục vụ script tra cứu chạy ngoài bot (Claude Code): lấy lịch sử nhóm từ Zalo theo yêu cầu
  ensureReqDir();
  mkdirSync(QUEUE_DIR, { recursive: true }); mkdirSync(ANSWER_DIR, { recursive: true });
  setInterval(() => { void deliverAnswers().catch((err: unknown) => console.warn('[Hoi] Gửi câu trả lời lỗi:', err)); }, 10_000).unref?.();
  setInterval(() => { void serveHistoryRequests().catch((err: unknown) => console.warn('[Hoi] Phục vụ yêu cầu lỗi:', err)); }, 5000).unref?.();
  mkdirSync(FILE_DIR, { recursive: true });
  cleanupFiles();
  setInterval(cleanupFiles, 6 * 3600_000).unref?.();

  bot.command(['hoi', 'tim'], async (ctx) => {
    try {
      if (ctx.chat.type !== 'private') {
        await ctx.reply('🔒 /hoi chỉ dùng trong CHAT RIÊNG với bot.').catch(() => undefined);
        return;
      }
      if (!isOwner(ctx)) return;
      const q = ctx.message.text.replace(/^\/\S+\s*/, '').trim();
      if (!q) { await ctx.reply('Gõ: /hoi câu hỏi\nVD: /hoi đã từng mua co giảm ren 25/20 từ Vật Tư ABC chưa?'); return; }
      const hist = historyFor(ctx.message.reply_to_message?.message_id);
      if (!process.env.ANTHROPIC_API_KEY?.trim()) { await enqueue(ctx.chat.id, ctx.message.message_id, q, hist); return; }
      void answer(ctx.chat.id, ctx.message.message_id, q, hist);   // chạy nền
    } catch (err) {
      console.error('[Hoi] /hoi lỗi:', err);
    }
  });

  // File/ảnh có chú thích "/hoi …" (hoặc reply vào câu trả lời /hoi kèm file) = câu hỏi kèm file.
  // Phải đứng TRƯỚC handler "nhắn thẳng = thêm việc" (ảnh) — registerHoi được gọi trước nó.
  bot.on(['document', 'photo'], async (ctx, next) => {
    const msg: any = ctx.message;
    const cap = String(msg?.caption ?? '').trim();
    const cmd = /^\/(hoi|tim)(@\w+)?(\s|$)/i.test(cap);
    const rt = msg?.reply_to_message?.message_id;
    const group = msg?.media_group_id ? String(msg.media_group_id) : '';
    for (const [k, v] of albumToQ) if (Date.now() - v.at > 120_000) albumToQ.delete(k);
    const inAlbum = group ? albumToQ.get(group) : undefined;
    if (ctx.chat?.type !== 'private' || !isOwner(ctx) || (!cmd && !inAlbum && !isAnswerMsg(rt))) {
      if (cmd && ctx.chat?.type !== 'private') await ctx.reply('🔒 /hoi chỉ dùng trong CHAT RIÊNG với bot.').catch(() => undefined);
      await next();
      return;
    }
    try {
      if (inAlbum && !cmd) {
        // file thứ 2, 3… của cùng một album: gắn vào câu hỏi đã xếp hàng
        const f = await saveAttachment(msg);
        if (f && appendFileToQueue(inAlbum.id, f)) {
          console.log(`[Hoi] Thêm file ${f.name} vào câu hỏi ${inAlbum.id}`);
          await tg.sendMessage(ctx.chat.id, `📎 Thêm file vào câu hỏi: ${f.name}${f.error ? ` — ⚠️ ${f.error}` : ''}`,
            { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } }).catch(() => undefined);
        }
        return;
      }
      const q = (cmd ? cap.replace(/^\/\S+\s*/, '') : cap).trim() || '(không ghi câu hỏi) đọc file đính kèm, tóm tắt nội dung chính và nói tôi cần làm gì';
      const f = await saveAttachment(msg);
      const id = await enqueue(ctx.chat.id, msg.message_id, q, historyFor(rt), f ? [f] : []);
      if (group) albumToQ.set(group, { id, at: Date.now() });
    } catch (err) {
      console.error('[Hoi] /hoi kèm file lỗi:', err);
      await ctx.reply('❌ Bot lỗi khi ghi câu hỏi kèm file — gửi lại giúp.').catch(() => undefined);
    }
  });

  // Reply vào câu trả lời của /hoi (không cần gõ /hoi) = hỏi tiếp
  bot.on('text', async (ctx, next) => {
    try {
      const rt = ctx.message.reply_to_message?.message_id;
      if (isAnswerMsg(rt) && ctx.chat.type === 'private' && isOwner(ctx) && !ctx.message.text.startsWith('/')) {
        const hist = historyFor(rt);
        if (process.env.ANTHROPIC_API_KEY?.trim()) void answer(ctx.chat.id, ctx.message.message_id, ctx.message.text.trim(), hist);
        else await enqueue(ctx.chat.id, ctx.message.message_id, ctx.message.text.trim(), hist);
        return;
      }
    } catch (err) {
      console.error('[Hoi] Lỗi hỏi tiếp:', err);
    }
    await next();
  });
}
