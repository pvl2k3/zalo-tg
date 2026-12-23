import type { ThreadType, API as ZcaAPI } from 'zca-js';

// ── Incoming Zalo message ─────────────────────────────────────────────────────

/**
 * Parsed content object for media messages.
 * Zalo sends all media types as TAttachmentContent:
 *   href  = main URL (image / file / video / voice / gif)
 *   thumb = thumbnail URL
 *   title = display name (filename for files, link title for links)
 *   params = JSON string with extra metadata (hd, fileSize, fileExt, duration …)
 */
export interface ZaloMediaContent {
  // common TAttachmentContent fields (used by ALL media types)
  href?:        string;
  thumb?:       string;
  title?:       string;
  description?: string;
  params?:      string;   // JSON string
  action?:      string;
  childnumber?: number;
  type?:        string | number;
  // sticker has a different shape
  id?:          number;
  catId?:       number;
  cateId?:      number;
  // contact card (chat.forward msgType 6)
  contactUid?:  string;
  qrCodeUrl?:   string;
}

/** Zalo message types (value of data.msgType). */
export const ZALO_MSG_TYPES = {
  TEXT:       'webchat',
  PHOTO:      'chat.photo',
  VOICE:      'chat.voice',
  STICKER:    'chat.sticker',
  DOODLE:     'chat.doodle',
  LINK:       'chat.recommended',
  VIDEO:      'chat.video.msg',
  FILE:       'share.file',
  GIF:        'chat.gif',
  LOCATION:   'chat.location.new',
  WEBCONTENT: 'chat.webcontent',
  POLL:       'group.poll',
  // Contact card (shared profile) — Zalo sends as 'chat.forward' with msgType 6
  CONTACT:    'chat.forward',
} as const;

/** A single @mention inside a Zalo group message. */
export interface ZaloTMention {
  uid:  string;  // Zalo UID of the mentioned user
  pos:  number;  // character offset in the message string
  len:  number;  // character length of the @Name span
  type: 0 | 1;  // 0 = individual, 1 = mention-all
}

/** Quote (reply-to) metadata carried on an incoming Zalo message. */
export interface ZaloTQuote {
  ownerId:     string;
  cliMsgId:    number;
  globalMsgId: number;  // server-assigned ID of the quoted message
  cliMsgType:  number;
  ts:          number;
  msg:         string;
  attach:      string;
  fromD:       string;
  ttl:         number;
}

export interface ZaloMessageData {
  content:    string | ZaloMediaContent | Record<string, unknown>;
  msgId:      string;
  cliMsgId?:  string;
  realMsgId?: string;   // server-side canonical ID (matches globalMsgId in TQuote)
  uidFrom:    string;
  dName?:     string;
  idTo:       string;
  ts:         string;
  msgType?:   string;
  ttl?:       number;
  quote?:     ZaloTQuote;
  mentions?:  ZaloTMention[];  // group messages only
  /**
   * Định dạng chữ của tin (màu, cỡ…). zca-js CẦN trường này khi mình quote lại
   * một tin văn bản trong nhóm — nó dùng làm `qmsgAttach`. Thiếu nó, Zalo có
   * thể trả mã 114 và reply bị gửi thành tin thường (mất quote).
   */
  propertyExt?: {
    color:   number;
    size:    number;
    type:    number;
    subType: number;
    ext:     string;
  };
  /**
   * Plain-text notification preview Zalo attaches to some messages.
   * Dùng làm fallback caption cho ảnh khi `description`/`title` rỗng
   * (xem zalo/handler.ts nhánh PHOTO).
   */
  notify?:    string;
}

export interface ZaloMessage {
  type:     ThreadType;
  data:     ZaloMessageData;
  isSelf:   boolean;
  threadId: string;
}

// ── Group info ────────────────────────────────────────────────────────────────

export interface ZaloGridInfo {
  name:         string;
  avt?:         string;
  totalMember?: number;
}

export interface ZaloGroupInfoResponse {
  gridInfoMap: Record<string, ZaloGridInfo>;
}

// ── Zalo API ──────────────────────────────────────────────────────────────────

/**
 * Trước đây `ZaloAPI = any`: gõ sai tên hàm (`api.sendMesage`) hay truyền sai
 * tham số vẫn biên dịch trót lọt, chỉ nổ lúc chạy thật — giữa lúc đang chuyển
 * tin nhắn.
 *
 * Giờ dùng THẲNG type thật của zca-js thay vì tự chép lại chữ ký (tự chép sẽ
 * lệch dần mỗi lần thư viện cập nhật). Ngay khi bật lên, TypeScript đã chỉ ra
 * hai lỗi thật đã âm thầm tồn tại từ lâu:
 *
 *   1. `/joingroup` gọi `getGroupLinkInfo(link)` với một chuỗi, trong khi hàm
 *      cần `{ link }` → luôn ném lỗi → báo "link hết hạn" dù link vẫn tốt.
 *   2. Dữ liệu quote thiếu trường `propertyExt` → Zalo trả mã 114 khi trả lời
 *      một tin văn bản trong nhóm, và reply bị gửi thành tin thường.
 *
 * `& Record<string, any>` để không chặn các hàm zca-js có mà mình chưa dùng tới.
 */

export type ZaloAPI = ZcaAPI & Record<string, any>;

