/**
 * Lỗi do ĐƯỜNG MẠNG giữa máy chủ và Telegram, không phải do nội dung tin.
 *
 * Đo thật: phần lớn tin Zalo không sang được Telegram là vì một lần gửi bị đứt (ECONNRESET).
 * Gửi lại ngay là được, nên ngoài mã 429 thì lỗi mạng cũng phải được gửi lại.
 */
const MA = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);

export function laLoiMang(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; errno?: unknown; type?: unknown; message?: unknown; response?: { error_code?: number } };
  const ma = e.response?.error_code;
  if (ma !== undefined) return ma >= 500 && ma < 600;          // Telegram trục trặc: 502, 504…
  if (MA.has(String(e.code)) || MA.has(String(e.errno))) return true;
  return e.type === 'request-timeout' || /socket hang up|network timeout/i.test(String(e.message ?? ''));
}
