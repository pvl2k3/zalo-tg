/**
 * KHO TIN ĐỂ TRA CỨU (/hoi) — gom MỌI tin Zalo bot từng thấy thành một danh sách trong RAM
 * để trợ lý AI tìm kiếm.
 *
 * Nguồn:
 *   data/messages.db           tin Zalo → Telegram (bảng quote, giữ tối đa 200.000 tin)
 *   data/todo-inbound.jsonl    mọi tin bot nhận (kể cả chuyển Telegram lỗi) — giữ 7 ngày
 *   data/todo-backfill.jsonl   tin lấy bù lúc bot tắt — giữ 14 ngày
 *   data/todo-outgoing.jsonl   tin chủ gõ từ Telegram → Zalo — giữ 14 ngày
 *   data/hoi-luu-tru.jsonl     LƯU VĨNH VIỄN những tin chỉ có ở 3 file jsonl trên (do module này ghi),
 *                              để sau 7/14 ngày chúng không biến mất khỏi kho tra cứu
 *   data/topics.json           tên hội thoại · data/zalo-names.json  tên người gửi
 *
 * Chỉ ĐỌC messages.db (kết nối riêng, chỉ SELECT), không ghi gì vào đó.
 * Tìm kiếm: bỏ dấu tiếng Việt, đ→d, không phân biệt hoa thường, so chuỗi con.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import axios from 'axios';
import { config } from '../config.js';
import { fileBase, findMediaFile, extractUrl, MEDIA_DIR } from '../todo/media.js';

const DATA = config.dataDir;
/** HOI_DB_FILE: script tra cứu (scripts/hoi.mjs) chép DB ra chỗ khác rồi đọc bản chép */
const DB_FILE = process.env.HOI_DB_FILE || path.resolve(DATA, 'messages.db');
const REQ_DIR = path.resolve(DATA, 'hoi-yeu-cau');
/** Trần số tin trả về mỗi lần (API: nhỏ để đỡ tốn token; script tra cứu đặt lớn hơn qua HOI_MAX_HITS) */
const MAX_HITS = Number(process.env.HOI_MAX_HITS ?? 120) || 120;
const ARCHIVE = path.resolve(DATA, 'hoi-luu-tru.jsonl');
const JSONL = ['todo-inbound.jsonl', 'todo-backfill.jsonl', 'todo-outgoing.jsonl'].map((f) => path.resolve(DATA, f));

export interface Msg {
  id: string;          // msgId Zalo (hoặc "tg<tgMsgId>"/"out<ts>" nếu không có)
  ts: number;
  zid: string;         // mã hội thoại (nhóm: id nhóm; chat riêng: uid người kia)
  type: 0 | 1;         // 0 = chat riêng, 1 = nhóm
  uid: string;         // người gửi
  self: boolean;       // chủ tài khoản gửi
  mtype: string;
  text: string;        // dòng chữ đã dựng
  norm: string;        // text bỏ dấu để tìm
  content?: unknown;   // nội dung gốc (để lấy link ảnh)
}

/** Bỏ dấu, đ→d, chữ thường, gộp ký tự lạ thành dấu cách. */
export function norm(s: string): string {
  return ` ${String(s).toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '').replace(/đ/g, 'd')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
}

const SKIP_TYPES = new Set(['chat.sticker', 'chat.gif', 'chat.doodle', 'chat.ecard', 'chat.delete']);

/** Đổi nội dung tin thành 1 dòng chữ (giống render_content trong scripts/todo-export.py). */
export function renderContent(mtype: string, content: unknown): string | null {
  if (SKIP_TYPES.has(mtype)) return null;
  let c: unknown = content;
  if (typeof c === 'string') {
    const s = c.trim();
    if (mtype === 'webchat' || !s.startsWith('{')) return s || null;
    try { c = JSON.parse(s); } catch { return s; }
  }
  if (!c || typeof c !== 'object') return null;
  const o = c as Record<string, unknown>;
  const title = String(o.title ?? '').trim();
  const desc = String(o.description ?? '').trim();
  switch (mtype) {
    case 'share.file': return `[gửi file] ${title || '(không tên)'}`;
    case 'chat.photo': return `[ảnh]${title || desc ? ` ${title || desc}` : ''}`;
    case 'chat.video.msg': return '[video]';
    case 'chat.voice': return '[tin nhắn thoại]';
    case 'chat.recommended': return `[link] ${[title, String(o.href ?? '').trim()].filter(Boolean).join(' ')}`;
    case 'chat.location.new': return '[vị trí]';
    default: return title ? `[${mtype}] ${title}` : null;
  }
}

// ── Trạng thái kho ─────────────────────────────────────────────────────────────
const msgs: Msg[] = [];
const byId = new Map<string, Msg>();
let lastCreated = 0;
let db: any = null;
let dbTried = false;
const jsonlSeen = new Map<string, number>();     // file → mtimeMs đã đọc
let convName = new Map<string, string>();        // "zid:type" → tên
let names: Record<string, string> = {};
let selfUid = '';
let metaMtime = 0;
let sorted = true;

const ck = (zid: string, type: number) => `${zid}:${type}`;

function readJson(file: string): any {
  try { return JSON.parse(readFileSync(path.resolve(DATA, file), 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

function loadMeta(): void {
  let mt = 0;
  for (const f of ['topics.json', 'zalo-names.json']) {
    try { mt = Math.max(mt, statSync(path.resolve(DATA, f)).mtimeMs); } catch { /* chưa có */ }
  }
  if (mt === metaMtime) return;
  metaMtime = mt;
  const topics = readJson('topics.json')?.topics ?? {};
  const m = new Map<string, string>();
  for (const t of Object.values<any>(topics)) m.set(ck(String(t.zaloId), Number(t.type ?? 0)), String(t.name ?? '?'));
  convName = m;
  const n = readJson('zalo-names.json');
  names = n?.names ?? {};
  selfUid = n?.self?.uid ?? selfUid;
}

function add(r: { id: string; ts: number; zid: string; type: number; uid: string; self?: boolean; mtype: string; content: unknown; dName?: string; textOverride?: string }): Msg | null {
  if (!r.id || byId.has(r.id) || !Number.isFinite(r.ts) || r.ts <= 0) return null;
  const text = r.textOverride ?? renderContent(r.mtype, r.content);
  if (!text) return null;
  if (r.dName && r.uid && !names[r.uid]) names[r.uid] = r.dName;
  const m: Msg = {
    id: r.id, ts: r.ts, zid: r.zid, type: r.type === 1 ? 1 : 0, uid: r.uid,
    self: Boolean(r.self) || (!!selfUid && r.uid === selfUid), mtype: r.mtype,
    text: text.replace(/\s*\n\s*/g, ' ⏎ '), norm: norm(text),
    content: r.mtype === 'chat.photo' ? r.content : undefined,
  };
  if (msgs.length && m.ts < msgs[msgs.length - 1].ts) sorted = false;
  msgs.push(m); byId.set(m.id, m);
  return m;
}

async function openDb(): Promise<void> {
  if (dbTried) return;
  dbTried = true;
  try {
    const moduleName = 'node:sqlite';
    const mod = await import(moduleName) as { DatabaseSync?: new (p: string, o?: object) => any };
    if (!mod.DatabaseSync || !existsSync(DB_FILE)) return;
    // Kết nối thường (không readOnly): DB ở chế độ WAL, kết nối readOnly cần ghi được file -shm
    // nên hay lỗi. Module này CHỈ chạy SELECT, không ghi gì.
    db = new mod.DatabaseSync(DB_FILE);
    db.exec('PRAGMA busy_timeout = 5000');
  } catch (err) {
    console.warn('[Hoi] Không mở được messages.db để đọc:', err);
  }
}

function fromQuote(q: any, tgId: number): void {
  const mid = String(q?.msgId ?? '').trim();
  add({
    id: mid && mid !== '0' ? mid : `tg${tgId}`, ts: Number(q?.ts), zid: String(q?.zaloId ?? ''),
    type: Number(q?.threadType ?? 0), uid: String(q?.uidFrom ?? ''), mtype: String(q?.msgType ?? 'webchat'),
    content: q?.content,
  });
}

/** Nạp phần mới (gọi trước mỗi câu hỏi — chỉ đọc phần tăng thêm nên nhanh). */
export async function refresh(): Promise<void> {
  loadMeta();
  await openDb();
  if (db) {
    try {
      const rows = db.prepare('SELECT tg_msg_id, data, created_at FROM quote WHERE created_at >= ? ORDER BY created_at').all(lastCreated);
      for (const r of rows as Array<{ tg_msg_id: number; data: string; created_at: number }>) {
        try { fromQuote(JSON.parse(r.data), r.tg_msg_id); } catch { /* dòng hỏng */ }
        if (r.created_at > lastCreated) lastCreated = r.created_at;
      }
    } catch (err) {
      console.warn('[Hoi] Đọc messages.db lỗi:', err);
    }
  }
  // Lưu trữ vĩnh viễn trước (để nguồn tạm 7/14 ngày khỏi thêm lại), rồi tới các jsonl
  readJsonl(ARCHIVE, false);
  for (const f of JSONL) readJsonl(f, true);
  if (!sorted) { msgs.sort((a, b) => a.ts - b.ts); sorted = true; }
}

function readJsonl(file: string, archive: boolean): void {
  let mt = 0;
  try { mt = statSync(file).mtimeMs; } catch { return; }
  if (jsonlSeen.get(file) === mt) return;
  jsonlSeen.set(file, mt);
  const toArchive: string[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let r: any;
    try { r = JSON.parse(line); } catch { continue; }
    let m: Msg | null;
    if ('fromTg' in r || 'isOwner' in r) {
      // tin gõ từ Telegram (todo-outgoing.jsonl)
      const t = String(r.text ?? '').trim();
      m = add({
        id: `out${r.ts}:${r.zaloId}`, ts: Number(r.ts), zid: String(r.zaloId ?? ''), type: Number(r.type ?? 0),
        uid: r.isOwner ? selfUid : `tg${r.fromTg}`, self: Boolean(r.isOwner), mtype: 'webchat', content: t,
        textOverride: t ? (r.isOwner ? t : `(${r.name ?? '?'} gõ từ Telegram) ${t}`) : undefined,
      });
    } else {
      m = add({
        id: String(r.msgId ?? ''), ts: Number(r.ts), zid: String(r.zaloId ?? ''), type: Number(r.type ?? 0),
        uid: String(r.uidFrom ?? ''), self: Boolean(r.isSelf), mtype: String(r.msgType ?? ''), content: r.content,
        dName: r.dName,
      });
    }
    if (m && archive) toArchive.push(line);
  }
  if (toArchive.length) {
    try { appendFileSync(ARCHIVE, toArchive.map((l) => `${l}\n`).join(''), 'utf8'); } catch (err) {
      console.warn('[Hoi] Ghi hoi-luu-tru.jsonl lỗi:', err);
    }
  }
}

// ── Hiển thị ──────────────────────────────────────────────────────────────────
const fmtTs = (ms: number) => {
  const d = new Date(ms + 7 * 3600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};
export const convLabel = (zid: string, type: number) =>
  `[${type === 1 ? 'NHÓM' : 'RIÊNG'}] ${convName.get(ck(zid, type)) ?? (type === 0 ? names[zid] : undefined) ?? `?${zid.slice(-4)}`}`;
const who = (m: Msg) => (m.self ? 'TAO' : names[m.uid] ?? (m.type === 0 && m.uid === m.zid ? convName.get(ck(m.zid, 0)) : undefined) ?? `uid…${m.uid.slice(-4)}`);
const line = (m: Msg, max = 400) => {
  const t = m.text.length > max ? `${m.text.slice(0, max)}…` : m.text;
  return `[${m.id}] ${fmtTs(m.ts)} · ${convLabel(m.zid, m.type)} · ${who(m)}: ${t}`;
};

function parseDay(s: unknown, end: boolean): number | null {
  if (typeof s !== 'string') return null;
  const m = s.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/) ?? null;
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]) - 7 * 3600_000;
  return end ? t + 24 * 3600_000 - 1 : t;
}

/** Hội thoại khớp tên (không dấu, chứa chuỗi). */
function matchConvs(q: string): Array<{ zid: string; type: 0 | 1 }> {
  const nq = norm(q).trim();
  const out = new Map<string, { zid: string; type: 0 | 1 }>();
  for (const [k, n] of convName) if (norm(n).includes(` ${nq} `) || norm(n).includes(nq)) {
    const [zid, t] = k.split(':'); out.set(k, { zid, type: Number(t) === 1 ? 1 : 0 });
  }
  if (/^\d{6,}$/.test(q.trim())) { out.set(ck(q.trim(), 1), { zid: q.trim(), type: 1 }); out.set(ck(q.trim(), 0), { zid: q.trim(), type: 0 }); }
  return [...out.values()];
}

// ── Công cụ cho AI ────────────────────────────────────────────────────────────

export function stats(): string {
  if (!msgs.length) return 'Kho tin trống.';
  const convs = new Set(msgs.map((m) => ck(m.zid, m.type)));
  return `Kho có ${msgs.length} tin trong ${convs.size} hội thoại, từ ${fmtTs(msgs[0].ts)} tới ${fmtTs(msgs[msgs.length - 1].ts)}. Chủ tài khoản là "TAO" (${names[selfUid] ?? '?'}).`;
}

export function searchMessages(a: { tu_khoa?: string[]; hoac?: string[]; hoi_thoai?: string; nguoi_gui?: string; tu_ngay?: string; den_ngay?: string; chi_nhom?: boolean; chi_rieng?: boolean; gioi_han?: number }): string {
  const all = (a.tu_khoa ?? []).map((x) => norm(x).trim()).filter(Boolean);
  const any = (a.hoac ?? []).map((x) => norm(x).trim()).filter(Boolean);
  if (!all.length && !any.length && !a.hoi_thoai && !a.nguoi_gui) return 'LỖI: cần ít nhất tu_khoa, hoac, hoi_thoai hoặc nguoi_gui.';
  let convSet: Set<string> | null = null;
  if (a.hoi_thoai) {
    const cs = matchConvs(a.hoi_thoai);
    if (!cs.length) return `Không có hội thoại nào tên chứa "${a.hoi_thoai}". Dùng tim_hoi_thoai để dò tên.`;
    convSet = new Set(cs.map((c) => ck(c.zid, c.type)));
  }
  const nWho = a.nguoi_gui ? norm(a.nguoi_gui).trim() : '';
  const from = parseDay(a.tu_ngay, false) ?? 0;
  const to = parseDay(a.den_ngay, true) ?? Infinity;
  const lim = Math.min(Math.max(a.gioi_han ?? 40, 1), MAX_HITS);
  const hits: Msg[] = [];
  for (const m of msgs) {
    if (m.ts < from || m.ts > to) continue;
    if (a.chi_nhom && m.type !== 1) continue;
    if (a.chi_rieng && m.type !== 0) continue;
    if (convSet && !convSet.has(ck(m.zid, m.type))) continue;
    if (nWho && !norm(who(m)).includes(nWho)) continue;
    if (all.length && !all.every((t) => m.norm.includes(` ${t}`))) continue;
    if (any.length && !any.some((t) => m.norm.includes(` ${t}`))) continue;
    hits.push(m);
  }
  if (!hits.length) return 'Không tìm thấy tin nào khớp.';
  const shown = hits.length > lim ? hits.slice(-lim) : hits;
  const byConv = new Map<string, number>();
  for (const h of hits) byConv.set(convLabel(h.zid, h.type), (byConv.get(convLabel(h.zid, h.type)) ?? 0) + 1);
  const top = [...byConv.entries()].sort((x, y) => y[1] - x[1]).slice(0, 15).map(([k, v]) => `${k}: ${v}`).join(' | ');
  return `Khớp ${hits.length} tin${hits.length > lim ? ` (hiện ${lim} tin MỚI NHẤT — thu hẹp bằng hoi_thoai/tu_ngay/den_ngay để xem tin cũ hơn)` : ''}.\n` +
    `Theo hội thoại: ${top}\n` + shown.map((m) => line(m)).join('\n');
}

export function findConversations(a: { ten: string }): string {
  const cs = matchConvs(a.ten ?? '');
  // thêm: người có tên khớp (chat riêng theo uid)
  const nq = norm(a.ten ?? '').trim();
  for (const [uid, n] of Object.entries(names)) if (nq && norm(n).includes(nq) && !cs.some((c) => c.zid === uid && c.type === 0)) cs.push({ zid: uid, type: 0 });
  if (!cs.length) return `Không có hội thoại/người nào tên chứa "${a.ten}".`;
  const rows = cs.map((c) => {
    const ms = msgs.filter((m) => m.zid === c.zid && m.type === c.type);
    return { c, n: ms.length, last: ms.length ? ms[ms.length - 1].ts : 0, first: ms.length ? ms[0].ts : 0 };
  }).sort((x, y) => y.n - x.n).slice(0, 40);
  return rows.map((r) => `${convLabel(r.c.zid, r.c.type)} (mã ${r.c.zid}) — ${r.n} tin${r.n ? `, ${fmtTs(r.first)} → ${fmtTs(r.last)}` : ' (chưa có tin trong kho)'}`).join('\n');
}

export function readConversation(a: { hoi_thoai?: string; quanh_tin?: string; truoc?: number; sau?: number; tu_ngay?: string; den_ngay?: string }): string {
  let key: string | null = null;
  let center = -1;
  let list: Msg[];
  if (a.quanh_tin) {
    const m = byId.get(a.quanh_tin.replace(/^\[|\]$/g, ''));
    if (!m) return `Không có tin mã ${a.quanh_tin}.`;
    key = ck(m.zid, m.type);
    list = msgs.filter((x) => ck(x.zid, x.type) === key);
    center = list.indexOf(m);
  } else if (a.hoi_thoai) {
    const cs = matchConvs(a.hoi_thoai);
    if (cs.length !== 1) return cs.length ? `Tên "${a.hoi_thoai}" khớp ${cs.length} hội thoại, ghi rõ hơn (hoặc dùng mã):\n${cs.slice(0, 15).map((c) => `${convLabel(c.zid, c.type)} (mã ${c.zid})`).join('\n')}` : `Không có hội thoại tên chứa "${a.hoi_thoai}".`;
    key = ck(cs[0].zid, cs[0].type);
    list = msgs.filter((x) => ck(x.zid, x.type) === key);
  } else return 'LỖI: cần hoi_thoai hoặc quanh_tin.';
  const from = parseDay(a.tu_ngay, false) ?? 0;
  const to = parseDay(a.den_ngay, true) ?? Infinity;
  let slice: Msg[];
  if (center >= 0) {
    slice = list.slice(Math.max(0, center - Math.min(a.truoc ?? 15, MAX_HITS)), center + 1 + Math.min(a.sau ?? 15, MAX_HITS));
  } else {
    const inRange = list.filter((m) => m.ts >= from && m.ts <= to);
    slice = inRange.slice(-Math.min((a.truoc ?? 60) + (a.sau ?? 0), Math.max(200, MAX_HITS)));
  }
  if (!slice.length) return 'Không có tin trong khoảng này.';
  return `${slice.length}/${list.length} tin của ${convLabel(slice[0].zid, slice[0].type)}:\n` + slice.map((m) => line(m, 700)).join('\n');
}

export function groupMembers(a: { hoi_thoai: string }): string {
  const cs = matchConvs(a.hoi_thoai ?? '').filter((c) => c.type === 1);
  if (cs.length !== 1) return cs.length ? `Khớp ${cs.length} nhóm, ghi rõ hơn:\n${cs.slice(0, 15).map((c) => `${convLabel(c.zid, 1)} (mã ${c.zid})`).join('\n')}` : `Không có nhóm tên chứa "${a.hoi_thoai}".`;
  const g = cs[0];
  const cnt = new Map<string, number>();
  for (const m of msgs) if (m.zid === g.zid && m.type === 1 && !m.self && m.uid) cnt.set(m.uid, (cnt.get(m.uid) ?? 0) + 1);
  if (!cnt.size) return 'Nhóm này chưa có ai nhắn trong kho.';
  const dm = new Map<string, number>();
  for (const m of msgs) if (m.type === 0) dm.set(m.zid, (dm.get(m.zid) ?? 0) + 1);
  return `Người đã nhắn trong ${convLabel(g.zid, 1)} (chỉ tính người có tin trong kho):\n` +
    [...cnt.entries()].sort((x, y) => y[1] - x[1]).map(([uid, n]) =>
      `- ${names[uid] ?? `uid…${uid.slice(-4)}`} (uid ${uid}): ${n} tin trong nhóm · chat riêng với TAO: ${dm.get(uid) ? `CÓ, ${dm.get(uid)} tin — hoi_thoai="${uid}"` : 'không có trong kho'}`).join('\n');
}

/** Ảnh của 1 tin: file đã tải (giữ 7 ngày) hoặc tải lại từ link Zalo (link sống khoảng 2 tuần). */
export async function getImage(id: string): Promise<{ data: string; media: string } | string> {
  const m = byId.get(id.replace(/^\[|\]$/g, ''));
  if (!m) return `Không có tin mã ${id}.`;
  if (m.mtype !== 'chat.photo') return 'Tin này không phải ảnh.';
  const mediaOf = (f: string) => (/\.png$/i.test(f) ? 'image/png' : /\.webp$/i.test(f) ? 'image/webp' : 'image/jpeg');
  const f = findMediaFile(fileBase(m.id));
  if (f) {
    try { return { data: readFileSync(path.join(MEDIA_DIR, f)).toString('base64'), media: mediaOf(f) }; } catch { /* đọc lỗi → thử link */ }
  }
  const url = extractUrl('chat.photo', m.content);
  if (!url) return 'Không còn file ảnh và không có link.';
  try {
    const res = await axios.get<ArrayBuffer>(url, { responseType: 'arraybuffer', timeout: 20_000, maxContentLength: 8 * 1024 * 1024 });
    const ct = String(res.headers['content-type'] ?? '');
    return { data: Buffer.from(res.data).toString('base64'), media: /png/.test(ct) ? 'image/png' : /webp/.test(ct) ? 'image/webp' : 'image/jpeg' };
  } catch (err) {
    return `Ảnh không còn tải được (file đã dọn sau 7 ngày, link Zalo hết hạn): ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * Hỏi THẲNG Zalo lịch sử 1 nhóm (getGroupChatHistory) — cho nhóm mà kho chưa có/ít tin (tin trước khi có bot,
 * hoặc chuyển Telegram lỗi). Tin lấy được ghi vào hoi-luu-tru.jsonl để lần sau khỏi hỏi lại.
 * Zalo chỉ trả các tin GẦN NHẤT của nhóm (không lật trang được); số tối đa server chịu trả chưa kiểm chứng.
 */
export async function fetchGroupHistory(a: { hoi_thoai: string; so_tin?: number }): Promise<string> {
  const cs = matchConvs(a.hoi_thoai ?? '').filter((c) => c.type === 1);
  if (cs.length !== 1) return cs.length ? `Khớp ${cs.length} nhóm, ghi rõ hơn:\n${cs.slice(0, 15).map((c) => `${convLabel(c.zid, 1)} (mã ${c.zid})`).join('\n')}` : `Không có nhóm tên chứa "${a.hoi_thoai}".`;
  const { toRecord, zaloApi } = await import('../todo/backfill.js');   // nạp lười: script tra cứu không cần
  const api: any = zaloApi();
  if (!api || typeof api.getGroupChatHistory !== 'function') return 'Bot chưa kết nối Zalo — không lấy được lịch sử.';
  const n = Math.min(Math.max(a.so_tin ?? 200, 20), 500);
  let hist: any;
  try { hist = await api.getGroupChatHistory(cs[0].zid, n); } catch (err) {
    return `Zalo từ chối: ${err instanceof Error ? err.message : String(err)}`;
  }
  const got: any[] = hist?.groupMsgs ?? [];
  const lines: string[] = [];
  let added = 0;
  for (const g of got) {
    const r = toRecord(g, 'rest', Date.now());
    if (!r) continue;
    const m = add({ id: r.msgId, ts: r.ts, zid: r.zaloId, type: r.type, uid: r.uidFrom, self: r.isSelf, mtype: r.msgType, content: r.content, dName: r.dName });
    if (m) { added++; lines.push(JSON.stringify(r)); }
  }
  if (lines.length) {
    try { appendFileSync(ARCHIVE, lines.map((l) => `${l}\n`).join(''), 'utf8'); } catch { /* bỏ */ }
    msgs.sort((x, y) => x.ts - y.ts);
  }
  const all = msgs.filter((m) => m.zid === cs[0].zid && m.type === 1);
  return `Zalo trả ${got.length} tin của ${convLabel(cs[0].zid, 1)} (thêm mới vào kho: ${added}). Kho giờ có ${all.length} tin nhóm này` +
    (all.length ? `, từ ${fmtTs(all[0].ts)} tới ${fmtTs(all[all.length - 1].ts)}.` : '.') +
    (got.length >= n ? ' Có thể còn tin cũ hơn Zalo không trả.' : ' Có vẻ đã hết lịch sử Zalo cho phép lấy.') +
    ' Giờ dùng tim_tin/doc_hoi_thoai để đọc.';
}

/**
 * Hàng đợi yêu cầu lấy lịch sử nhóm từ script tra cứu (scripts/hoi.mjs chạy NGOÀI bot, không có kết nối Zalo).
 * Script ghi data/hoi-yeu-cau/<id>.json {hoi_thoai, so_tin} → bot (gọi hàm này mỗi 5 giây) làm rồi ghi
 * <id>.ket-qua.txt và đổi file yêu cầu thành <id>.xong.
 */
let serving = false;
export async function serveHistoryRequests(): Promise<void> {
  if (serving || !existsSync(REQ_DIR)) return;
  serving = true;
  try {
    for (const f of readdirSync(REQ_DIR).filter((x) => x.endsWith('.json')).sort()) {
      const p = path.join(REQ_DIR, f);
      let out: string;
      try {
        const req = JSON.parse(readFileSync(p, 'utf8'));
        await refresh();
        out = await fetchGroupHistory({ hoi_thoai: String(req.hoi_thoai ?? ''), so_tin: Number(req.so_tin) || undefined });
      } catch (err) {
        out = `LỖI: ${err instanceof Error ? err.message : String(err)}`;
      }
      writeFileSync(p.replace(/\.json$/, '.ket-qua.txt'), out, 'utf8');
      try { renameSync(p, p.replace(/\.json$/, '.xong')); } catch { /* bỏ */ }
      console.log(`[Hoi] Yêu cầu lịch sử nhóm ${f}: ${out.slice(0, 120)}`);
    }
  } finally {
    serving = false;
  }
}
export function ensureReqDir(): void { try { mkdirSync(REQ_DIR, { recursive: true }); } catch { /* bỏ */ } }

export const _test = { msgs, names: () => names };
