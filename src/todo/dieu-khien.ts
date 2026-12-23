/**
 * ĐIỀU KHIỂN TỪ XA QUA TELEGRAM (chat riêng chủ ↔ bot) — dùng được trên điện thoại, không cần máy tính.
 *   /tinhtrang    bot chạy ở đâu, kết nối Zalo còn không, tin gần nhất, lượt quét việc, /hoi đang chờ
 *   /khoidonglai  khởi động lại bot (ngừng ~15 giây; tin trong lúc đó được lấy bù)
 *
 * Chỉ chủ bot, chỉ trong chat riêng. Lệnh /khoidonglai gửi TRƯỚC lúc bot khởi động thì bỏ: Telegram gửi lại
 * lệnh chưa kịp xác nhận sau mỗi lần bot lên, không bỏ thì bot khởi động lại mãi.
 * Bot treo hẳn (không nhận nổi lệnh) thì phải khởi động lại từ ngoài: systemctl restart zalo-tg.
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import type { Context, Telegraf } from 'telegraf';
import { config } from '../config.js';
import { tg } from '../telegram/bot.js';
import { closeCodeName, listenerStatus, type ListenerStatus } from '../zalo/keepalive.js';
import { getHealthState } from '../zalo/health.js';
import { nextRunLabel } from '../hoi/lich.js';
import { requestRestart } from '../utils/restart.js';

const BOOT_AT = Date.now();
/** Ghi lúc nhận /khoidonglai để lần chạy sau biết phải báo "đã lên lại" cho ai. */
const MARK = path.resolve(config.dataDir, 'vua-khoi-dong-lai.json');
const QUEUE_DIR = path.resolve(config.dataDir, 'hoi-hang-doi');

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** "08:17 28/11" theo giờ VN */
export function vnTime(ms: number): string {
  const d = new Date(ms + 7 * 3600_000).toISOString();
  return `${d.slice(11, 16)} ${d.slice(8, 10)}/${d.slice(5, 7)}`;
}

export function duration(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return 'dưới 1 phút';
  if (m < 60) return `${m} phút`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} giờ ${m % 60} phút` : `${Math.floor(h / 24)} ngày ${h % 24} giờ`;
}

function pendingHoi(): number {
  try { return readdirSync(QUEUE_DIR).filter((f) => f.endsWith('.json')).length; } catch { return 0; }
}

export interface StatusInput {
  now: number;
  bootAt: number;
  host: string;
  platform: string;
  listener: ListenerStatus;
  sessionOk: boolean;
  lastScanTs: number | null | undefined;
  pendingHoi: number;
}

/** Nội dung trả lời /tinhtrang (HTML). Hàm thuần — có test. */
export function statusText(i: StatusInput): string {
  const s = i.listener;
  const zalo = s.connected
    ? `🟢 đang nối${s.connectedAt ? ` (từ ${vnTime(s.connectedAt)})` : ''}`
    : s.downSince
      ? `🔴 ĐỨT từ ${vnTime(s.downSince)} (mã ${s.lastCloseCode} — ${closeCodeName(s.lastCloseCode)}), bot đang tự nối lại (đã thử ${s.attempt} lần)`
      : '⚪ chưa nối (bot đang khởi động hoặc chưa đăng nhập Zalo)';
  const lines = [
    `🖥 <b>Bot zalo-tg</b> — máy <code>${esc(i.host)}</code> (${i.platform === 'win32' ? 'PC Windows' : 'VPS Linux'})`,
    `• Chạy liên tục: ${duration(i.now - i.bootAt)} (từ ${vnTime(i.bootAt)})`,
    `• Nghe tin Zalo: ${zalo}`,
  ];
  if (s.connected && s.lastCloseAt) {
    lines.push(`• Lần đứt gần nhất: ${vnTime(s.lastCloseAt)} (mã ${s.lastCloseCode} — ${closeCodeName(s.lastCloseCode)}), đã tự nối lại`);
  }
  lines.push(
    `• Phiên đăng nhập Zalo: ${i.sessionOk ? '🟢 ổn' : '🔴 hỏng — gửi /login để đăng nhập lại'}`,
    `• Tin Zalo gần nhất: ${s.lastMessageAt ? `${vnTime(s.lastMessageAt)} (${duration(i.now - s.lastMessageAt)} trước)` : 'chưa có tin nào từ lúc bot chạy'}`,
    `• Quét việc: gần nhất ${i.lastScanTs ? vnTime(i.lastScanTs) : 'chưa rõ'} · kế tiếp ~${nextRunLabel(i.now)}`,
    `• /hoi đang chờ: ${i.pendingHoi} câu`,
    '',
    'Lệnh: /khoidonglai — khởi động lại bot (ngừng ~15 giây, tin trong lúc đó được lấy bù).',
  );
  return lines.join('\n');
}

export function registerDieuKhien(
  bot: Telegraf,
  isOwner: (ctx: Context) => boolean,
  lastScanTs: () => number | null | undefined,
): void {
  const allowed = (ctx: Context): boolean => ctx.chat?.type === 'private' && isOwner(ctx);

  bot.command('tinhtrang', async (ctx) => {
    if (!allowed(ctx)) return;
    const text = statusText({
      now: Date.now(), bootAt: BOOT_AT, host: os.hostname(), platform: process.platform,
      listener: listenerStatus(), sessionOk: getHealthState() === 'ok',
      lastScanTs: lastScanTs(), pendingHoi: pendingHoi(),
    });
    await ctx.reply(text, { parse_mode: 'HTML' }).catch((err: unknown) => console.warn('[DieuKhien] /tinhtrang lỗi:', err));
  });

  bot.command('khoidonglai', async (ctx) => {
    if (!allowed(ctx)) return;
    if (ctx.message.date * 1000 < BOOT_AT - 2000) {
      console.log('[DieuKhien] Bỏ lệnh /khoidonglai cũ (gửi trước lúc bot khởi động).');
      return;
    }
    if (Date.now() - BOOT_AT < 60_000) {
      await ctx.reply('Bot vừa khởi động chưa đầy 1 phút — chờ chút rồi gửi /tinhtrang.').catch(() => undefined);
      return;
    }
    try { writeFileSync(MARK, JSON.stringify({ chatId: ctx.chat.id, at: Date.now() }), 'utf8'); } catch { /* bỏ qua */ }
    console.log('[DieuKhien] Chủ gửi /khoidonglai.');
    await ctx.reply('♻️ Đang khởi động lại bot… khoảng 20 giây nữa sẽ có tin báo đã lên lại.').catch(() => undefined);
    setTimeout(() => requestRestart('chủ gửi /khoidonglai trên Telegram'), 1500);
  });
}

/** Gọi khi Zalo vừa nối xong: nếu lần khởi động này do /khoidonglai thì báo lại cho chủ. */
export function baoDaLenLai(): void {
  let m: { chatId?: number; at?: number } | null = null;
  try {
    if (!existsSync(MARK)) return;
    m = JSON.parse(readFileSync(MARK, 'utf8')) as { chatId?: number; at?: number };
  } catch { m = null; }
  try { rmSync(MARK, { force: true }); } catch { /* bỏ qua */ }
  if (!m?.chatId || Date.now() - Number(m.at) > 10 * 60_000) return;
  void tg.sendMessage(Number(m.chatId), '✅ Bot đã khởi động lại xong, Zalo đã nối. Gửi /tinhtrang để xem chi tiết.')
    .catch(() => undefined);
}
