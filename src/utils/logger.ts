import { createWriteStream, mkdirSync, readdirSync, unlinkSync, statSync, existsSync, type WriteStream } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { inspect } from 'util';

/**
 * Ghi lại mọi thứ bot in ra màn hình vào file, để khi có sự cố còn xem lại được.
 *
 * Trước đây bot chỉ in ra cửa sổ dòng lệnh: đóng cửa sổ là mất sạch, và cửa sổ
 * cmd chỉ giữ được vài nghìn dòng cuối nên lỗi xảy ra ban đêm là không truy được.
 *
 * - Mỗi ngày một file: logs/bot-YYYY-MM-DD.log
 * - Tự xoá file cũ hơn LOG_RETENTION_DAYS ngày (không để đầy ổ đĩa)
 * - Ghi bất đồng bộ qua stream → không làm chậm bot
 * - Vẫn in ra màn hình như cũ
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const LOG_DIR = path.resolve(PROJECT_ROOT, 'logs');
const LOG_RETENTION_DAYS = 14;

let _stream: WriteStream | undefined;
let _streamDay = '';
let _installed = false;

function today(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function timestamp(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Mở (hoặc xoay sang) file log của ngày hôm nay. */
function getStream(): WriteStream | undefined {
  const day = today();
  if (_stream && _streamDay === day) return _stream;
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    _stream?.end();
    const file = path.join(LOG_DIR, `bot-${day}.log`);
    const isNew = !existsSync(file);
    _stream = createWriteStream(file, { flags: 'a' });
    // Lỗi ghi log tuyệt đối không được làm sập bot
    _stream.on('error', () => { _stream = undefined; });
    // Đánh dấu UTF-8 ở đầu file mới. Không có nó, Notepad và PowerShell trên
    // Windows đoán nhầm bảng mã và tiếng Việt hiện thành "Nguy���n V��n An".
    if (isNew) _stream.write('﻿');
    _streamDay = day;
    return _stream;
  } catch {
    return undefined;
  }
}

/** Xoá các file log cũ hơn LOG_RETENTION_DAYS ngày. */
export function cleanOldLogs(): void {
  const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let removed = 0;
  try {
    for (const name of readdirSync(LOG_DIR)) {
      if (!/^bot-\d{4}-\d{2}-\d{2}\.log$/.test(name)) continue;
      const full = path.join(LOG_DIR, name);
      try {
        if (statSync(full).mtimeMs < cutoff) { unlinkSync(full); removed++; }
      } catch { /* bỏ qua từng file lỗi */ }
    }
  } catch { return; }   // chưa có thư mục logs
  if (removed > 0) console.log(`[Log] Đã xoá ${removed} file log cũ hơn ${LOG_RETENTION_DAYS} ngày.`);
}

/**
 * Che token bot Telegram trước khi ghi log.
 *
 * Link tải file của Telegram có dạng .../file/bot<TOKEN>/photos/x.jpg. Khi tải lỗi, dòng cảnh báo in nguyên
 * link thì token bot nằm trong logs/ và trong nhật ký hệ thống, ai đọc được log là điều khiển được bot. Che ở đây (một chỗ duy nhất mọi dòng log đều đi qua) thay vì nhớ che ở từng nơi in.
 */
const TG_TOKEN_RE = /(bot)?\d{6,12}:[A-Za-z0-9_-]{30,}/g;
export function redactSecrets(s: string): string {
  return s.replace(TG_TOKEN_RE, (_m: string, bot: string | undefined) => `${bot ?? ''}<token-da-che>`);
}

/** Chuyển tham số của console.* thành một dòng text. */
function render(args: unknown[]): string {
  return args.map(a => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return `${a.name}: ${a.message}\n${a.stack ?? ''}`;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ');
}

/**
 * Gắn ghi-ra-file vào console. Gọi MỘT LẦN, càng sớm càng tốt trong index.ts.
 * Sau khi gọi, console.log/warn/error vẫn in ra màn hình y như cũ.
 */
export function installFileLogger(): void {
  if (_installed) return;
  _installed = true;

  const levels: Array<['log' | 'warn' | 'error', string]> = [
    ['log', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR'],
  ];

  for (const [method, label] of levels) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]): void => {
      // vẫn in ra màn hình (đã che token; object/lỗi được dựng thành chữ để che được cả link nằm sâu bên trong)
      original(...args.map(a => redactSecrets(typeof a === 'string' ? a : inspect(a, { depth: 4 }))));
      try {
        getStream()?.write(`${timestamp()} [${label}] ${redactSecrets(render(args))}\n`);
      } catch { /* không bao giờ để lỗi log làm sập bot */ }
    };
  }

  cleanOldLogs();
  console.log(`[Log] Ghi log vào ${LOG_DIR} (giữ ${LOG_RETENTION_DAYS} ngày gần nhất)`);
}

/** Đóng file log (gọi lúc tắt bot). */
export function closeLogger(): void {
  try { _stream?.end(); } catch { /* ignore */ }
  _stream = undefined;
}
