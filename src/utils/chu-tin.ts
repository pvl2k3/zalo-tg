/**
 * Phần chữ của một tin Zalo loại `webchat`.
 *
 * Tin chữ thường có `content` là chuỗi. Tin có CHỮ ĐẬM / MÀU / GẠCH ĐẦU DÒNG (action "rtf")
 * thì `content` là một đối tượng, chữ nằm ở `title`. Nếu chỉ nhận chuỗi thì
 * các tin này mất lặng lẽ: có trên Zalo mà không có trên Telegram.
 *
 * action "msginfo.*" là dòng báo của Zalo ("A đã ghim tin nhắn…", "Bạn vừa kết bạn với…"),
 * không phải tin ai nhắn → trả về rỗng, không đưa lên Telegram, giống từ trước tới nay.
 */
export function chuTin(content: unknown): string {
  if (typeof content === 'string') return content;
  if (typeof content !== 'object' || content === null) return '';
  const c = content as Record<string, unknown>;
  if (typeof c.action === 'string' && c.action.startsWith('msginfo.')) return '';
  for (const v of [c.title, c.description, c.href]) if (typeof v === 'string' && v.trim()) return v;
  return '';
}
