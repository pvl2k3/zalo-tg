/**
 * Cổng cho app "Một mối" thao tác trên nick Zalo của bot.
 *
 * Vì sao cần: Zalo chỉ cho mỗi nick MỘT phiên Web. App mà tự đăng nhập nick này thì bot bị đá ra, nên app phải nhờ bot
 * làm hộ những việc người dùng bấm trong app (gửi tin, ghim, rời nhóm, xoá hội thoại…). 
 *
 * An toàn:
 *  - Chỉ là một unix socket trong thư mục data/, quyền 600: không mở cổng mạng, chỉ đúng user chạy bot nối được.
 *  - Chỉ nhận các việc có trong danh sách VIEC. Không có đăng xuất, lấy cookie hay chạy lệnh tuỳ ý.
 *  - Bot KHÔNG tự làm gì ở đây, chỉ làm khi app gửi yêu cầu. Cổng hỏng thì phần chuyển tin vẫn chạy như cũ.
 *
 * Giao thức: mỗi dòng một JSON.
 *   bot → app khi vừa nối:  {chao:1, uid, viec:[…], ok}
 *   app → bot:              {id, m:'tên việc', a:[tham số]}
 *   bot → app:              {id, ok:1, v} hoặc {id, e:'lỗi', code}
 *   bot → app khi có chuyện: {k:'message'|'typing'|…, d:[…]}, {k:'noi', ok} và {k:'mm_ong'} (có dòng mới trong data/ong.jsonl)
 */
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { ZaloAPI } from './types.js';
import { datOng, ngheOng, themOng } from './ong.js';
import { themRieng, VIEC_RIENG } from './rieng.js';

export const VIEC: ReadonlySet<string> = new Set([
  // đọc
  'fetchAccountInfo', 'findUser', 'findUserByUsername', 'getAllFriends', 'getAllGroups', 'getArchivedChatList', 'getAutoDeleteChat',
  'getFriendBoardList', 'getFriendRecommendations', 'getFriendRequestStatus', 'getGroupBlockedMember', 'getGroupChatHistory', 'getGroupInfo',
  'getGroupInviteBoxList', 'getGroupLinkDetail', 'getGroupLinkInfo', 'getHiddenConversations', 'getLabels', 'getListBoard', 'getListReminder',
  'getMute', 'getPendingGroupMembers', 'getPinConversations', 'getPollDetail', 'getQR', 'getQuickMessageList', 'getSentFriendRequest',
  'getSettings', 'getUnreadMark', 'getUserInfo', 'lastOnline', 'searchSticker',
  'getAliasList', 'getRelatedFriendGroup', 'getStickerCategoryInfo',   // tên gợi nhớ, nhóm chung với một người, thông tin một bộ nhãn dán
  'getFullAvatar',   // ảnh đại diện bản gốc, để xem to, tải về
  // tin nhắn
  'sendMessage', 'sendSticker', 'sendCard', 'sendBankCard', 'sendVoice', 'sendVideo', 'uploadAttachment', 'addReaction', 'undo', 'deleteMessage', 'sendSeenEvent',
  // cuộc trò chuyện
  'setPinnedConversations', 'setMute', 'updateArchivedChatList', 'addUnreadMark', 'removeUnreadMark', 'setHiddenConversations',
  'updateHiddenConversPin', 'deleteChat', 'sendReport', 'updateAutoDeleteChat', 'updateLabels',
  // nhóm
  'createGroup', 'addUserToGroup', 'removeUserFromGroup', 'inviteUserToGroups', 'changeGroupName', 'changeGroupAvatar', 'changeGroupOwner',
  'addGroupDeputy', 'removeGroupDeputy', 'addGroupBlockedMember', 'removeGroupBlockedMember', 'enableGroupLink', 'disableGroupLink',
  'joinGroupLink', 'joinGroupInviteBox', 'deleteGroupInviteBox', 'reviewPendingMemberRequest', 'leaveGroup', 'disperseGroup', 'upgradeGroupToCommunity',
  'createNote', 'editNote', 'createPoll', 'votePoll', 'addPollOptions', 'lockPoll', 'sharePoll', 'createReminder', 'editReminder', 'removeReminder',
  // danh bạ, hồ sơ
  'sendFriendRequest', 'acceptFriendRequest', 'rejectFriendRequest', 'undoFriendRequest', 'removeFriend', 'blockUser', 'unblockUser',
  'changeFriendAlias', 'updateProfile', 'updateProfileBio', 'changeAccountAvatar', 'updateSettings',
  // tệp lớn: xem mức của nick, gửi từng khúc, huỷ giữa chừng
  'mmMucTep', 'mmTepLon', 'mmThoiTep', 'mmMucAnh', 'mmGuiAnh',
  // tin mã hoá đầu cuối và tin cũ từ điện thoại: bot chỉ chuyển khung, xem ong.ts
  'mmOngGui', 'mmOngTin',
  'mmToi', ...Object.keys(VIEC_RIENG),
]);

/** Chuyện xảy ra trên Zalo được báo sang app */
const SU_KIEN = ['message', 'typing', 'delivered_messages', 'seen_messages', 'reaction', 'undo', 'group_event', 'friend_event', 'mm_tep'] as const;

const DONG_LON_NHAT = 4 * 1024 * 1024;   // một yêu cầu dài hơn mức này là hỏng → cắt
const SONG_SONG     = 6;                 // số việc chạy cùng lúc, còn lại xếp hàng
const HANG_DAI_NHAT = 200;
const KHACH_NHIEU_NHAT = 4;
const QUA_LAU_MS    = 6 * 60_000;        // quá mức này coi như không trả lời, nhả chỗ cho việc sau
const TEP_LON_MS    = 6 * 60 * 60_000;   // gửi tệp 1 GB thì lâu; từng khúc đã có hạn riêng trong rieng-tep.ts

let server: net.Server | null = null;
let duongDan = '';
let api: ZaloAPI | null = null;
let dangNoi = false;
let dangChay = 0;
const khach = new Set<net.Socket>();
const hang: Array<() => void> = [];

function gui(s: net.Socket, o: unknown): void {
  if (s.destroyed) return;
  try { s.write(`${JSON.stringify(o)}\n`); } catch (err) { console.warn('[App] Không gửi được sang app:', err); }
}
const baoHet = (o: unknown): void => { for (const s of khach) gui(s, o); };

function loiChao(): Record<string, unknown> {
  const a = api as any;
  let uid = '';
  try { uid = String(a?.getOwnId?.() ?? ''); } catch { /* chưa đăng nhập */ }
  return { chao: 1, uid, viec: a ? [...VIEC].filter((v) => typeof a[v] === 'function') : [], ok: Boolean(a) && dangNoi };
}

/** Bỏ bớt phần app không cần trong tin nhắn (app đọc nội dung tin từ kho của bot, ở đây chỉ cần mã gốc) */
function gon(k: string, d: any): unknown {
  if (k !== 'message') return d;
  const x = d?.data ?? {};
  return {
    type: d?.type, threadId: d?.threadId, isSelf: d?.isSelf,
    data: {
      msgId: x.msgId, realMsgId: x.realMsgId, cliMsgId: x.cliMsgId, uidFrom: x.uidFrom, ts: x.ts,
      msgType: x.msgType, content: x.content, ttl: x.ttl, propertyExt: x.propertyExt,
    },
  };
}

async function lam(s: net.Socket, dong: string): Promise<void> {
  let y: any;
  try { y = JSON.parse(dong); } catch { return; }
  const id = y?.id;
  const m = String(y?.m ?? '');
  const a = api as any;
  if (id === undefined) return;
  if (!VIEC.has(m)) { gui(s, { id, e: 'Bot không nhận việc này' }); return; }
  if (!a) { gui(s, { id, e: 'Bot chưa đăng nhập Zalo' }); return; }
  if (typeof a[m] !== 'function') { gui(s, { id, e: 'Zalo 1 chưa có chức năng này' }); return; }
  // Việc thay đổi gì đó thì ghi lại tên việc trong log (không ghi nội dung) để sau này còn tra được
  const doc = /^(get|find|fetch|last|search|mmDs|mmChan|mmToi|mmMucTep|mmMucAnh|mmTimGif|mmDanToi|mmOng|mmKin|mmGid)/.test(m) || m === 'sendSeenEvent';
  let hen: ReturnType<typeof setTimeout> | undefined;
  try {
    const v = await Promise.race([
      Promise.resolve(a[m](...(Array.isArray(y.a) ? y.a : []))),
      new Promise((_, ko) => { hen = setTimeout(() => ko(new Error('Zalo không trả lời')), m === 'mmTepLon' ? TEP_LON_MS : QUA_LAU_MS); hen.unref?.(); }),
    ]);
    if (!doc) console.log(`[App] ${m}: xong`);
    gui(s, { id, ok: 1, v });
  } catch (err: any) {
    console.warn(`[App] ${m}: ${String(err?.message ?? err).slice(0, 200)}${err?.code !== undefined ? ` (mã ${err.code})` : ''}`);
    gui(s, { id, e: String(err?.message ?? err).slice(0, 500), code: err?.code });
  } finally { clearTimeout(hen); }
}

function xep(s: net.Socket, dong: string): void {
  const chay = (): void => {
    dangChay++;
    void lam(s, dong).catch((err: unknown) => console.warn('[App] Lỗi không ngờ:', err)).finally(() => { dangChay--; hang.shift()?.(); });
  };
  if (dangChay < SONG_SONG) { chay(); return; }
  if (hang.length >= HANG_DAI_NHAT) {
    let id: unknown; try { id = JSON.parse(dong)?.id; } catch { return; }
    gui(s, { id, e: 'Bot đang bận, thử lại sau' }); return;
  }
  hang.push(chay);
}

function nhanKhach(s: net.Socket): void {
  if (khach.size >= KHACH_NHIEU_NHAT) { s.destroy(); return; }
  khach.add(s);
  let du = '';
  s.setEncoding('utf8');
  s.on('error', () => undefined);
  s.on('close', () => { khach.delete(s); });
  s.on('data', (b: string) => {
    du += b;
    let i: number;
    while ((i = du.indexOf('\n')) >= 0) { const dong = du.slice(0, i); du = du.slice(i + 1); if (dong.trim()) xep(s, dong); }
    if (du.length > DONG_LON_NHAT) { console.warn('[App] Yêu cầu quá dài, cắt kết nối'); s.destroy(); }
  });
  gui(s, loiChao());
}

/** Mở cổng. Lỗi thì chỉ ghi log: bot vẫn phải chuyển tin bình thường dù không có cổng. */
export async function moCongApp(duong: string): Promise<boolean> {
  datOng(path.dirname(duong));
  if (server) return true;
  if (process.platform === 'win32') return false;
  try { if (lstatSync(duong).isSocket()) unlinkSync(duong); } catch { /* chưa có */ }
  const sv = net.createServer(nhanKhach);
  return new Promise((xong) => {
    sv.once('error', (err) => { console.warn('[App] Không mở được cổng cho app:', err.message); server = null; xong(false); });
    // Che quyền ngay lúc tạo để không có khoảnh khắc nào user khác nối vào được
    const cu = process.umask(0o177);
    try {
      sv.listen(duong, () => {
        try { chmodSync(duong, 0o600); } catch { /* umask đã lo */ }
        sv.on('error', (err) => console.warn('[App] Cổng lỗi:', err.message));
        console.log('[App] Cổng cho app Một mối đã mở ✓');
        xong(true);
      });
    } finally { process.umask(cu); }
    server = sv; duongDan = duong;
  });
}

/** Gọi mỗi lần bot có đường nối Zalo mới (lúc khởi động và sau /login), TRƯỚC listener.start() */
export function ganApi(moi: ZaloAPI): void {
  if (api === moi) return;
  api = moi; dangNoi = false;
  themRieng(moi);
  try { themOng(moi); ngheOng(moi, () => { if (api === moi) baoHet({ k: 'mm_ong' }); }); } catch (err) { console.warn('[App] Không mở được đường ống:', err); }
  const l = moi.listener as any;
  for (const k of SU_KIEN) l.on(k, (d: unknown) => { if (api === moi && khach.size) baoHet({ k, d: [gon(k, d)] }); });
  l.on('connected', () => { if (api !== moi) return; dangNoi = true; baoHet({ k: 'noi', ok: true }); });
  for (const k of ['closed', 'disconnected']) l.on(k, () => { if (api !== moi || !dangNoi) return; dangNoi = false; baoHet({ k: 'noi', ok: false }); });
  baoHet(loiChao());
}

export function dongCongApp(): void {
  api = null; dangNoi = false; hang.length = 0;
  for (const s of khach) s.destroy();
  khach.clear();
  server?.close(); server = null;
  if (duongDan) { try { unlinkSync(duongDan); } catch { /* đã xoá */ } duongDan = ''; }
}
