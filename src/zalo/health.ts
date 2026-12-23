import type { ZaloAPI } from './types.js';

/**
 * Theo dõi phiên đăng nhập Zalo.
 *
 * Vấn đề trước đây: khi cookie Zalo hết hạn (mã lỗi -216), bot vẫn chạy nhưng
 * IM LẶNG — không nhận được tin nào, không báo gì. Người dùng chỉ phát hiện khi
 * thấy cả ngày không có tin nhắn nào chuyển qua, có khi mất cả tuần.
 *
 * Giờ cứ 5 phút gọi một API rẻ tiền để thăm dò. Hỏng thì báo ngay vào Telegram
 * kèm hướng dẫn. Chỉ báo MỘT LẦN cho mỗi lần hỏng (không spam), và báo lại khi
 * kết nối trở lại bình thường.
 */

const CHECK_INTERVAL_MS = 5 * 60 * 1000;   // 5 phút
/** Số lần thăm dò thất bại liên tiếp trước khi kết luận là mất phiên. */
const FAILURES_BEFORE_ALERT = 2;

export type HealthState = 'ok' | 'down';

let _timer: NodeJS.Timeout | undefined;
let _consecutiveFailures = 0;
let _state: HealthState = 'ok';

/** Lỗi này có phải do phiên đăng nhập hết hạn không (khác với lỗi mạng tạm thời)? */
export function isSessionExpiredError(err: unknown): boolean {
  const e = err as { code?: number; message?: string } | undefined;
  if (e?.code === -216) return true;
  const msg = e?.message ?? String(err ?? '');
  return /-216|not logged ?in|session (has )?expired|unauthenticated|đăng nhập lại/i.test(msg);
}

/**
 * Gọi một API nhẹ nhất có thể để xem phiên còn sống không.
 *
 * Lưu ý: KHÔNG dùng `getOwnId()` — hàm đó chỉ đọc credentials trong bộ nhớ,
 * không gọi mạng, nên phiên chết rồi nó vẫn trả về bình thường.
 */
async function probe(api: ZaloAPI): Promise<void> {
  if (typeof api.fetchAccountInfo === 'function') { await api.fetchAccountInfo(); return; }
  if (typeof api.getAllFriends   === 'function')  { await api.getAllFriends();    return; }
  throw new Error('Không tìm thấy API nào để thăm dò phiên Zalo');
}

export interface HealthHooks {
  /** Lấy API hiện tại; trả null nếu chưa đăng nhập (khi đó bỏ qua lượt kiểm tra). */
  getApi: () => ZaloAPI | null;
  /** Báo phiên đã hỏng. */
  onDown: (detail: string) => void | Promise<void>;
  /** Báo phiên đã hoạt động trở lại. */
  onRecovered?: () => void | Promise<void>;
}

/** Đánh dấu phiên hỏng ngay lập tức (gọi khi bắt được lỗi -216 lúc gửi tin). */
export function reportSessionError(err: unknown, hooks: HealthHooks): void {
  if (!isSessionExpiredError(err)) return;
  if (_state === 'down') return;              // đã báo rồi
  _state = 'down';
  _consecutiveFailures = FAILURES_BEFORE_ALERT;
  void Promise.resolve(hooks.onDown('Zalo trả lỗi phiên hết hạn khi đang gửi tin')).catch(() => undefined);
}

export function startZaloHealthCheck(hooks: HealthHooks): void {
  if (_timer) return;

  const tick = async (): Promise<void> => {
    const api = hooks.getApi();
    if (!api) return;                          // chưa đăng nhập — không phải lỗi

    try {
      await probe(api);
      _consecutiveFailures = 0;
      if (_state === 'down') {
        _state = 'ok';
        console.log('[Health] Phiên Zalo đã hoạt động trở lại ✓');
        await hooks.onRecovered?.();
      }
    } catch (err) {
      // Lỗi mạng chập chờn không tính là mất phiên — chỉ đếm và chờ lần sau.
      _consecutiveFailures++;
      const expired = isSessionExpiredError(err);
      console.warn(
        `[Health] Thăm dò Zalo thất bại (${_consecutiveFailures}/${FAILURES_BEFORE_ALERT}` +
        `${expired ? ', có vẻ hết phiên' : ', có thể do mạng'}):`, err,
      );
      if (_state === 'ok' && (expired || _consecutiveFailures >= FAILURES_BEFORE_ALERT)) {
        _state = 'down';
        const detail = expired
          ? 'Phiên đăng nhập Zalo đã hết hạn'
          : `Không gọi được API Zalo ${_consecutiveFailures} lần liên tiếp`;
        await hooks.onDown(detail);
      }
    }
  };

  _timer = setInterval(() => { void tick(); }, CHECK_INTERVAL_MS);
  _timer.unref?.();
  // Lượt kiểm tra đầu sau 2 phút, cho bot kịp đăng nhập xong
  setTimeout(() => { void tick(); }, 2 * 60 * 1000).unref?.();
  console.log(`[Health] Theo dõi phiên Zalo mỗi ${CHECK_INTERVAL_MS / 60000} phút ✓`);
}

export function stopZaloHealthCheck(): void {
  if (_timer) { clearInterval(_timer); _timer = undefined; }
}

/** Đặt lại trạng thái sau khi đăng nhập lại thành công (/login). */
export function resetHealthState(): void {
  _consecutiveFailures = 0;
  _state = 'ok';
}

export function getHealthState(): HealthState { return _state; }
