/**
 * GIỮ KẾT NỐI NGHE TIN ZALO LUÔN SỐNG
 *
 * Kết nối nghe tin của Zalo (WebSocket) bị đóng thì zca-js chỉ phát sự kiện 'closed' rồi thôi, không tự nối
 * lại. Watchdog phiên (zalo/health.ts) chỉ thăm dò API HTTP nên vẫn thấy "ổn". Không xử lý thì bot chạy mà
 * không nhận tin nào, tới khi có người khởi động lại tay.
 *
 * Giờ, mỗi lần kết nối đóng mà KHÔNG phải do mình chủ động dừng:
 *   - ghi log mã đóng (1006 rớt mạng · 3000/3003 có phiên Zalo Web / bot khác vừa vào cùng tài khoản);
 *   - tự nối lại: 5 giây, 15 giây, 30 giây, 1 phút, 2 phút, rồi 5 phút/lần. Mã 3000/3003 thì chờ hẳn 5 phút
 *     (nối lại ngay là hai bên đá nhau liên tục);
 *   - đứt quá 2 phút (hoặc mã 3000/3003) → báo lên Telegram; nối lại được → báo lại;
 *   - đứt quá 10 phút → tự khởi động lại bot (systemd trên VPS / run-bot.bat trên PC chạy lại, đăng nhập mới).
 * Tin tới trong lúc đứt do todo/backfill.ts lấy bù khi có sự kiện 'connected'.
 *
 * KHÔNG dùng `listener.start({ retryOnClose: true })` của zca-js: nó nối lại theo danh sách mã do máy chủ Zalo
 * gửi về, có thể tự nối lại cả phiên mình vừa chủ động dừng (/login đổi phiên → 2 kết nối → mỗi tin nhân đôi).
 */
import type { ZaloAPI } from './types.js';

const CLOSE_NAMES: Record<number, string> = {
  1000: 'đóng bình thường',
  1006: 'rớt mạng hoặc máy chủ ngắt đột ngột',
  3000: 'có phiên Zalo Web / bot khác vừa kết nối cùng tài khoản',
  3003: 'bị Zalo đá kết nối',
};

export function closeCodeName(code: unknown): string {
  return CLOSE_NAMES[Number(code)] ?? 'không rõ';
}

/** Mã báo có nơi khác vừa chiếm kết nối — nối lại ngay sẽ đá nhau. */
export function isTakeover(code: unknown): boolean {
  const n = Number(code);
  return n === 3000 || n === 3003;
}

const RETRY_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
export const RETRY_MAX_MS = 5 * 60_000;
export const NOTIFY_AFTER_MS = 2 * 60_000;
export const GIVE_UP_AFTER_MS = 10 * 60_000;

/** Chờ bao lâu trước lần nối lại thứ `attempt` (1 = lần đầu sau khi rớt). */
export function reconnectDelayMs(attempt: number, code?: unknown): number {
  if (isTakeover(code)) return RETRY_MAX_MS;
  const i = Math.max(1, Math.floor(attempt) || 1) - 1;
  return i < RETRY_MS.length ? RETRY_MS[i] : RETRY_MAX_MS;
}

export interface ListenerStatus {
  connected: boolean;
  /** Lần nối thành công gần nhất (epoch ms) */
  connectedAt: number | null;
  /** Đang đứt từ lúc nào; null = không đứt */
  downSince: number | null;
  /** Số lần đã thử nối lại trong đợt đứt hiện tại */
  attempt: number;
  lastCloseCode: number | null;
  lastCloseAt: number | null;
  /** Tin Zalo gần nhất nhận qua kết nối này */
  lastMessageAt: number | null;
}

const status: ListenerStatus = {
  connected: false, connectedAt: null, downSince: null, attempt: 0,
  lastCloseCode: null, lastCloseAt: null, lastMessageAt: null,
};

/** Cho lệnh /tinhtrang. */
export function listenerStatus(): ListenerStatus { return { ...status }; }

export interface KeepAliveHooks {
  /** Báo lên Telegram (HTML). Lỗi gửi bị nuốt. */
  notify?: (html: string) => void | Promise<void>;
  /** Vừa nối lại được sau một đợt đứt dài `downMs`. */
  onReconnected?: (downMs: number) => void;
  /** Hết cách → khởi động lại bot. */
  giveUp: (reason: string) => void;
}

const stoppedByUs = new WeakSet<object>();

/**
 * Gọi NGAY TRƯỚC listener.stop() do mình chủ động (tắt bot, /login đổi phiên) — để không tự nối lại
 * một phiên đã bỏ.
 */
export function markListenerStopped(api: unknown): void {
  if (api && typeof api === 'object') stoppedByUs.add(api);
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const hhmm = (ms: number) => new Date(ms + 7 * 3600_000).toISOString().slice(11, 16);
const dur = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} giây` : `${Math.round(ms / 60_000)} phút`);

/** Gắn TRƯỚC api.listener.start(). Mỗi API (mỗi lần đăng nhập) gắn một lần. */
export function keepZaloListenerAlive(api: ZaloAPI, hooks: KeepAliveHooks): void {
  const listener: any = api.listener;
  const mine = () => !stoppedByUs.has(api as object);
  let attempt = 0;
  let downSince = 0;
  let notified = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const say = (html: string) => {
    try { void Promise.resolve(hooks.notify?.(html)).catch(() => undefined); } catch { /* bỏ qua */ }
  };

  // API mới (bật bot, /login) → trạng thái tính lại từ đầu
  Object.assign(status, { connected: false, connectedAt: null, downSince: null, attempt: 0 });

  const onDown = (code: number, reason: string) => {
    if (!mine()) return;                       // mình chủ động dừng phiên này
    const now = Date.now();
    if (!downSince) downSince = now;
    attempt++;
    const downMs = now - downSince;
    const why = `mã ${code} — ${closeCodeName(code)}${reason ? `, lý do "${reason.slice(0, 120)}"` : ''}`;
    Object.assign(status, { connected: false, downSince, attempt, lastCloseCode: code, lastCloseAt: now });
    if (timer) { clearTimeout(timer); timer = undefined; }

    if (downMs >= GIVE_UP_AFTER_MS) {
      console.error(`[Zalo] Kết nối nghe tin đứt ${dur(downMs)} (${why}), đã thử nối lại ${attempt - 1} lần không được → khởi động lại bot.`);
      hooks.giveUp(`đứt kết nối nghe tin Zalo ${dur(downMs)}`);
      return;
    }

    const delay = reconnectDelayMs(attempt, code);
    console.warn(`[Zalo] Kết nối nghe tin bị đóng (${why}). Thử nối lại lần ${attempt} sau ${dur(delay)}.`);
    if (!notified && (downMs >= NOTIFY_AFTER_MS || isTakeover(code))) {
      notified = true;
      say(
        `🔴 <b>Đứt kết nối nghe tin Zalo</b> từ ${hhmm(downSince)} (${esc(why)}).\n` +
        (isTakeover(code) ? 'Thường do Zalo Web (chat.zalo.me) hoặc một bot khác vừa đăng nhập cùng tài khoản.\n' : '') +
        `Bot tự nối lại sau ${dur(delay)}; quá 10 phút không được thì tự khởi động lại. Tin trong lúc đứt sẽ được lấy bù.`,
      );
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (!mine()) return;
      try {
        listener.start();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/already started/i.test(msg)) return;          // đã có kết nối khác đang mở — chờ 'connected'
        onDown(-1, `gọi nối lại lỗi: ${msg}`);
      }
    }, delay);
    timer.unref?.();
  };

  listener.on('connected', () => {
    if (!mine()) return;
    if (timer) { clearTimeout(timer); timer = undefined; }
    const now = Date.now();
    if (downSince) {
      const downMs = now - downSince;
      console.log(`[Zalo] Đã nối lại kết nối nghe tin sau ${dur(downMs)} (lần thử ${attempt}) ✓`);
      if (notified) say(`🟢 <b>Đã nối lại Zalo</b> sau ${dur(downMs)}. Tin tới trong lúc đứt đang được lấy bù.`);
      try { hooks.onReconnected?.(downMs); } catch (err) { console.warn('[Zalo] onReconnected lỗi:', err); }
    }
    attempt = 0; downSince = 0; notified = false;
    Object.assign(status, { connected: true, connectedAt: now, downSince: null, attempt: 0 });
  });

  listener.on('message', () => { if (mine()) status.lastMessageAt = Date.now(); });

  // zca-js phát 'error' cả khi không ai nghe → Node ném "Unhandled 'error' event". Có listener thì chỉ còn dòng log.
  listener.on('error', (err: any) => {
    if (!mine()) return;
    console.warn('[Zalo] Lỗi trên kết nối nghe tin:', err instanceof Error ? err : (err?.error ?? err?.message ?? err));
  });

  listener.on('closed', (code: unknown, reason: unknown) => onDown(Number(code), reason ? String(reason) : ''));
}