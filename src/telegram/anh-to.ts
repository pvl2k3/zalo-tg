/**
 * Gửi ảnh vào Telegram, ảnh nào Telegram không nhận ở dạng "ảnh" thì gửi ở dạng tệp.
 *
 * Bot API chỉ nhận dạng ảnh tới 10 MB, tổng hai cạnh tới 10000 điểm và không quá dài hẹp
 * (https://core.telegram.org/bots/api#sendphoto). Trước đây ảnh chụp màn hình dài và ảnh gốc lớn
 * bị trả PHOTO_INVALID_DIMENSIONS rồi mất, chỉ còn dòng "ảnh không chuyển được".
 */
import { open, stat } from 'node:fs/promises';

/** Cỡ lớn nhất Telegram nhận ở dạng ảnh */
export const ANH_TO_NHAT = 10 * 1024 * 1024;

/** Telegram chê cỡ hoặc kiểu ảnh, gửi dạng tệp thì được. Lỗi mạng, 429, topic bị xoá không thuộc loại này. */
export function khongNhanDangAnh(err: unknown): boolean {
  const s = err instanceof Error ? err.message : String(err);
  return /PHOTO_INVALID_DIMENSIONS|PHOTO_SAVE_FILE_INVALID|PHOTO_EXT_INVALID|IMAGE_PROCESS_FAILED|too big for a photo/i.test(s);
}

export const quaTo = async (duong: string): Promise<boolean> => (await stat(duong)).size > ANH_TO_NHAT;

/** Đuôi tệp theo nội dung thật: link ảnh của Zalo luôn ghi .jpg kể cả khi là PNG */
async function tenAnh(duong: string): Promise<string> {
  const f = await open(duong, 'r');
  try {
    const { buffer } = await f.read(Buffer.alloc(12), 0, 12, 0);
    if (buffer.readUInt32BE(0) === 0x89504e47) return 'anh.png';
    if (buffer.toString('latin1', 8, 12) === 'WEBP') return 'anh.webp';
    return 'anh.jpg';
  } finally { await f.close(); }
}

/** tg: đối tượng có sendPhoto và sendDocument như Telegraf */
export async function guiAnhTele(tg: any, nhom: number | string, duong: string, them: Record<string, unknown>): Promise<{ message_id: number }> {
  if (!await quaTo(duong)) {
    try { return await tg.sendPhoto(nhom, { source: duong }, them); }
    catch (err) { if (!khongNhanDangAnh(err)) throw err; }
  }
  return tg.sendDocument(nhom, { source: duong, filename: await tenAnh(duong) }, them);
}
