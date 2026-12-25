/**
 * GỬI BÙ LÊN TELEGRAM NHỮNG TIN CHỮ ĐÃ NHẬN TỪ ZALO MÀ CHƯA LÊN ĐƯỢC
 *
 * Mỗi tin Zalo tới đều được ghi vào todo-inbound.jsonl TRƯỚC khi chuyển (giữ 7 ngày). Tin nào lên
 * Telegram xong thì có mã trong messages.db. Cứ vài phút so hai bên: tin chữ nào có ở bên này mà
 * không có ở bên kia thì gửi bù, không kêu chuông, kèm giờ thật bên Zalo.
 *
 * Chỉ làm với tin chữ (webchat): đủ nội dung để dựng lại. Cuộc chưa có topic hoặc topic đã bị xoá
 * thì bỏ qua như đường tin sống.
 */
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { config } from '../config.js';
import { msgStore, selfInfo, store } from '../store.js';
import type { ZaloQuoteData } from '../store.js';
import { escapeHtml, formatGroupMsgHtml, truncate } from '../utils/format.js';
import { chuTin } from '../utils/chu-tin.js';
import type { BackfillRecord } from '../todo/backfill.js';

/** Tin mới nhận chưa tới ngần này thì chưa vội, đường tin sống còn đang làm */
const DOI_MS = 5 * 60_000;
const NHIP_MS = 5 * 60_000;
const NGHI_MS = 1_200;
const TOI_DA_LAN = 5;

type Gui = (chatId: number | string, text: string, extra: Record<string, unknown>) => Promise<{ message_id: number }>;

/** Báo lỗi gửi vào một topic; trả về true khi topic đó đã bị xoá trên Telegram */
type BaoLoi = (err: unknown, topicId: number) => boolean;

const lan = new Map<string, number>();
/** Tin mà zalo/handler.ts đang chuyển dở (kể cả đang chờ gửi lại vì đứt mạng) → đừng gửi chen vào thành hai lần */
const dangChuyen = new Set<string>();
export function vaoTin(msgId: string): void { dangChuyen.add(msgId); }
export function raTin(msgId: string): void { dangChuyen.delete(msgId); }
const thuHoi = new Set<string>();
/** Tin đã bị thu hồi bên Zalo trước khi lên Telegram thì thôi, không gửi bù nữa */
export function daThuHoi(msgId: string): void { if (thuHoi.size > 5000) thuHoi.clear(); thuHoi.add(msgId); }

/** Những tin chữ còn thiếu trên Telegram, cũ trước */
export function tinThieu(dong: string[], nay = Date.now()): BackfillRecord[] {
  const ra = new Map<string, BackfillRecord>();
  for (const l of dong) {
    if (!l.includes('"webchat"')) continue;
    let r: BackfillRecord;
    try { r = JSON.parse(l) as BackfillRecord; } catch { continue; }
    if (r.msgType !== 'webchat' || !r.msgId || ra.has(r.msgId) || nay - r.savedAt < DOI_MS) continue;
    if (thuHoi.has(r.msgId) || dangChuyen.has(r.msgId) || (lan.get(r.msgId) ?? 0) >= TOI_DA_LAN || !chuTin(r.content).trim()) continue;
    const topic = store.getTopicByZalo(r.zaloId, r.type);
    if (topic === undefined || store.isDead(topic) || msgStore.getTgMsgId(r.msgId) !== undefined) continue;
    ra.set(r.msgId, r);
  }
  return [...ra.values()].sort((a, b) => a.ts - b.ts);
}

const gio = (ts: number): string => new Date(ts + 7 * 3600_000).toISOString().replace(/^\d+-(\d\d)-(\d\d)T(\d\d:\d\d).*$/, '$3 ngày $2/$1');

/** Gửi bù một lượt. Trả về số tin đã gửi được. */
export async function guiBu(gui: Gui, { nay = Date.now(), nghi = NGHI_MS, baoLoi }: { nay?: number; nghi?: number; baoLoi?: BaoLoi } = {}): Promise<number> {
  const f = path.resolve(config.dataDir, 'todo-inbound.jsonl');
  if (!existsSync(f)) return 0;
  let n = 0;
  for (const r of tinThieu(readFileSync(f, 'utf8').split('\n'), nay)) {
    const topic = store.getTopicByZalo(r.zaloId, r.type);
    if (topic === undefined || store.isDead(topic) || dangChuyen.has(r.msgId) || msgStore.getTgMsgId(r.msgId) !== undefined) continue;
    lan.set(r.msgId, (lan.get(r.msgId) ?? 0) + 1);
    const ten = r.isSelf ? (selfInfo.getName() ?? r.dName ?? r.uidFrom) : (r.dName ?? r.uidFrom);
    try {
      const sent = await gui(config.telegram.groupId, formatGroupMsgHtml(ten, `${escapeHtml(truncate(chuTin(r.content), 3800))}\n<i>Gửi bù, trên Zalo lúc ${gio(r.ts)}</i>`),
        { message_thread_id: topic, parse_mode: 'HTML', disable_notification: true });
      const goc: ZaloQuoteData = { msgId: r.msgId, cliMsgId: '', uidFrom: r.uidFrom, ts: String(r.ts), msgType: r.msgType, content: r.content as string | Record<string, unknown>, ttl: 0, propertyExt: undefined, zaloId: r.zaloId, threadType: r.type };
      msgStore.save(sent.message_id, [r.msgId], goc);
      n++;
    } catch (err) { if (!baoLoi?.(err, topic)) console.warn(`[Gửi bù] tin ${r.msgId} chưa lên được Telegram:`, String((err as Error)?.message ?? err).slice(0, 160)); }
    if (nghi) await new Promise((ok) => setTimeout(ok, nghi));
  }
  if (n) console.log(`[Gửi bù] đưa ${n} tin chữ bị sót lên Telegram`);
  return n;
}

let hen: ReturnType<typeof setInterval> | null = null;
let dang = false;
export function batGuiBu(gui: Gui, baoLoi: BaoLoi): void {
  if (hen) return;
  const chay = (): void => { if (dang) return; dang = true; void guiBu(gui, { baoLoi }).catch((err: unknown) => console.warn('[Gửi bù] lỗi:', err)).finally(() => { dang = false; }); };
  setTimeout(chay, 90_000).unref?.();
  hen = setInterval(chay, NHIP_MS);
  hen.unref?.();
}
