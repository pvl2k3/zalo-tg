/**
 * Kiểm tra msgId của Zalo có dùng làm khoá được không.
 *
 * Đặt riêng ra một file nhỏ vì CẢ store.ts LẪN msgdb.ts đều cần — nếu để trong
 * store.ts thì msgdb.ts phải import ngược lại store.ts và tạo vòng lặp import.
 *
 * Vì sao phải lọc: Zalo trả `msgId = "0"` cho rất nhiều loại tin. Nếu dùng làm khoá thì mọi tin "0"
 * cùng trỏ về một tin Telegram → reply sai tin, và /sync_history bỏ sót tin.
 */
export function isValidZaloMsgId(id: unknown): id is string {
  if (typeof id === 'number') return Number.isFinite(id) && id > 0;
  if (typeof id !== 'string') return false;
  const s = id.trim();
  return s.length > 0 && s !== '0' && s !== '-1' && /^\d+$/.test(s);
}
