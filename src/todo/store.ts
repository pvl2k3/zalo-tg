/**
 * Sổ việc cần làm — data/todos.json.
 *
 * NGUYÊN TẮC: chỉ MỘT nơi ghi file này là con bot. Claude (tác vụ định kỳ 8h sáng)
 * KHÔNG ghi thẳng vào đây mà thả kết quả vào data/todo-inbox/, bot nhặt lên rồi
 * gộp vào. Nếu cả hai cùng ghi một file, bấm nút ✅ đúng lúc Claude đang ghi là
 * mất thao tác — lỗi kiểu này không báo gì, rất khó phát hiện.
 */
import { existsSync, readFileSync, writeFileSync, renameSync, copyFileSync, mkdirSync } from 'fs';
import path from 'path';
import { isIsoDate } from './dates.js';

export type TodoStatus = 'open' | 'done' | 'dropped';

export interface TodoItem {
  id:        number;
  title:     string;
  /** Hạn chót YYYY-MM-DD, null = chưa rõ hạn */
  due:       string | null;
  /** Ghi chú về hạn bằng lời, ví dụ "trước 10h", "sáng thứ 6" */
  dueNote?:  string;
  /** Ai giao / ai nhắc tới */
  from?:     string;
  /** Hội thoại Zalo (tên nhóm hoặc tên người) */
  conv?:     string;
  /** Câu gốc làm bằng chứng */
  quote?:    string;
  source:    'ai' | 'tay';
  /** Tên file ảnh/ghi âm chủ gửi kèm khi tự thêm việc (nằm trong data/todo-media/) */
  attach?:   string;
  /** true = việc có ảnh đính kèm mà chưa có nội dung → lần quét tới Claude xem ảnh rồi đặt lại tiêu đề */
  needsRead?: boolean;
  status:    TodoStatus;
  createdAt: number;
  updatedAt: number;
  /** Ẩn khỏi bảng nhắc tới hết ngày này (nút ⏰) */
  snoozeUntil?: string;
  closedAt?:  number;
  /** Ai đóng: bấm nút, gõ lệnh, hay Claude đoán là đã xong */
  closedBy?:  'nut' | 'lenh' | 'ai' | 'sheet';
  closeNote?: string;
}

export interface TodoFile {
  version: 1;
  nextId: number;
  /** Chat riêng giữa chủ và bot — nơi nhận bảng nhắc. null = chưa đăng ký */
  ownerChatId: number | null;
  /** Mốc thời gian (ms) của tin Zalo mới nhất Claude đã quét */
  lastScanTs: number | null;
  /** Ngày (giờ VN) đã gửi bảng nhắc gần nhất */
  lastReminderDate: string | null;
  /** Ngày (giờ VN) nhận kết quả quét của Claude gần nhất */
  lastScanDate: string | null;
  items: TodoItem[];
}

export function emptyTodoFile(): TodoFile {
  return {
    version: 1, nextId: 1, ownerChatId: null,
    lastScanTs: null, lastReminderDate: null, lastScanDate: null, items: [],
  };
}

/**
 * Ghi an toàn: .tmp → .bak → rename (cùng cách với store.ts).
 * Mất điện giữa chừng thì vẫn còn bản cũ, không bao giờ ra file cụt.
 */
function writeAtomic(file: string, json: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, json, 'utf8');
  if (existsSync(file)) {
    try { copyFileSync(file, `${file}.bak`); } catch { /* bak là best-effort */ }
  }
  try {
    renameSync(tmp, file);
  } catch {
    // Windows: antivirus/editor đang giữ file → rename lỗi EPERM. Ghi đè thẳng.
    writeFileSync(file, json, 'utf8');
  }
}

function normalize(raw: any): TodoFile {
  const f = emptyTodoFile();
  if (!raw || typeof raw !== 'object') throw new Error('todos.json không phải object');
  f.nextId = Number.isInteger(raw.nextId) && raw.nextId > 0 ? raw.nextId : 1;
  f.ownerChatId = typeof raw.ownerChatId === 'number' ? raw.ownerChatId : null;
  f.lastScanTs = typeof raw.lastScanTs === 'number' ? raw.lastScanTs : null;
  f.lastReminderDate = isIsoDate(raw.lastReminderDate) ? raw.lastReminderDate : null;
  f.lastScanDate = isIsoDate(raw.lastScanDate) ? raw.lastScanDate : null;
  f.items = Array.isArray(raw.items) ? raw.items.filter((it: any) =>
    it && Number.isInteger(it.id) && typeof it.title === 'string') : [];
  // nextId luôn lớn hơn mọi id đang có — sửa tay file JSON cũng không bị trùng số
  const maxId = f.items.reduce((m, it) => Math.max(m, it.id), 0);
  if (f.nextId <= maxId) f.nextId = maxId + 1;
  return f;
}

export class TodoStore {
  private data: TodoFile;
  /** Gọi sau mỗi lần lưu — dùng để đẩy bảng lên Google Sheet */
  onSave?: () => void;

  constructor(private readonly file: string) {
    this.data = this.load();
  }

  private load(): TodoFile {
    if (!existsSync(this.file)) return emptyTodoFile();
    try {
      return normalize(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch (err) {
      // File hỏng → thử bản .bak. KHÔNG lặng lẽ bắt đầu sổ trắng, vì lần ghi kế
      // tiếp sẽ đè mất toàn bộ việc cũ.
      const bak = `${this.file}.bak`;
      console.error(`[Todo] ${this.file} hỏng:`, err);
      if (existsSync(bak)) {
        const f = normalize(JSON.parse(readFileSync(bak, 'utf8')));
        console.warn(`[Todo] Đã khôi phục từ ${bak} (${f.items.length} việc).`);
        return f;
      }
      throw new Error(`todos.json hỏng và không có .bak — sửa tay hoặc xoá file ${this.file}`);
    }
  }

  get(): Readonly<TodoFile> { return this.data; }

  save(): void {
    writeAtomic(this.file, JSON.stringify(this.data, null, 2));
    try { this.onSave?.(); } catch { /* không để lỗi đồng bộ làm hỏng việc lưu */ }
  }

  /** Đổi trường cấp file (ownerChatId, lastScanTs, …) rồi lưu. */
  patch(p: Partial<Omit<TodoFile, 'items' | 'version' | 'nextId'>>): void {
    Object.assign(this.data, p);
    this.save();
  }

  find(id: number): TodoItem | undefined {
    return this.data.items.find((it) => it.id === id);
  }

  add(it: Omit<TodoItem, 'id' | 'status' | 'createdAt' | 'updatedAt'>, save = true): TodoItem {
    const now = Date.now();
    const item: TodoItem = { ...it, id: this.data.nextId++, status: 'open', createdAt: now, updatedAt: now };
    this.data.items.push(item);
    if (save) this.save();
    return item;
  }

  setStatus(id: number, status: TodoStatus, by: TodoItem['closedBy'], note?: string, save = true): TodoItem | undefined {
    const it = this.find(id);
    if (!it) return undefined;
    it.status = status;
    it.updatedAt = Date.now();
    if (status === 'open') {
      delete it.closedAt; delete it.closedBy; delete it.closeNote; delete it.snoozeUntil;
    } else {
      it.closedAt = Date.now(); it.closedBy = by;
      if (note) it.closeNote = note;
    }
    if (save) this.save();
    return it;
  }

  snooze(id: number, until: string): TodoItem | undefined {
    const it = this.find(id);
    if (!it) return undefined;
    it.snoozeUntil = until;
    it.updatedAt = Date.now();
    this.save();
    return it;
  }

  setDue(id: number, due: string | null, dueNote?: string, save = true): TodoItem | undefined {
    const it = this.find(id);
    if (!it) return undefined;
    it.due = due;
    if (dueNote !== undefined) it.dueNote = dueNote || undefined;
    delete it.snoozeUntil;
    it.updatedAt = Date.now();
    if (save) this.save();
    return it;
  }

  /**
   * Dọn việc đã đóng quá 60 ngày để file không phình mãi.
   * Việc đang mở thì giữ nguyên dù cũ cỡ nào.
   */
  prune(now = Date.now()): number {
    const cutoff = now - 60 * 24 * 60 * 60 * 1000;
    const before = this.data.items.length;
    this.data.items = this.data.items.filter((it) =>
      it.status === 'open' || (it.closedAt ?? it.updatedAt) >= cutoff);
    return before - this.data.items.length;
  }
}
