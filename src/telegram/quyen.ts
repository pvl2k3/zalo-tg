/**
 * Quyền ra lệnh cho bot: chỉ người tạo nhóm và quản trị viên của nhóm cầu nối.
 *
 * Bot trên Telegram ai biết tên cũng nhắn riêng được, nên lệnh nào đụng tới phiên Zalo mà nhận trong
 * chat riêng thì phải hỏi Telegram xem người gõ có phải quản trị viên của nhóm không.
 */
export const laQuanTri = (trangThai: string | undefined): boolean =>
  trangThai === 'creator' || trangThai === 'administrator';

/** Hỏi Telegram. Không rõ người gõ, hoặc hỏi bị lỗi, thì coi như KHÔNG có quyền. */
export async function coQuyen(
  hoi: (nhom: number, nguoi: number) => Promise<{ status: string }>,
  nhom: number,
  nguoi: number | undefined,
): Promise<boolean> {
  if (!nguoi) return false;
  try {
    return laQuanTri((await hoi(nhom, nguoi)).status);
  } catch (err) {
    console.warn('[Quyền] Không hỏi được Telegram:', err instanceof Error ? err.message : err);
    return false;
  }
}
