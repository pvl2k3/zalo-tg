import { Telegraf } from 'telegraf';
import https from 'https';
import { config } from '../config.js';
import { tgQueue } from '../utils/tgQueue.js';

// Force IPv4 to avoid ETIMEDOUT on systems where IPv6 is blocked/unreachable
const agent = new https.Agent({ family: 4 });

/**
 * NGUỒN DUY NHẤT của menu lệnh Telegram.
 *
 * Trước đây index.ts gọi setMyCommands với 14 lệnh, rồi syncTelegramCommands()
 * chạy SAU với danh sách 8 lệnh và ghi đè — làm biến mất /addfriend, /addgroup,
 * /joingroup, /leavegroup, /friendrequests khỏi menu. Giờ chỉ còn 1 chỗ.
 */
const BOT_COMMANDS = [
  { command: 'login',               description: 'Đăng nhập Zalo qua QR code' },
  { command: 'search',              description: 'Tìm bạn bè / nhóm Zalo để tạo topic' },
  { command: 'addfriend',           description: 'Tìm & kết bạn Zalo theo số điện thoại' },
  { command: 'addgroup',            description: 'Tạo topic cho nhóm Zalo chưa có topic' },
  { command: 'joingroup',           description: 'Tham gia nhóm Zalo qua link' },
  { command: 'leavegroup',          description: 'Rời nhóm Zalo & đóng topic (dùng trong topic nhóm)' },
  { command: 'friendrequests',      description: 'Xem lời mời kết bạn đã gửi & lời mời vào nhóm' },
  { command: 'topic',               description: 'Quản lý topic: list / info / delete' },
  { command: 'sync_all',            description: 'Sync toàn bộ bạn bè + nhóm Zalo thành topic (chậm, có thể bị rate-limit)' },
  { command: 'sync_cancel',         description: 'Dừng /sync_all đang chạy' },
  { command: 'sync_history',        description: 'Sync ~50 tin cũ gần nhất của mỗi nhóm đã có topic' },
  { command: 'sync_history_cancel', description: 'Dừng /sync_history đang chạy' },
];

/**
 * Menu lệnh trong CHAT RIÊNG với bot (module nhắc việc).
 * Đặt riêng phạm vi all_private_chats để menu của nhóm không hiện các lệnh này.
 */
const PRIVATE_COMMANDS = [
  { command: 'hoi',       description: 'Hỏi trợ lý AI tra toàn bộ tin Zalo: /hoi câu hỏi' },
  { command: 'viec',      description: 'Xem bảng việc cần làm (/viec tatca: cả việc hạn xa)' },
  { command: 'todo',      description: 'Thêm việc: /todo nội dung @hạn (vd @thứ 6)' },
  { command: 'xong',      description: 'Đánh dấu xong: /xong 12' },
  { command: 'hoan',      description: 'Hoãn: /hoan 12 (sang mai) · /hoan 12 thứ 6' },
  { command: 'nhacviec',  description: 'Đăng ký nhận bảng nhắc việc vào chat này' },
  { command: 'tinhtrang',   description: 'Xem bot còn chạy không, Zalo còn nối không' },
  { command: 'khoidonglai', description: 'Khởi động lại bot (ngừng ~15 giây)' },
  { command: 'login',     description: 'Đăng nhập Zalo qua QR code' },
];

/** Singleton Telegraf bot instance shared across the app. */
export const tgBot = new Telegraf(config.telegram.token, {
  telegram: { agent },
});

/**
 * Telegram API đã bọc hàng đợi chống rate-limit.
 *
 * MỌI lệnh gọi API Telegram nên đi qua đây để 429 được tự retry thay vì làm
 * rớt tin. Trước đây chỉ zalo/handler.ts có proxy này; toàn bộ chiều TG→Zalo
 * (báo lỗi, /search, /sync_all, /sync_history, poll) gọi thẳng và không hề
 * retry khi dính 429.
 */
export const tg = new Proxy(tgBot.telegram, {
  get(target, prop) {
    const orig = (target as unknown as Record<string | symbol, unknown>)[prop];
    if (typeof orig !== 'function') return orig;
    return (...args: unknown[]) =>
      tgQueue(() => (orig as (...a: unknown[]) => Promise<unknown>).apply(target, args));
  },
}) as typeof tgBot.telegram;

export async function syncTelegramCommands(): Promise<void> {
  await tg.setMyCommands(BOT_COMMANDS);
  await tg.setMyCommands(PRIVATE_COMMANDS, { scope: { type: 'all_private_chats' } });
}
