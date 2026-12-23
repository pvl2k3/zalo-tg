/**
 * Thời gian chờ Zalo xác nhận một lần gửi file TG→Zalo.
 *
 * File lớn từng bị báo "Send timeout (30s)" dù vẫn đang gửi. Hai chỗ sai:
 *  1. Mức 30 giây cố định quá ngắn cho file lớn: zca-js đẩy hết các mảnh rồi còn chờ Zalo
 *     báo "đã nhận" qua WebSocket mới gửi tin file.
 *  2. Promise.race KHÔNG huỷ được lần gửi, nhưng bot xoá file tạm ngay khi hết giờ — trong khi
 *     zca-js (uploadAttachment → getMd5LargeFileObject) còn ĐỌC LẠI file đó sau khi Zalo nhận xong
 *     → lần gửi đang chạy hỏng theo, không ai biết.
 */

export const SEND_TIMEOUT_MIN_MS = 60_000;
/** Cộng thêm cho mỗi MB (tương ứng tốc độ tệ nhất ~0,5 MB/giây). */
export const SEND_TIMEOUT_PER_MB_MS = 2_000;
export const SEND_TIMEOUT_MAX_MS = 15 * 60_000;
/** Hết mốc trên vẫn chờ tiếp tới chừng này (tính từ lúc bắt đầu gửi) rồi mới bỏ, dọn file tạm. */
export const SEND_GIVE_UP_MS = 45 * 60_000;

/** Mốc chờ (ms) cho một file `bytes` byte: 60 giây + 2 giây/MB, tối đa 15 phút. */
export function sendTimeoutForSize(bytes: number | undefined): number {
  const mb = bytes && bytes > 0 ? bytes / (1024 * 1024) : 0;
  const ms = Math.round(SEND_TIMEOUT_MIN_MS + mb * SEND_TIMEOUT_PER_MB_MS);
  return Math.min(SEND_TIMEOUT_MAX_MS, Math.max(SEND_TIMEOUT_MIN_MS, ms));
}

export class SendTimeoutError extends Error {
  constructor(readonly ms: number) {
    super(`Send timeout (${Math.round(ms / 1000)}s)`);
    this.name = 'SendTimeoutError';
  }
}

/**
 * Chờ `p` tối đa `ms`. Hết giờ → ném SendTimeoutError, nhưng `p` VẪN CHẠY TIẾP
 * (không huỷ được) — người gọi phải tự theo dõi `p` nếu muốn biết kết quả thật.
 */
export function raceWithTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SendTimeoutError(ms)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Theo dõi một lần gửi đã quá giờ. Gọi đúng MỘT trong ba: onDone (Zalo xác nhận muộn),
 * onFail (zca-js báo lỗi muộn), onGiveUp (quá `giveUpMs` vẫn im). Luôn gọi `cleanup` sau cùng.
 */
export function watchLateSend<T>(
  p: Promise<T>,
  giveUpMs: number,
  handlers: {
    onDone: (v: T) => void | Promise<void>;
    onFail: (e: unknown) => void | Promise<void>;
    onGiveUp: () => void | Promise<void>;
    cleanup: () => void | Promise<void>;
  },
): Promise<void> {
  return new Promise<void>((resolve) => {
    let finished = false;
    const finish = async (fn: () => void | Promise<void>) => {
      if (finished) return;
      finished = true;
      clearTimeout(giveUp);
      try { await fn(); } catch { /* báo lỗi hỏng thì thôi */ }
      try { await handlers.cleanup(); } catch { /* ignore */ }
      resolve();
    };
    const giveUp = setTimeout(() => { void finish(handlers.onGiveUp); }, Math.max(0, giveUpMs));
    p.then(
      (v) => { void finish(() => handlers.onDone(v)); },
      (e) => { void finish(() => handlers.onFail(e)); },
    );
  });
}
