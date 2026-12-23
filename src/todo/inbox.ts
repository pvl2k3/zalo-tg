/**
 * Hộp thư nhận kết quả quét tin của Claude: data/todo-inbox/*.json
 *
 * Mỗi sáng tác vụ định kỳ của Claude đọc messages.db, lọc ra việc cần làm rồi
 * thả MỘT file JSON vào đây (qua scripts/todo-submit.py, script đó đã kiểm tra
 * định dạng). Bot kiểm tra LẠI lần nữa — không tin file từ bên ngoài — gộp vào
 * todos.json, chuyển file sang todo-inbox/done/, rồi gửi bảng nhắc.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'fs';
import path from 'path';
import { isIsoDate } from './dates.js';
import type { TodoItem, TodoStore } from './store.js';

export interface InboxAdd {
  title: string;
  due: string | null;
  dueNote?: string;
  from?: string;
  conv?: string;
  quote?: string;
}
export interface InboxUpdate { id: number; due?: string | null; dueNote?: string; title?: string }
export interface InboxClose  { id: number; note?: string }

export interface InboxFile {
  version: 1;
  scannedFrom: number | null;
  scannedUntil: number | null;
  messageCount: number;
  add: InboxAdd[];
  update: InboxUpdate[];
  close: InboxClose[];
  note?: string;
}

export interface ApplyResult {
  added:   TodoItem[];
  updated: TodoItem[];
  closed:  TodoItem[];
  /** Những mục bị bỏ qua và lý do — in ra log + báo trong bảng nhắc */
  skipped: string[];
}

const str = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;

/** Kiểm tra + chuẩn hoá. Sai định dạng tổng thể thì ném lỗi; mục lẻ sai thì bỏ mục đó. */
export function parseInbox(raw: unknown): { inbox: InboxFile; problems: string[] } {
  if (!raw || typeof raw !== 'object') throw new Error('không phải object JSON');
  const r = raw as Record<string, unknown>;
  if (r.version !== 1) throw new Error(`version phải là 1 (đang là ${String(r.version)})`);
  const problems: string[] = [];
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

  const add: InboxAdd[] = [];
  for (const [i, a] of (Array.isArray(r.add) ? r.add : []).entries()) {
    const title = str(a?.title, 300);
    if (!title) { problems.push(`add[${i}]: thiếu title`); continue; }
    const due = a?.due === null || a?.due === undefined ? null : a.due;
    if (due !== null && !isIsoDate(due)) { problems.push(`add[${i}] "${title}": hạn "${String(due)}" sai định dạng → để trống`); }
    add.push({
      title,
      due: due !== null && isIsoDate(due) ? due : null,
      dueNote: str(a?.dueNote, 100), from: str(a?.from, 100),
      conv: str(a?.conv, 150), quote: str(a?.quote, 500),
    });
  }

  const update: InboxUpdate[] = [];
  for (const [i, u] of (Array.isArray(r.update) ? r.update : []).entries()) {
    if (!Number.isInteger(u?.id)) { problems.push(`update[${i}]: thiếu id`); continue; }
    const out: InboxUpdate = { id: u.id };
    if ('due' in u) {
      if (u.due === null || isIsoDate(u.due)) out.due = u.due;
      else problems.push(`update[${i}] #${u.id}: hạn "${String(u.due)}" sai định dạng → bỏ qua hạn`);
    }
    if (str(u.dueNote, 100)) out.dueNote = str(u.dueNote, 100);
    if (str(u.title, 300)) out.title = str(u.title, 300);
    update.push(out);
  }

  const close: InboxClose[] = [];
  for (const [i, c] of (Array.isArray(r.close) ? r.close : []).entries()) {
    if (!Number.isInteger(c?.id)) { problems.push(`close[${i}]: thiếu id`); continue; }
    close.push({ id: c.id, note: str(c.note, 300) });
  }

  return {
    inbox: {
      version: 1,
      scannedFrom: num(r.scannedFrom), scannedUntil: num(r.scannedUntil),
      messageCount: num(r.messageCount) ?? 0,
      add, update, close, note: str(r.note, 1000),
    },
    problems,
  };
}

const normTitle = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Gộp một hộp thư vào sổ. Chỉ lưu file MỘT lần ở cuối. */
export function applyInbox(store: TodoStore, inbox: InboxFile): ApplyResult {
  const res: ApplyResult = { added: [], updated: [], closed: [], skipped: [] };

  // Chặn trùng: Claude đã được đưa danh sách việc đang mở để khỏi thêm lại,
  // nhưng vẫn kiểm tra thêm ở đây cho chắc (trùng tên y hệt sau khi bỏ dấu).
  // Lấy danh sách TRƯỚC khi đóng việc — nếu không, cùng một lần quét vừa đóng
  // #1 vừa thêm lại đúng việc đó thì lọt thành việc mới.
  const openTitles = new Set(store.get().items.filter((it) => it.status === 'open').map((it) => normTitle(it.title)));

  for (const u of inbox.update) {
    const it = store.find(u.id);
    if (!it || it.status !== 'open') { res.skipped.push(`sửa #${u.id}: không có việc đang mở mang số này`); continue; }
    // Claude đã đọc ảnh đính kèm và đặt lại tiêu đề → hết cần đọc (xem needsRead trong store.ts)
    if (u.title) { it.title = u.title; delete it.needsRead; }
    if ('due' in u) store.setDue(u.id, u.due ?? null, u.dueNote, false);
    else if (u.dueNote) it.dueNote = u.dueNote;
    it.updatedAt = Date.now();
    res.updated.push(it);
  }

  for (const c of inbox.close) {
    const it = store.find(c.id);
    if (!it || it.status !== 'open') { res.skipped.push(`đóng #${c.id}: không có việc đang mở mang số này`); continue; }
    store.setStatus(c.id, 'done', 'ai', c.note, false);
    res.closed.push(it);
  }

  for (const a of inbox.add) {
    const key = normTitle(a.title);
    if (openTitles.has(key)) { res.skipped.push(`thêm "${a.title}": trùng việc đang mở`); continue; }
    openTitles.add(key);
    res.added.push(store.add({ ...a, source: 'ai' }, false));
  }

  const p: { lastScanTs?: number } = {};
  if (inbox.scannedUntil !== null) {
    const prev = store.get().lastScanTs ?? 0;
    // Không bao giờ lùi mốc — chạy lại tay một lần quét cũ không được làm quét lặp
    p.lastScanTs = Math.max(prev, inbox.scannedUntil);
  }
  store.patch(p);   // patch() tự lưu — lưu luôn các thay đổi ở trên
  return res;
}

/** Danh sách file chờ xử lý, cũ trước mới sau (tên file bắt đầu bằng thời gian). */
export function listInbox(dir: string): string[] {
  if (!existsSync(dir)) { mkdirSync(dir, { recursive: true }); return []; }
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !f.endsWith('.tmp.json'))
    .sort()
    .map((f) => path.join(dir, f));
}

export function readInboxFile(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

/** Chuyển file đã xử lý vào done/ (hoặc bad/ nếu hỏng) — giữ lại để đối chiếu. */
export function archiveInbox(file: string, sub: 'done' | 'bad'): void {
  const dest = path.join(path.dirname(file), sub);
  mkdirSync(dest, { recursive: true });
  try {
    renameSync(file, path.join(dest, path.basename(file)));
  } catch (err) {
    console.warn(`[Todo] Không chuyển được ${file} sang ${sub}/:`, err);
  }
}
