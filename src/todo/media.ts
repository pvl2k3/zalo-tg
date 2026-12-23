/**
 * LƯU ẢNH + GHI ÂM ZALO CHO NHẮC VIỆC
 *
 * VẤN ĐỀ: messages.db chỉ lưu LINK ảnh/ghi âm trên CDN của Zalo. Claude không
 * mở được link đó (máy Claude đọc tin chạy trong môi trường bị chặn mạng, và
 * không rõ link Zalo có hết hạn không), nên trước đây chỉ thấy chữ "[ảnh]",
 * "[tin nhắn thoại]" mà không biết bên trong nói gì.
 *
 * CÁCH LÀM: ngay lúc nhận tin (bot có mạng đầy đủ), tải bản gốc về
 * data/todo-media/<msgId>.<đuôi>. Với ghi âm: chép chữ bằng Whisper chạy trên máy
 * này → data/todo-media/<msgId>.txt. scripts/todo-export.py đọc thư mục này.
 *
 * NGUYÊN TẮC AN TOÀN: mọi hàm ở đây chạy NỀN và KHÔNG BAO GIỜ ném lỗi ra ngoài.
 * Tải hỏng / Whisper chưa cài / hết đĩa → chỉ ghi log, bridge Zalo↔Telegram
 * vẫn chạy y như cũ. Không đăng gì lên Telegram hay Zalo.
 */
import axios from 'axios';
import { execFile } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { availableParallelism } from 'os';
import path from 'path';
import { config } from '../config.js';

export const MEDIA_DIR = path.resolve(config.dataDir, 'todo-media');
// run-bot.bat luôn cd vào thư mục dự án nên cwd = gốc dự án
const WHISPER_DIR = path.resolve(process.cwd(), 'tools', 'whisper');
const WHISPER_MODEL = path.join(WHISPER_DIR, 'ggml-large-v3-turbo-q5_0.bin');
/** Mô hình phát hiện giọng nói (Silero VAD, ~1 MB): cắt đoạn không có tiếng người trước khi chép chữ */
const WHISPER_VAD = path.join(WHISPER_DIR, 'ggml-silero-v5.1.2.bin');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

/** Ảnh/ghi âm Zalo giữ bao nhiêu ngày */
const KEEP_DAYS = 7;
/** File do chủ tự gửi cho bot (/them) giữ lâu hơn vì là việc của chính chủ */
const KEEP_DAYS_MANUAL = 60;
const MAX_BYTES = 30 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const CONCURRENCY = 3;
const WHISPER_TIMEOUT_MS = 15 * 60_000;   // máy 2 nhân chép chậm (~5× thời lượng ghi âm) — 5 phút không đủ cho tin thoại dài
/** So luong luong cho Whisper: toi da 6, nhung khong vuot so nhan cua may. */
const WHISPER_THREADS = Math.max(1, Math.min(6, availableParallelism()));

export const MANUAL_PREFIX = 'tay-';

export interface MediaInfo {
  msgId: string;
  msgType: string;
  content: unknown;
}

// ── Hàm thuần (có test) ───────────────────────────────────────────────────────

/** Tên file an toàn trên Windows từ msgId. */
export const fileBase = (msgId: string): string => String(msgId).replace(/[^\w-]+/g, '_').slice(0, 80);

/** Lấy link ảnh/ghi âm từ nội dung tin Zalo (chuỗi JSON hoặc object). undefined = không có. */
export function extractUrl(msgType: string, content: unknown): string | undefined {
  if (msgType !== 'chat.photo' && msgType !== 'chat.voice') return undefined;
  let c: unknown = content;
  if (typeof c === 'string') {
    const s = c.trim();
    if (!s.startsWith('{')) return undefined;
    try { c = JSON.parse(s); } catch { return undefined; }
  }
  if (!c || typeof c !== 'object') return undefined;
  const o = c as Record<string, unknown>;
  const pick = (v: unknown): string | undefined => (typeof v === 'string' && /^https?:\/\//i.test(v) ? v : undefined);
  // Dùng href (≈1280px, đủ đọc chữ) chứ không dùng bản "hd" — hd nặng gấp nhiều lần mà không đọc rõ hơn
  return pick(o.href) ?? (msgType === 'chat.photo' ? pick(o.thumb) : undefined);
}

function extFor(msgType: string, url: string, contentType?: string): string {
  const fromUrl = path.extname(url.split('?')[0] ?? '').toLowerCase();
  if (/^\.(jpe?g|png|webp|gif|m4a|aac|mp3|ogg|opus|wav|amr)$/.test(fromUrl)) return fromUrl === '.jpeg' ? '.jpg' : fromUrl;
  const ct = (contentType ?? '').toLowerCase();
  if (ct.includes('png')) return '.png';
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg';
  if (ct.includes('aac')) return '.aac';
  if (ct.includes('mp4') || ct.includes('m4a')) return '.m4a';
  return msgType === 'chat.voice' ? '.m4a' : '.jpg';
}

// ── Tải ───────────────────────────────────────────────────────────────────────

let active = 0;
const waiting: Array<() => void> = [];
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= CONCURRENCY) await new Promise<void>((r) => waiting.push(r));
  active++;
  try { return await fn(); } finally { active--; waiting.shift()?.(); }
}

/** Đã có file cho msgId này chưa (bất kể đuôi gì, trừ .txt/.part). */
export function findMediaFile(base: string): string | undefined {
  try {
    return readdirSync(MEDIA_DIR).find((f) => f.startsWith(`${base}.`) && !f.endsWith('.txt') && !f.endsWith('.part') && !f.endsWith('.wav'));
  } catch { return undefined; }
}

/** Các mốc nghỉ khi máy chủ báo ảnh chưa sẵn sàng (409) */
const CHUA_XONG_MS = [3000, 10_000, 30_000];

async function downloadTo(url: string, base: string, msgType: string): Promise<string | null> {
  mkdirSync(MEDIA_DIR, { recursive: true });
  const lay = () => axios.get<ArrayBuffer>(url, {
    responseType: 'arraybuffer', timeout: DOWNLOAD_TIMEOUT_MS,
    maxContentLength: MAX_BYTES, maxBodyLength: MAX_BYTES,
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  // 409 = ảnh gốc vừa gửi, máy chủ Zalo chưa cho xem ngay: đợi rồi lấy lại
  let res: Awaited<ReturnType<typeof lay>>;
  for (let lan = 0; ; lan++) {
    try { res = await lay(); break; } catch (err) {
      if (lan >= CHUA_XONG_MS.length || (err as { response?: { status?: number } })?.response?.status !== 409) throw err;
      await new Promise((r) => setTimeout(r, CHUA_XONG_MS[lan]));
    }
  }
  const buf = Buffer.from(res.data);
  if (buf.length < 100) return null;   // rỗng / trang lỗi
  const ext = extFor(msgType, url, String(res.headers['content-type'] ?? ''));
  const final = path.join(MEDIA_DIR, `${base}${ext}`);
  const tmp = `${final}.part`;
  writeFileSync(tmp, buf);
  renameSync(tmp, final);
  return final;
}

/**
 * Gọi cho MỌI tin Zalo vừa nhận (hoặc vừa lấy bù). Chỉ ảnh + ghi âm được xử lý, còn lại thoát ngay.
 * Trả về ngay, việc tải chạy nền.
 */
export function captureMedia(m: MediaInfo): void {
  try {
    const url = extractUrl(m.msgType, m.content);
    if (!url || !m.msgId || m.msgId === '0') return;
    const base = fileBase(m.msgId);
    if (findMediaFile(base)) return;
    void limited(async () => {
      try {
        const file = await downloadTo(url, base, m.msgType);
        if (file && m.msgType === 'chat.voice') await transcribe(file);
      } catch (err) {
        // Link hết hạn / mất mạng / quá lớn: bỏ qua, export sẽ ghi "không có file"
        console.warn(`[Media] Không tải được ${m.msgType} ${base}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  } catch (err) {
    console.warn('[Media] captureMedia lỗi:', err);
  }
}

// ── Chép chữ ghi âm bằng Whisper (whisper.cpp, chạy ngay trên máy này) ────────

/**
 * Whisper hay "bịa" câu quen thuộc khi đoạn âm thanh không có lời nói rõ (tiếng ồn, nhạc, tiếng thở):
 * tiếng Việt thường ra "Hãy subscribe cho kênh Ghiền Mì Gõ…".
 * Câu ngắn khớp mẫu dưới đây coi như KHÔNG chép được, không đưa cho Claude.
 */
const HALLUCINATION_PATTERNS: RegExp[] = [
  /subscribe/i, /ghi[eề]n\s*m[iì]\s*g[oõ]/i, /đăng\s*ký\s*kênh/i, /bỏ\s*lỡ\s*những\s*video/i,
  /cảm\s*ơn\s*(các\s*bạn\s*)?đã\s*(xem|theo\s*dõi|lắng\s*nghe)/i, /hẹn\s*gặp\s*lại\s*các\s*bạn/i,
  /amara\.org/i, /phụ\s*đề\s*(bởi|được)/i,
];
export function looksLikeHallucination(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t.length < 200 && HALLUCINATION_PATTERNS.some((re) => re.test(t));
}

function findWhisperExe(): string | undefined {
  const bin = path.join(WHISPER_DIR, 'bin');
  const walk = (dir: string, depth: number): string | undefined => {
    if (depth > 3 || !existsSync(dir)) return undefined;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isFile() && /^whisper-cli(\.exe)?$/i.test(e.name)) return p;
      if (e.isDirectory()) { const r = walk(p, depth + 1); if (r) return r; }
    }
    return undefined;
  };
  try { return walk(bin, 0); } catch { return undefined; }
}

let whisperWarned = false;
export function whisperReady(): { exe: string; model: string } | null {
  const exe = findWhisperExe();
  if (exe && existsSync(WHISPER_MODEL)) return { exe, model: WHISPER_MODEL };
  if (!whisperWarned) {
    whisperWarned = true;
    console.warn('[Media] Whisper CHƯA cài (tools/whisper) → ghi âm chỉ lưu file, không chép chữ.');
  }
  return null;
}

const run = (file: string, args: string[], timeout: number): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, _out, stderr) => {
      if (err) reject(new Error(`${path.basename(file)}: ${err.message}${stderr ? ` | ${String(stderr).slice(-300)}` : ''}`));
      else resolve();
    });
  });

/** Whisper nặng CPU → chạy lần lượt từng file. */
let txChain: Promise<unknown> = Promise.resolve();
export function transcribe(file: string): Promise<string | null> {
  const job = txChain.then(() => transcribeNow(file)).catch((err: unknown) => {
    console.warn(`[Media] Chép chữ lỗi (${path.basename(file)}): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  txChain = job;
  return job;
}

async function transcribeNow(file: string): Promise<string | null> {
  const w = whisperReady();
  if (!w) return null;
  const base = file.replace(/\.[^.\\/]+$/, '');
  const txt = `${base}.txt`;
  if (existsSync(txt)) return readFileSync(txt, 'utf8').trim() || null;
  const wav = `${base}.wav`;
  try {
    await run(FFMPEG, ['-y', '-loglevel', 'error', '-i', file, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav], 120_000);
    const args = ['-m', w.model, '-f', wav, '-l', 'vi', '-nt', '-np', '-otxt', '-of', base, '-t', String(WHISPER_THREADS)];
    if (existsSync(WHISPER_VAD)) args.push('--vad', '-vm', WHISPER_VAD);
    await run(w.exe, args, WHISPER_TIMEOUT_MS);
  } finally {
    try { unlinkSync(wav); } catch { /* không có thì thôi */ }
  }
  if (!existsSync(txt)) return null;
  const text = readFileSync(txt, 'utf8').trim();
  if (looksLikeHallucination(text)) {
    console.warn(`[Media] Bỏ kết quả chép chữ ${path.basename(file)}: giống câu Whisper tự bịa khi không có lời nói ("${text.slice(0, 60)}")`);
    writeFileSync(txt, '', 'utf8');   // để lần sau không chép lại, và export coi như chưa có chữ
    return null;
  }
  console.log(`[Media] Đã chép chữ ghi âm ${path.basename(file)}: ${text.length} ký tự`);
  return text || null;
}

// ── File do chủ gửi cho bot (/them) ───────────────────────────────────────────

/** Tải file từ Telegram (link getFileLink) về thư mục media với tên tay-<id>. */
export async function saveManual(url: string, id: number, kind: 'photo' | 'voice'): Promise<string | null> {
  try {
    const msgType = kind === 'voice' ? 'chat.voice' : 'chat.photo';
    return await limited(() => downloadTo(url, `${MANUAL_PREFIX}${id}`, msgType));
  } catch (err) {
    console.warn(`[Media] Không tải được file chủ gửi (#${id}): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

// ── Tải bù lúc khởi động ──────────────────────────────────────────────────────

/**
 * Lúc bot khởi động: ảnh/ghi âm của các tin ĐÃ vào kho trong `hours` giờ gần đây mà chưa có file
 * (tin tới trước khi bot có tính năng này, hoặc lần tải trước bị lỗi mạng) → tải bù.
 * Link Zalo còn sống ít nhất 14 ngày (đo 01/10/2026: 14 ngày vẫn 200, 33 ngày thì 404) nên 48 giờ là an toàn.
 * Chỉ ĐỌC messages.db (mở chế độ chỉ-đọc), không ghi gì vào đó.
 */
export async function catchUpMedia(hours = 48): Promise<void> {
  try {
    const file = path.resolve(config.dataDir, 'messages.db');
    if (!existsSync(file)) return;
    // Tên module để trong biến — cùng lý do với src/msgdb.ts (@types/node v20 chưa khai báo node:sqlite)
    const moduleName = 'node:sqlite';
    const mod = await import(moduleName) as { DatabaseSync?: new (p: string, o?: Record<string, unknown>) => any };
    if (typeof mod.DatabaseSync !== 'function') return;
    const db = new mod.DatabaseSync(file, { readOnly: true });
    let total = 0;
    try {
      const rows = db.prepare('SELECT data FROM quote WHERE created_at >= ?').all(Date.now() - hours * 3_600_000) as Array<{ data: string }>;
      for (const r of rows) {
        let q: { msgId?: unknown; msgType?: unknown; content?: unknown };
        try { q = JSON.parse(r.data) as typeof q; } catch { continue; }
        if (q.msgType !== 'chat.photo' && q.msgType !== 'chat.voice') continue;
        total++;
        captureMedia({ msgId: String(q.msgId ?? ''), msgType: String(q.msgType), content: q.content });   // đã có file thì tự bỏ qua
      }
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
    console.log(`[Media] Tải bù: ${total} ảnh/ghi âm trong ${hours} giờ gần đây (cái nào đã có file thì bỏ qua).`);
  } catch (err) {
    console.warn('[Media] Tải bù lỗi:', err);
  }
}

// ── Dọn dẹp ───────────────────────────────────────────────────────────────────

export function cleanupMedia(now = Date.now()): number {
  let n = 0;
  try {
    if (!existsSync(MEDIA_DIR)) return 0;
    for (const f of readdirSync(MEDIA_DIR)) {
      const p = path.join(MEDIA_DIR, f);
      try {
        const keep = (f.startsWith(MANUAL_PREFIX) ? KEEP_DAYS_MANUAL : KEEP_DAYS) * 24 * 60 * 60_000;
        if (now - statSync(p).mtimeMs > keep || (f.endsWith('.part') && now - statSync(p).mtimeMs > 3_600_000)) { unlinkSync(p); n++; }
      } catch { /* file đang bị dùng → để lần sau */ }
    }
  } catch (err) {
    console.warn('[Media] Dọn thư mục media lỗi:', err);
  }
  if (n) console.log(`[Media] Dọn ${n} file ảnh/ghi âm cũ.`);
  return n;
}
