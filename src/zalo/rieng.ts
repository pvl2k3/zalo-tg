/**
 * Những việc Zalo Web làm được mà thư viện zca-js chưa có: danh sách chặn, ghim tin, cài đặt nhóm, xoá bảng tin.
 *
 * Bản TypeScript của lib/rieng.mjs trong app "Một mối": sửa bên này thì sửa cả bên kia.
 * Đường gọi và tên tham số lấy từ mã Zalo Web ngày 22/12/2026. Chỉ chạy khi app gọi qua cổng (zalo/cong-app.ts).
 */
import type { ZaloAPI } from './types.js';
import { batDauAnh, guiAnh, hoiGoi, mucAnh } from './rieng-anh.js';
import { guiTepLon, mucTep, thoiTep } from './rieng-tep.js';

type DungThamSo = (may: string, p: any) => Record<string, unknown>;
const J = JSON.stringify;

/** tên việc → [cách gọi, máy chủ, đường, dựng tham số từ mã máy và yêu cầu]. Cách gọi URL: gửi POST mà tham số nằm trên địa chỉ. */
export const VIEC_RIENG: Record<string, [('GET' | 'POST' | 'URL'), string, string | ((p: any) => string), DungThamSo]> = {
  mmKinNhan:    ['POST', 'chat_e2e', '/api/e2ee/pc/t/message/delivered', (m, p) => ({ msgInfos: J({ seen: 0, data: p.ds }) })],
  mmGid:        ['GET',  'profile', '/api/gid/decrypt', (m, p) => ({ globalUids: J(p.ds) })],
  mmChan:       ['GET',  'friend', '/api/friend/blocklistv2', (m, p) => ({ page: p.trang || 1, count: 50, avatar: 75 })],
  mmBoGoiY:     ['POST', 'friend', '/api/friend/recommendsv2/remove', (m, p) => ({ uid: p.uid, src: p.src, type: p.type })],
  mmDsGhim:     ['GET',  'group_board', '/api/board/pin/list', (m, p) => ({ groupId: p.id, boardVersion: 0, imei: m })],
  mmGhimMoi:    ['POST', 'group_board', '/api/board/topic/createv2', (m, p) => ({ grid: p.id, type: 2, color: -16777216, emoji: '', startTime: -1, duration: -1, params: J(p.tin), repeat: 0, src: -1, imei: m, pinAct: 1 })],
  mmGhimLai:    ['GET',  'group_board', '/api/board/pinv2', (m, p) => ({ grid: p.id, topicId: p.muc, type: p.loai })],
  mmBoGhim:     ['GET',  'group_board', '/api/board/multi_unpin', (m, p) => ({ grid: p.id, topics: [{ topicId: p.muc, topicType: p.loai }], boardVersion: p.ver })],
  mmXoaMuc:     ['POST', 'group_board', '/api/board/topic/remove', (m, p) => ({ grid: p.id, topicId: p.muc, imei: m })],
  mmCaiNhom:    ['GET',  'group', '/api/group/setting/update', (m, p) => ({ ...p.dat, blocked_members: [], grid: p.id, imei: m })],
  mmGhimRieng:  ['GET',  'friend_board', '/api/friendboard/create', (m, p) => ({ conversationId: p.id, topic: { color: -16777216, duration: -1, emoji: '', params: J(p.tin), repeat: 0, startTime: -1, type: 2, src: -1, pinAct: 1 }, version: 0, lang: 'vi' })],
  mmBoGhimRieng: ['GET', 'friend_board', '/api/friendboard/multi_unpin', (m, p) => ({ conversationId: p.id, topics: [{ topicId: p.muc, topicType: p.loai }], version: p.ver, lang: 'vi' })],
  // Các bộ nhãn dán tài khoản đang có, chỉ đọc
  mmDanToi:     ['GET',  'sticker', '/api/message/sticker/personalized/list', (m) => ({ imei: m })],
  // Ảnh động: tìm, danh sách đang được dùng nhiều, gửi
  mmTimGif:     ['GET',  'sticker', '/api/message/giphy/search', (m, p) => ({ keyword: p.q, offset: p.tu || 0, limit: p.n || 20 })],
  mmDsGif:      ['GET',  'sticker', '/api/message/giphy/trending', (m, p) => ({ offset: p.tu || 0, limit: p.n || 20, imei: m })],
  mmGuiGif:     ['URL',  'file', (p) => `/api/${p.nhom ? 'group' : 'message'}/gif`, (m, p) => ({ thumb: p.nho, width: p.w, height: p.h, msg: '', type: 0, href: p.url, contentId: p.gif, src: -1, clientId: String(Date.now()), ttl: 0, ...(p.nhom ? { grid: p.id, visibility: 0 } : { toid: p.id }) })],
};

/** Gắn các việc trên vào một đường nối của zca-js. Thư viện lo mã hoá, cookie và đọc lỗi. */
export function themRieng(api: ZaloAPI): void {
  const a = api as any;
  if (typeof a?.custom !== 'function') return;
  // số của ô Cloud của tôi
  if (typeof a.mmToi !== 'function') a.custom('mmToi', async ({ ctx }: any) => String(ctx.loginInfo?.send2me_id || ''));
  if (typeof a.mmMucTep !== 'function') a.custom('mmMucTep', async ({ ctx }: any) => mucTep(ctx));
  if (typeof a.mmTepLon !== 'function') a.custom('mmTepLon', ({ ctx, utils, props }: any) => guiTepLon(a, ctx, utils, props));
  if (typeof a.mmThoiTep !== 'function') a.custom('mmThoiTep', async ({ props }: any) => thoiTep(props?.ma));
  if (typeof a.mmGuiAnh !== 'function') {
    batDauAnh(a);
    a.custom('mmMucAnh', async ({ ctx, utils }: any) => { await hoiGoi(a, ctx, utils); return mucAnh(a, ctx); });
    a.custom('mmGuiAnh', ({ ctx, utils, props }: any) => guiAnh(a, ctx, utils, props));
  }
  for (const [ten, [kieu, may, duong, dung]] of Object.entries(VIEC_RIENG)) {
    if (typeof a[ten] === 'function') continue;
    a.custom(ten, async ({ ctx, utils, props }: any) => {
      const goc = a.zpwServiceMap?.[may]?.[0];
      if (!goc) throw new Error('Zalo không cho nick này dùng chức năng này');
      const params = utils.encodeAES(J(dung(ctx.imei, props || {})));
      if (!params) throw new Error('Không mã hoá được yêu cầu');
      const url = goc + (typeof duong === 'function' ? duong(props || {}) : duong);
      return utils.resolve(kieu !== 'POST'
        ? await utils.request(utils.makeURL(url, { params }), { method: kieu === 'GET' ? 'GET' : 'POST' })
        : await utils.request(utils.makeURL(url), { method: 'POST', body: new URLSearchParams({ params }) }));
    });
  }
}
