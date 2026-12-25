import { ThreadType } from 'zca-js';
import { readFileSync, statSync } from 'fs';
import path from 'path';
import QRCode from 'qrcode';

import type { ZaloAPI, ZaloMessage, ZaloMediaContent, ZaloGroupInfoResponse } from './types.js';
import { ZALO_MSG_TYPES } from './types.js';
import { followName, safeDmName, scheduleTopicRepair } from './topic-names.js';
import { store } from '../store.js';
import { tg } from '../telegram/bot.js';
import {
  isBigFileUploadEnabled, uploadBigFile,
  isStorageRelayEnabled, uploadToStorage, deleteFromStorage,
} from '../telegram/mtproto.js';
import { config } from '../config.js';
import { downloadToTemp, cleanTemp } from '../utils/media.js';
import { guiAnhTele, khongNhanDangAnh, quaTo } from '../telegram/anh-to.js';
import { captureMedia } from '../todo/media.js';
import { recordInbound } from '../todo/backfill.js';
import {
  applyMentionsHtml, formatGroupMsgHtml, groupCaption, mediaCaptionHtml,
  topicName, truncate, escapeHtml, linkHtml, chunk, humanSize,
  TG_MEDIA_GROUP_MAX, TG_UPLOAD_MAX,
} from '../utils/format.js';
import { chuTin } from '../utils/chu-tin.js';
import { daThuHoi, raTin, vaoTin } from './gui-bu.js';
import { msgStore, userCache, pollStore, sentMsgStore, zaloAlbumStore, selfInfo, echoSeenStore, type ZaloQuoteData, type ZaloAlbumFlushBuf } from '../store.js';

// ── Bank card HTML parser ────────────────────────────────────────────────────
interface BankCardInfo {
  bankName: string;
  accountNumber: string;
  holderName?: string;
  vietqr: string;
}

function parseBankCardHtml(html: string): BankCardInfo | null {
  const ptags = [...html.matchAll(/<p[^>]*>([^<]+)<\/p>/g)]
    .map(m => m[1].trim()).filter(t => t.length > 0);

  const normalised = html.replace(/&amp;/g, '&');
  const contentMatch = normalised.match(/content=([^&"< ]+)/);
  if (!contentMatch) return null;
  const vietqr = decodeURIComponent(contentMatch[1]);

  // p-tag order from Zalo HTML: [BIN, BankName, AccountNumber, HolderName?, ...]
  const numericTags = ptags.filter(t => /^\d+$/.test(t));
  const textTags    = ptags.filter(t => !/^\d+$/.test(t));

  const accountNumber = numericTags.find(t => t.length !== 6) ?? numericTags[1] ?? numericTags[0] ?? '';
  const bankName      = textTags[0] ?? '';
  const holderName    = textTags[1]?.trim() || undefined;

  if (!vietqr) return null;
  return { bankName, accountNumber, holderName, vietqr };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// GỬI FILE LÊN TELEGRAM BẰNG ĐƯỜNG DẪN, KHÔNG BẰNG LUỒNG ĐỌC (createReadStream).
//
// Telegram trả 429 → hàng đợi
// tgQueue gửi lại ĐÚNG lời gọi cũ. Nếu lời gọi mang theo một luồng đọc thì lần
// gửi lại luồng đó đã đọc cạn → Telegram nhận file rỗng → "400: file must be
// non-empty" → ảnh/file mất. Truyền ĐƯỜNG DẪN (chuỗi) thì telegraf tự mở luồng
// mới ở mỗi lần gửi, nên gửi lại bao nhiêu lần cũng đủ nội dung.
// => Trong file này: luôn viết { source: localPath }, đừng dùng createReadStream.

// ── Topic đã bị xoá trên Telegram ────────────────────────────────────────────
// Topic bị xoá tay trên Telegram mà bot vẫn cố gửi vào đó thì tin nào cũng lỗi
// "message thread not found", làm đầy log và tốn lượt gọi Telegram. Bot không được Telegram báo khi topic bị xoá, nên chỉ biết qua lỗi này.
//
// Cách xử lý: gặp lỗi đó 2 LẦN cho cùng một topic → đánh dấu topic "đã chết"
// (lưu vào topics.json) và NGỪNG chuyển tin của hội thoại Zalo đó. KHÔNG tự tạo
// lại topic — người dùng đã chủ động xoá thì không được tự ý dựng lại.
// Muốn nhận lại: gõ /search <tên> trong nhóm rồi bấm tạo topic (tạo mapping mới).
const _threadNotFoundStrikes = new Map<number, number>();
const DEAD_TOPIC_STRIKES = 2;

export function isThreadNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /message thread not found/i.test(msg);
}

/** Chat riêng chủ ↔ bot (đăng ký bằng /nhacviec) — nơi báo tin chỉ chủ cần biết. */
function readOwnerChatId(): number | undefined {
  try {
    const raw = JSON.parse(readFileSync(path.resolve(config.dataDir, 'todos.json'), 'utf8')) as { ownerChatId?: unknown };
    return typeof raw.ownerChatId === 'number' ? raw.ownerChatId : undefined;
  } catch { return undefined; }
}

/**
 * Gọi khi một lệnh gửi vào topic bị lỗi. Trả true nếu đó là lỗi "topic không còn"
 * (người gọi khỏi cần báo lỗi thêm). Đủ số lần thì đánh dấu topic đã chết.
 */
export function noteTopicSendError(err: unknown, topicId: number | undefined): boolean {
  if (!isThreadNotFoundError(err)) return false;
  // topicId 1 = General (đường lui khi bot thiếu quyền tạo topic) — không bao giờ coi là chết
  if (topicId === undefined || topicId === 1 || store.isDead(topicId)) return true;
  const strikes = (_threadNotFoundStrikes.get(topicId) ?? 0) + 1;
  _threadNotFoundStrikes.set(topicId, strikes);
  if (strikes < DEAD_TOPIC_STRIKES) return true;
  _threadNotFoundStrikes.delete(topicId);
  const entry = store.markDead(topicId);
  if (!entry) return true;
  console.warn(
    `[Zalo→TG] Topic ${topicId} "${entry.name}" đã bị xoá trên Telegram → NGỪNG chuyển tin của ` +
    `hội thoại Zalo này (zaloId=${entry.zaloId}). Muốn nhận lại: /search rồi tạo topic mới.`,
  );
  const owner = readOwnerChatId();
  if (owner !== undefined) {
    void tg.sendMessage(
      owner,
      `🔇 Topic <b>${escapeHtml(entry.name)}</b> đã bị xoá trên Telegram nên bot <b>ngừng chuyển tin</b> ` +
      `của hội thoại Zalo này.\nMuốn nhận lại: vào nhóm gõ <code>/search ${escapeHtml(entry.name.slice(0, 40))}</code> rồi bấm tạo topic.`,
      { parse_mode: 'HTML' },
    ).catch(() => undefined);
  }
  return true;
}

// ── Hàng đợi nạp thành viên nhóm (giãn nhịp chống rate-limit Zalo mã 221) ────
// Chỉ cho phép MỘT lượt nạp chạy tại một thời điểm, và cách nhau tối thiểu
// MEMBER_FETCH_GAP_MS. Trước đây code nạp tuần tự TẤT CẢ nhóm ngay lúc khởi
// động với khoảng nghỉ 3 giây → hàng trăm nhóm là hơn chục phút bot vừa chạy vừa gọi API
// liên tục, mà kết quả lại bị ghi đè lẫn nhau vì cache chỉ có 500 chỗ.
const MEMBER_FETCH_GAP_MS = 1500;
let _lastMemberFetchTs = 0;
let _memberFetchChain: Promise<unknown> = Promise.resolve();
/** Các lượt nạp đang chờ/đang chạy, theo groupId — tránh nạp trùng. */
const _memberFetchInFlight = new Map<string, Promise<void>>();

/**
 * Xếp hàng nạp danh sách thành viên của một nhóm.
 * Gọi bao nhiêu lần cũng được — nhóm đã nạp rồi thì trả về ngay.
 */
export function ensureGroupMembers(api: ZaloAPI, groupId: string): Promise<void> {
  if (!groupId) return Promise.resolve();
  if (userCache.hasGroup(groupId)) return Promise.resolve();

  const inFlight = _memberFetchInFlight.get(groupId);
  if (inFlight) return inFlight;

  const task = _memberFetchChain.then(async () => {
    if (userCache.hasGroup(groupId)) return;
    const wait = _lastMemberFetchTs + MEMBER_FETCH_GAP_MS - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    _lastMemberFetchTs = Date.now();
    await populateGroupMemberCache(api, groupId);
  }).catch((err: unknown) => {
    console.warn(`[Zalo] ensureGroupMembers(${groupId}) lỗi:`, err);
  }).finally(() => {
    _memberFetchInFlight.delete(groupId);
  });

  _memberFetchChain = task;
  _memberFetchInFlight.set(groupId, task);
  return task;
}

async function populateGroupMemberCache(api: ZaloAPI, groupId: string): Promise<void> {
  try {
    const info = await api.getGroupInfo(groupId) as {
      gridInfoMap?: Record<string, {
        memVerList?: string[];
        totalMember?: number;
      }>;
    };
    const groupData = info?.gridInfoMap?.[groupId];
    if (!groupData) {
      console.warn(`[Zalo] getGroupInfo: no data for group ${groupId}`);
      return;
    }

    // memVerList entries are "uid_version" — extract UIDs
    const uids = (groupData.memVerList ?? [])
      .map(s => s.split('_')[0])
      .filter(Boolean);
    if (uids.length === 0) {
      console.warn(`[Zalo] group ${groupId}: empty memVerList (totalMember=${groupData.totalMember})`);
      return;
    }

    // Batch-fetch display names (getUserInfo accepts up to ~50 per call)
    const BATCH = 50;
    let saved = 0;
    for (let i = 0; i < uids.length; i += BATCH) {
      const batch = uids.slice(i, i + BATCH);
      const resp = await api.getUserInfo(batch) as {
        changed_profiles?: Record<string, { displayName?: string; zaloName?: string }>;
        unchanged_profiles?: Record<string, unknown>;
      };
      const profiles = resp?.changed_profiles ?? {};
      // unchanged_profiles also has profile data
      const unchanged = resp?.unchanged_profiles ?? {};
      for (const uid of batch) {
        const p = (profiles[uid] ?? unchanged[uid]) as { displayName?: string; zaloName?: string } | undefined;
        const name = p?.displayName?.trim() || p?.zaloName?.trim();
        // Lưu vào bảng RIÊNG của nhóm → @Tên tag đúng người trong đúng nhóm
        if (uid && name) { userCache.saveInGroup(groupId, uid, name); saved++; }
      }
    }
    console.log(`[Zalo] Cached ${saved}/${uids.length} members for group ${groupId}`);
  } catch (err) {
    console.warn(`[Zalo] populateGroupMemberCache failed for ${groupId}:`, err);
  }
}

/**
 * Gửi một file đã tải về máy lên Telegram, tự chọn đường phù hợp.
 *
 * Bot chỉ được tải lên tối đa 50 MB. File to hơn thì nhờ tài khoản cá nhân
 * (MTProto) đẩy lên — tới 2 GB. Chưa bật tài khoản lớn thì gửi một tin báo
 * kèm link Zalo thay vì im lặng nuốt mất file.
 *
 * @returns message_id trên Telegram nếu gửi được, undefined nếu không.
 */
async function sendFileToTelegram(opts: {
  localPath: string;
  fileName:  string;
  topicId:   number;
  captionHtml: string;
  asVideo?:  boolean;
  zaloUrl?:  string;
  /** Tuỳ chọn gửi của bot khi file đủ nhỏ (giữ reply_parameters…) */
  botOpts:   any;
}): Promise<number | undefined> {
  let size = 0;
  try { size = statSync(opts.localPath).size; } catch { /* coi như nhỏ */ }

  // Đủ nhỏ → để bot gửi như cũ (giữ nguyên mọi hành vi reply/caption)
  if (size <= TG_UPLOAD_MAX) {
    const sent = opts.asVideo
      ? await tg.sendVideo(config.telegram.groupId, { source: opts.localPath }, opts.botOpts)
      : await tg.sendDocument(
          config.telegram.groupId,
          { source: opts.localPath, filename: opts.fileName },
          opts.botOpts,
        );
    return sent.message_id;
  }

  // Quá to cho bot.
  //
  // TRƯỚC ĐÂY chỗ này nhờ TÀI KHOẢN CÁ NHÂN đăng file lên Telegram. Đã TẮT vì
  // hai lý do:
  //   1. File hiện ra như do chính chủ gửi chứ không phải bot — gây hiểu nhầm.
  //   2. Bot đọc lại chính tin đó rồi gửi ngược về Zalo → file nhân đôi cả hai
  //      bên.
  // Bật lại: TG_BIGFILE_UPLOAD=1 trong .env
  //
  // CÁCH ĐANG DÙNG — "kênh kho": tài khoản cá nhân đẩy file lên một KÊNH
  // RIÊNG TƯ chỉ có chủ + bot, rồi CHÍNH BOT sao chép (copyMessage) sang topic.
  // Sao chép là việc của máy chủ Telegram, không tải lên lại, nên không dính
  // giới hạn 50 MB. Giải quyết cả hai lý do ở trên:
  //   1. Tin trong topic do BOT đăng, không mang tên chính chủ.
  //   2. Bot không bao giờ nhận lại tin do chính nó đăng → không thể dội về Zalo.
  // Bật bằng TG_STORAGE_CHAT_ID trong .env (tạo kênh: node scripts/tao-kenh-kho.mjs).
  if (isStorageRelayEnabled()) {
    console.log(`[Zalo→TG] File lớn (${humanSize(size)}) — đi đường kênh kho: ${opts.fileName}`);
    const storedId = await uploadToStorage(opts.localPath, { asVideo: opts.asVideo, fileName: opts.fileName });
    if (storedId !== null) {
      try {
        const copied = await tg.copyMessage(
          config.telegram.groupId, config.mtproto.storageChatId, storedId,
          // botOpts mang sẵn message_thread_id, reply_parameters, parse_mode, caption
          opts.botOpts,
        );
        console.log(`[Zalo→TG] Đã chép file lớn từ kênh kho sang topic ${opts.topicId} (msgId=${copied.message_id})`);
        return copied.message_id;
      } catch (err) {
        // Topic không còn → ném tiếp cho nơi gọi xử lý; lỗi khác → rơi xuống tin báo kèm link
        if (isThreadNotFoundError(err)) throw err;
        console.error('[Zalo→TG] Chép từ kênh kho sang topic thất bại:', err);
      } finally {
        // Bản trong topic là bản độc lập → xoá bản ở kênh kho cho khỏi đầy
        void deleteFromStorage(storedId);
      }
    }
  } else if (isBigFileUploadEnabled()) {
    console.log(`[Zalo→TG] File lớn (${humanSize(size)}) — chuyển sang tài khoản lớn: ${opts.fileName}`);
    const msgId = await uploadBigFile(
      config.telegram.groupId, opts.topicId, opts.localPath, opts.captionHtml,
      // Tên file tạm là "dl_...bin", phải truyền tên gốc để Telegram hiện đúng
      { asVideo: opts.asVideo, fileName: opts.fileName },
    );
    if (msgId !== null) return msgId;
  }

  // Không gửi được file → báo rõ kèm link gốc để còn tải bằng tay trên Zalo
  const body =
    `📎 <b>${escapeHtml(opts.fileName)}</b> (${humanSize(size)})\n` +
    `⚠️ Quá ${humanSize(TG_UPLOAD_MAX)} — Telegram không cho bot tải lên.\n` +
    `<i>Mở file này trong Zalo nhé.</i>` +
    (opts.zaloUrl ? `\n${linkHtml(opts.zaloUrl, 'Mở bằng link Zalo')}` : '');
  const sent = await tg.sendMessage(
    config.telegram.groupId,
    `${opts.captionHtml}\n${body}`,
    { ...opts.botOpts, caption: undefined, parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
  );
  return sent.message_id;
}

// ── Group info cache (avoid repeated getGroupInfo on every message) ───────────
interface GroupInfoEntry { name: string; avt?: string; ts: number }
const _groupInfoCache = new Map<string, GroupInfoEntry>();
const GROUP_INFO_TTL = 5 * 60 * 1000; // 5 min

export async function getCachedGroupInfo(
  api: ZaloAPI,
  zaloId: string,
): Promise<{ name?: string; avt?: string }> {
  const hit = _groupInfoCache.get(zaloId);
  if (hit && Date.now() - hit.ts < GROUP_INFO_TTL) return hit;
  try {
    const info = await api.getGroupInfo(zaloId) as ZaloGroupInfoResponse;
    const entry: GroupInfoEntry = {
      name: info?.gridInfoMap?.[zaloId]?.name ?? '',
      avt:  info?.gridInfoMap?.[zaloId]?.avt,
      ts:   Date.now(),
    };
    _groupInfoCache.set(zaloId, entry);
    return entry;
  } catch { return {}; }
}

// In-flight topic creation promises — prevents duplicate topic creation when
// many messages arrive concurrently for the same conversation (e.g. 20-photo album).
const _pendingTopics = new Map<string, Promise<number>>();

export async function getOrCreateTopic(
  zaloId: string,
  type: 0 | 1,
  displayName: string,
  avatarUrl?: string,
): Promise<number> {
  const existing = store.getTopicByZalo(zaloId, type);
  if (existing !== undefined) return existing;

  const pendingKey = `${type}:${zaloId}`;
  const inFlight = _pendingTopics.get(pendingKey);
  if (inFlight) return inFlight;

  const promise = _doCreateTopic(zaloId, type, displayName, avatarUrl)
    .finally(() => _pendingTopics.delete(pendingKey));
  _pendingTopics.set(pendingKey, promise);
  return promise;
}

async function _doCreateTopic(
  zaloId: string,
  type: 0 | 1,
  displayName: string,
  avatarUrl?: string,
): Promise<number> {
  // Re-check after acquiring "lock" — another concurrent call may have finished
  const existing = store.getTopicByZalo(zaloId, type);
  if (existing !== undefined) return existing;

  const name  = topicName(displayName, type);
  const color = type === ThreadType.Group ? 0xFF93B2 : 0x6FB9F0;

  let topic: { message_thread_id: number };
  try {
    topic = await tg.createForumTopic(
      config.telegram.groupId,
      name,
      { icon_color: color },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('not enough rights') || msg.includes('TOPIC_') || msg.includes('rights to manage')) {
      console.error(`[Zalo→TG] Cannot create topic — bot lacks "Manage Topics" admin right. Falling back to General topic.`);
      // Use topic ID 1 (General) as fallback so messages still get delivered
      const fallbackId = 1;
      store.set({ topicId: fallbackId, zaloId, type, name: displayName });
      return fallbackId;
    }
    throw err;
  }

  const topicId = topic.message_thread_id;
  store.set({ topicId, zaloId, type, name: displayName });
  console.log(`[Zalo→TG] New topic: "${name}" (topicId=${topicId})`);

  // Pin group avatar as the first message in the topic
  if (type === 1 /* Group */ && avatarUrl) {
    try {
      const localPath = await downloadToTemp(avatarUrl, `avatar_${Date.now()}.jpg`);
      const avatarMsg = await tg.sendPhoto(
        config.telegram.groupId,
        { source: localPath },
        {
          message_thread_id: topicId,
          caption: `🖼 Ảnh đại diện nhóm <b>${escapeHtml(displayName)}</b>`,
          parse_mode: 'HTML',
        },
      );
      await cleanTemp(localPath);
      try {
        await tg.pinChatMessage(config.telegram.groupId, avatarMsg.message_id, { disable_notification: true });
      } catch { /* pinning requires admin rights */ }
    } catch (avatarErr) {
      console.warn(`[Zalo→TG] Failed to pin group avatar for ${displayName}:`, avatarErr);
    }
  }

  return topicId;
}

/**
 * Parse `content` field which is either a JSON string, a plain string, or
 * already an object. Returns a normalised `ZaloMediaContent` object.
 */
function parseContent(raw: string | ZaloMediaContent | Record<string, unknown>): {
  text: string | null;
  media: ZaloMediaContent;
} {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as ZaloMediaContent;
      return { text: null, media: parsed };
    } catch {
      // plain text string
      return { text: raw, media: {} };
    }
  }
  return { text: null, media: raw as ZaloMediaContent };
}

// ── Poll helpers ─────────────────────────────────────────────────────────────

import type { PollOptions } from 'zca-js';

function buildScoreText(header: string, options: Pick<PollOptions, 'content' | 'votes'>[], closed: boolean): string {
  const total = options.reduce((s, o) => s + (o.votes ?? 0), 0);
  const lines = options.map(o => {
    const pct = total > 0 ? Math.round((o.votes / total) * 100) : 0;
    const bar = '█'.repeat(Math.round(pct / 10)) + '░'.repeat(10 - Math.round(pct / 10));
    return `${escapeHtml(o.content)}\n  ${bar} ${o.votes} phiếu (${pct}%)`;
  });
  const status = closed ? ' <i>[Đã đóng]</i>' : '';
  return `📊 <b>${escapeHtml(header)}</b>${status}\n\nTổng: ${total} phiếu\n\n${lines.join('\n\n')}`;
}

// ── Main handler ─────────────────────────────────────────────────────────────

/**
 * Các instance API đã được gắn listener. Chống gắn 2 lần lên cùng một instance
 * (mỗi lần gắn là mỗi tin nhắn bị forward thêm 1 lần).
 * WeakSet để instance cũ vẫn được GC bình thường.
 */
const _handlerAttached = new WeakSet<object>();

export function setupZaloHandler(api: ZaloAPI): void {
  if (typeof api === 'object' && api !== null) {
    if (_handlerAttached.has(api as object)) {
      console.warn('[Zalo] setupZaloHandler bị gọi lại trên cùng instance — bỏ qua để tránh nhân đôi tin nhắn.');
      return;
    }
    _handlerAttached.add(api as object);
  }

  // KHÔNG nạp trước danh sách thành viên của toàn bộ nhóm lúc khởi động.
  //
  // Bản cũ duyệt tuần tự mọi nhóm có topic với khoảng nghỉ 3 giây: có hàng trăm nhóm
  // là hơn chục phút bot vừa khởi động vừa gọi API Zalo liên tục (dễ dính mã 221),
  // trong khi cache chỉ giữ được 500 tên nên nhóm nạp sau xoá sạch nhóm trước.
  //
  // Giờ nạp LƯỜI: nhóm nào có tin nhắn đến, hoặc có người @mention từ Telegram,
  // thì mới nạp nhóm đó — qua hàng đợi ensureGroupMembers() đã giãn nhịp sẵn.
  scheduleTopicRepair(api);
  const groupTopics = store.all().filter(e => e.type === 1).length;
  console.log(`[Zalo] ${groupTopics} nhóm có topic — danh sách thành viên sẽ nạp lười khi cần.`);

  api.listener.on('message', async (msg: ZaloMessage) => {
    // Khai báo ngoài try để khối finally nhìn thấy (dọn file tải sẵn).
    let discardEarlyDl: () => Promise<void> = async () => undefined;
    /** Topic đang gửi vào — khối catch cần để nhận ra topic đã bị xoá. */
    let curTopicId: number | undefined;
    try {
      // Skip messages sent by the bot (TG→Zalo echo) but NOT messages
      // the user sends directly from the Zalo app.
      // We check both sentMsgStore (post-save) and isSendingTo (race window).
      if (msg.isSelf) {
        const selfMsgIds = [msg.data.msgId, msg.data.realMsgId]
          .filter((id): id is string => typeof id === 'string' && id.length > 0);
        // Prefer msgId-based detection (precise) over the conversation-level
        // isSendingTo flag (which is a one-shot consume).
        const matchedById = selfMsgIds.some(id => sentMsgStore.getByZaloMsgId(id) !== undefined);

        // Khớp theo TÊN + CỠ file. Cần cho file lớn: lúc Zalo dội về thì cờ
        // isSendingTo (chỉ sống 3 giây, dùng một lần) đã hết hạn từ lâu.
        let matchedByFile = false;
        if (!matchedById) {
          const c = msg.data.content as { title?: string; params?: string } | string | undefined;
          if (typeof c === 'object' && c !== null) {
            let fsize = 0;
            try {
              const pr = JSON.parse(c.params ?? '{}') as { fileSize?: number | string };
              fsize = Number(pr.fileSize) || 0;
            } catch { /* không đọc được cỡ thì khớp theo tên */ }
            matchedByFile = sentMsgStore.isEchoOfSentFile(msg.threadId, c.title, fsize);
          }
        }

        const matchedByWindow = !matchedById && !matchedByFile && sentMsgStore.isSendingTo(msg.threadId);
        // Đã từng nhận ra là tiếng dội (kể cả TRƯỚC lần khởi động lại gần nhất) →
        // phần lấy bù đưa lại đúng tin đó thì bỏ qua. Xem echoSeenStore.
        const matchedBySeen = selfMsgIds.some(id => echoSeenStore.has(id));
        const isEcho = matchedById || matchedByFile || matchedByWindow || matchedBySeen;
        if (isEcho) {
          echoSeenStore.add(selfMsgIds);
          console.log(
            `[Zalo→TG] Skip bot echo (byId=${matchedById}, byFile=${matchedByFile}, ` +
            `byWindow=${matchedByWindow}, bySeen=${matchedBySeen}, ids=${selfMsgIds.join(',')})`,
          );
          return;
        }
        // isSelf but NOT a bot echo → user sent from Zalo app, forward to TG
      }

      const zaloId     = msg.threadId;
      const type       = msg.type as 0 | 1;
      const senderName = msg.data.dName ?? msg.data.uidFrom;
      const msgType    = msg.data.msgType ?? ZALO_MSG_TYPES.TEXT;

      // Display sender name used for the prefix above every forwarded message.
      // - In groups & in DMs from the peer: use msg.data.dName (the actual sender).
      // - In DMs that we sent ourselves from the Zalo app: dName IS our own name
      //   (per Zalo's API), but we prefer selfInfo.getName() so the labelling is
      //   consistent even if dName is missing. Falls back to senderName.
      const displaySenderName: string = msg.isSelf
        ? (selfInfo.getName() ?? senderName)
        : senderName;

      // Nạp lười danh sách thành viên nhóm này (qua hàng đợi đã giãn nhịp).
      // Gọi mỗi tin cũng không sao: nhóm đã nạp thì trả về ngay lập tức.
      if (type === 1) void ensureGroupMembers(api, zaloId);

      // Keep userCache up-to-date so TG→Zalo mention resolution works.
      // Trong nhóm thì ghi vào bảng riêng của nhóm để @Tên tag đúng người.
      if (type === 1) userCache.saveInGroup(zaloId, msg.data.uidFrom, senderName);
      else            userCache.save(msg.data.uidFrom, senderName);

      // Parse content early so we can start media download in parallel with topic resolution
      const { text, media } = parseContent(msg.data.content);

      // Nhắc việc: lưu bản ảnh/ghi âm về máy để Claude đọc được nội dung bên trong.
      // Chạy nền, không bao giờ ném lỗi, không đăng gì → không ảnh hưởng việc chuyển tin.
      captureMedia({ msgId: msg.data.msgId, msgType, content: msg.data.content });
      // Nhắc việc: ghi tin vào data/todo-inbound.jsonl NGAY, kể cả khi chuyển Telegram lỗi sau đó
      recordInbound(msg);
      vaoTin(msg.data.msgId);

      // Topic của hội thoại này đã bị xoá trên Telegram → không chuyển nữa
      // (nhắc việc ở trên vẫn ghi nhận bình thường). Xem noteTopicSendError().
      {
        const known = store.getTopicByZalo(msg.threadId, msg.type as 0 | 1);
        if (known !== undefined && store.isDead(known)) return;
      }

      // Determine media URL eagerly (before topic lookup) so download starts immediately
      const _eagerMediaUrl = (() => {
        if (msgType === ZALO_MSG_TYPES.VIDEO || msgType === ZALO_MSG_TYPES.VOICE ||
            msgType === ZALO_MSG_TYPES.GIF   || msgType === ZALO_MSG_TYPES.FILE) return media.href;
        if (msgType === ZALO_MSG_TYPES.PHOTO) {
          let u = media.href;
          // params là JSON dạng chuỗi; hỏng thì dùng href thường thay cho bản HD
          try { const p = JSON.parse(media.params ?? '{}') as { hd?: string }; if (p.hd) u = p.hd; } catch { /* dùng href */ }
          return u;
        }
        return undefined;
      })();
      const _extGuess = _eagerMediaUrl
        ? (path.extname(_eagerMediaUrl.split('?')[0] ?? '').toLowerCase() || '.bin')
        : '.bin';
      // Start download immediately; we'll await it inside the type-specific branch
      const earlyDlPromise = _eagerMediaUrl
        ? downloadToTemp(_eagerMediaUrl, `dl_${Date.now()}${_extGuess}`)
        : null;
      // Gắn catch ngay để lỗi tải sẵn không thành unhandled rejection khi
      // nhánh xử lý return sớm và không bao giờ await promise này.
      earlyDlPromise?.catch(() => undefined);

      // ── Quản lý vòng đời file tải sẵn ────────────────────────────────────
      // Trước đây: nhánh album nhiều ảnh tải lại từ đầu và KHÔNG BAO GIỜ xoá
      // file tải sẵn; mọi nhánh `return` sớm cũng bỏ rơi file → rò rỉ đĩa.
      //
      // CẨN THẬN VỚI THỨ TỰ: nhánh ảnh dùng file này bên trong callback gộp
      // album, chạy SAU khi hàm này đã return. Nếu không "giữ chỗ" trước
      // (claimEarlyDl) thì khối finally sẽ xoá file, rồi 200ms sau callback mới
      // đọc tới → ENOENT và ảnh không chuyển được. Lỗi này đã xảy ra thật.
      let _earlyClaimed = false;
      /** Báo cho khối finally biết có nhánh sẽ dùng file này — ĐỪNG xoá. */
      const claimEarlyDl = (): void => { _earlyClaimed = true; };
      /** Lấy file đã tải sẵn; nếu tải sẵn lỗi thì tải lại thay vì rớt tin. */
      const takeEarlyDl = async (url: string, name: string): Promise<string> => {
        _earlyClaimed = true;
        if (earlyDlPromise) {
          try { return await earlyDlPromise; }
          catch (e) { console.warn('[ZaloHandler] Tải sẵn thất bại, tải lại:', e); }
        }
        return downloadToTemp(url, name);
      };
      /** Xoá file tải sẵn NGAY, kể cả khi đã giữ chỗ (nhánh album nhiều ảnh). */
      const forceCleanEarlyDl = async (): Promise<void> => {
        if (!earlyDlPromise) return;
        _earlyClaimed = true;
        try { await cleanTemp(await earlyDlPromise); } catch { /* ignore */ }
      };
      /** Xoá file tải sẵn nếu KHÔNG nhánh nào nhận dùng. */
      discardEarlyDl = async (): Promise<void> => {
        if (!earlyDlPromise || _earlyClaimed) return;
        await forceCleanEarlyDl();
      };

      // Resolve display name for the topic.
      // For DMs (type=0): use the OTHER party's name (zaloId = peer UID),
      //   not msg.data.dName (which is the sender — could be ourselves if isSelf).
      // For Groups (type=1): use the group name.
      let displayName = senderName;
      let groupAvatarUrl: string | undefined;
      if (type === ThreadType.Group) {
        const info = await getCachedGroupInfo(api, zaloId);
        // KHÔNG lấy tên người gửi làm tên nhóm (trước đây làm vậy → topic nhóm mang tên một thành viên)
        displayName = info.name || `Nhóm ${zaloId}`;
        groupAvatarUrl = info.avt;
      } else {
        // DM: peer UID == zaloId (threadId). Try cache first, then API, then fallback.
        const cachedPeerName = userCache.getName(zaloId);
        if (cachedPeerName) {
          displayName = cachedPeerName;
        } else if (msg.isSelf) {
          // Self-sent message: dName is OUR name, useless for naming the peer's topic.
          // Must resolve peer name via API.
          try {
            const resp = await api.getUserInfo(zaloId) as {
              changed_profiles?: Record<string, { displayName?: string; zaloName?: string }>;
            };
            const profile = resp?.changed_profiles?.[zaloId];
            const peerName = profile?.displayName?.trim() || profile?.zaloName?.trim();
            if (peerName) {
              displayName = peerName;
              userCache.save(zaloId, peerName);
            }
          } catch (e) {
            console.warn(`[Zalo→TG] Failed to resolve peer name for ${zaloId}:`, e);
          }
        } else {
          // Incoming DM from peer: dName IS the peer's name → cache it & use it.
          displayName = senderName;
          userCache.save(zaloId, senderName);
        }
        // Không bao giờ đặt tên topic chat riêng bằng tên chính chủ (lỗi "👤 Nguyễn Văn An")
        displayName = safeDmName(zaloId, displayName);
      }

      const topicId = await getOrCreateTopic(zaloId, type, displayName, groupAvatarUrl);
      curTopicId = topicId;
      // Topic đã có mà tên sai / nhóm đã đổi tên → đổi theo tên đúng
      try {
        if (type === ThreadType.Group) followName(zaloId, 1, displayName.startsWith('Nhóm ') ? undefined : displayName);
        else followName(zaloId, 0, msg.isSelf ? displayName : senderName);
      } catch (e) { console.warn('[TopicName] followName lỗi:', e); }

      // Resolve Telegram reply target from incoming Zalo quote (if any)
      let tgReplyMsgId: number | undefined;
      if (msg.data.quote) {
        const globalId = String(msg.data.quote.globalMsgId);
        // Primary: messages received from Zalo and forwarded to TG
        // Fallback: messages we sent from TG to Zalo (reverse lookup)
        tgReplyMsgId = msgStore.getTgMsgIdFuzzy(globalId) ?? sentMsgStore.getByZaloMsgId(globalId);
      }

      // Base TG send options (with optional reply_parameters)
      const tgBase: {
        message_thread_id: number;
        reply_parameters?: { message_id: number; allow_sending_without_reply: boolean };
      } = { message_thread_id: topicId };
      if (tgReplyMsgId !== undefined) {
        tgBase.reply_parameters = { message_id: tgReplyMsgId, allow_sending_without_reply: true };
      }

      const caption = groupCaption(displaySenderName);
      const tgOpts  = { ...tgBase, parse_mode: 'HTML' as const, caption };

      // Build quote data + mapping helper — saved after every successful TG send
      const zaloMsgIds = msg.data.realMsgId && msg.data.realMsgId !== msg.data.msgId
        ? [msg.data.msgId, msg.data.realMsgId]
        : [msg.data.msgId];
      const zaloQuoteData: ZaloQuoteData = {
        msgId:    msg.data.msgId,
        cliMsgId: msg.data.cliMsgId ?? '',
        uidFrom:  msg.data.uidFrom,
        ts:       msg.data.ts,
        msgType:  msgType,
        content:  msg.data.content as string | Record<string, unknown>,
        ttl:      msg.data.ttl ?? 0,
        // Bắt buộc phải mang theo để quote lại tin văn bản trong nhóm không bị
        // Zalo từ chối (mã 114) — xem chú thích ở ZaloQuoteData.
        propertyExt: msg.data.propertyExt,
        zaloId,
        threadType: type,
      };
      const saveTgMapping = (sent: { message_id: number }) => {
        msgStore.save(sent.message_id, zaloMsgIds, zaloQuoteData);
      };

      // ── 1. Plain text ──────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.TEXT || (text !== null)) {
        const body = text ?? chuTin(msg.data.content);
        if (!body.trim()) return;
        const mentions = msg.data.mentions;
        const bodyHtml = mentions?.length
          ? applyMentionsHtml(truncate(body), mentions)
          : escapeHtml(truncate(body));
        const tgText = formatGroupMsgHtml(displaySenderName, bodyHtml);
        const sent = await tg.sendMessage(
          config.telegram.groupId,
          tgText,
          { ...tgBase, parse_mode: 'HTML' },
        );
        saveTgMapping(sent);
        return;
      }

      // ── 2. Photo / Image ───────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.PHOTO) {
        // prefer HD from params, fall back to href
        let url = media.href;
        if (media.params) {
          try {
            const p = JSON.parse(media.params) as { hd?: string };
            if (p.hd) url = p.hd;
          } catch { /* ignore */ }
        }
        if (!url) { console.warn('[ZaloHandler] Photo: no URL found in content:', media); return; }

        // Caption attached to the photo by the sender. Zalo stores this in
        // different fields depending on whether mentions are present:
        // - description: usual location (no mentions)
        // - title: occasionally used when there are mentions
        // - msg.data.notify: fallback (Zalo's plain-text notification preview)
        // Try them in order, take the first non-empty.
        const rawCaption = (() => {
          const tryFields = [media.description, media.title, msg.data.notify];
          for (const f of tryFields) {
            if (typeof f === 'string' && f.trim()) return f.trim();
          }
          return undefined;
        })();
        // Apply mentions if present, otherwise just HTML-escape.
        // We compute the HTML-rendered caption here once and reuse below.
        const mentionsForPhoto = msg.data.mentions;
        const photoCaptionHtml = rawCaption
          ? (mentionsForPhoto?.length
              ? applyMentionsHtml(rawCaption, mentionsForPhoto)
              : escapeHtml(rawCaption))
          : undefined;

        const albumKey = `${zaloId}:${msg.data.uidFrom}`;

        // Callback gộp album chạy SAU khi hàm này return. Giữ chỗ ngay để khối
        // finally không xoá mất file tải sẵn trước khi callback dùng tới.
        claimEarlyDl();

        // Callback gộp album chạy trong setTimeout, KHÔNG ai await → trước đây lỗi
        // gửi ảnh thành "Unhandled rejection" trơn, không biết ảnh nào của ai mất.
        // Giờ bắt tại chỗ: ghi rõ hội thoại + để lại
        // một dòng báo trong topic để người đọc biết mà mở Zalo xem.
        const guardAlbum = (fn: (buf: ZaloAlbumFlushBuf) => Promise<void>) =>
          async (buf: ZaloAlbumFlushBuf): Promise<void> => {
            try { await fn(buf); }
            catch (err) {
              if (noteTopicSendError(err, topicId)) return;
              console.error(
                `[ZaloHandler] ${buf.urls.length} ảnh KHÔNG chuyển được (zaloId=${zaloId}, type=${type}, ` +
                `topic=${topicId}, msgIds=${buf.zaloMsgIds.join(',')}):`, err,
              );
              try {
                await tg.sendMessage(
                  config.telegram.groupId,
                  `${groupCaption(buf.senderName)}\n🖼 <i>${buf.urls.length} ảnh không chuyển được sang Telegram — mở Zalo để xem.</i>`,
                  { ...buf.tgBase, parse_mode: 'HTML' },
                );
              } catch { /* đã ghi log ở trên */ }
            }
          };

        zaloAlbumStore.add(
          albumKey,
          url,
          zaloMsgIds[0],
          { senderName: displaySenderName, topicId, tgBase, zaloQuote: zaloQuoteData },
          guardAlbum(async (buf) => {
            // Caption phải nằm trong 1024 ký tự của Telegram — tính SAU khi escape.
            const captionText = mediaCaptionHtml(buf.senderName, photoCaptionHtml);
            const quoteFor = (id: string): ZaloQuoteData => ({
              msgId: id,
              cliMsgId: '',
              uidFrom: msg.data.uidFrom,
              ts: msg.data.ts,
              msgType,
              content: msg.data.content as string | Record<string, unknown>,
              ttl: msg.data.ttl ?? 0,
              propertyExt: msg.data.propertyExt,
              zaloId,
              threadType: type,
            });

            if (buf.urls.length === 1) {
              // Single photo — reuse eagerly started download (likely already done)
              const singleUrl = buf.urls[0]!;
              const localPath = await takeEarlyDl(singleUrl, `photo_${Date.now()}.jpg`);
              try {
                const sent = await guiAnhTele(tg, config.telegram.groupId, localPath,
                  { ...buf.tgBase, parse_mode: 'HTML' as const, caption: captionText });
                msgStore.save(sent.message_id, buf.zaloMsgIds, quoteFor(buf.zaloMsgIds[0]!));
              } finally { await cleanTemp(localPath); }
              return;
            }

            // Album nhiều ảnh: nhánh này KHÔNG dùng file tải sẵn → phải tự dọn,
            // nếu không mỗi album để lại 1 file rác vĩnh viễn.
            await forceCleanEarlyDl();

            // Download all concurrently. allSettled để 1 ảnh lỗi không làm rớt cả album.
            const localPaths: string[] = [];
            try {
              const settled = await Promise.allSettled(
                buf.urls.map(u => downloadToTemp(u, `photo_${Date.now()}.jpg`)),
              );
              const okPaths: string[] = [];
              let failCount = 0;
              for (const s of settled) {
                if (s.status === 'fulfilled') okPaths.push(s.value);
                else failCount++;
              }
              if (failCount > 0) {
                console.warn(`[ZaloHandler] Album: ${failCount}/${buf.urls.length} ảnh tải lỗi — gửi phần còn lại`);
              }
              localPaths.push(...okPaths);

              if (okPaths.length === 0) {
                console.error('[ZaloHandler] Album: tất cả ảnh đều tải lỗi, không gửi gì');
                return;
              }

              // sendMediaGroup chỉ nhận 2..10 phần tử. Album Zalo có thể tới 20+
              // ảnh → trước đây gọi 1 phát với >10 item và lỗi TOÀN BỘ album.
              if (okPaths.length === 1) {
                const sent = await guiAnhTele(tg, config.telegram.groupId, okPaths[0]!,
                  { ...buf.tgBase, parse_mode: 'HTML' as const, caption: captionText });
                msgStore.save(sent.message_id, buf.zaloMsgIds, quoteFor(buf.zaloMsgIds[0]!));
                return;
              }

              const batches = chunk(okPaths, TG_MEDIA_GROUP_MAX);
              for (let b = 0; b < batches.length; b++) {
                const batch = batches[b]!;
                /** Gửi lần lượt từng ảnh: ảnh nào Telegram không nhận dạng ảnh thì thành tệp */
                const tungAnh = async (): Promise<void> => {
                  for (let i = 0; i < batch.length; i++) {
                    const dau = b === 0 && i === 0;
                    const sent = await guiAnhTele(tg, config.telegram.groupId, batch[i]!,
                      { ...buf.tgBase, parse_mode: 'HTML' as const, ...(dau ? { caption: captionText } : {}) });
                    if (dau) msgStore.save(sent.message_id, buf.zaloMsgIds, quoteFor(buf.zaloMsgIds[0]!));
                  }
                };
                // Lô lẻ 1 ảnh (ví dụ 11 ảnh → 10 + 1): sendMediaGroup từ chối, phải gửi lẻ.
                // Có ảnh quá to thì cả lô cũng bị từ chối nên gửi lẻ luôn.
                if (batch.length === 1 || (await Promise.all(batch.map(quaTo))).includes(true)) {
                  await tungAnh();
                  continue;
                }

                const mediaItems: any[] = batch.map((lp, i) => ({
                  type: 'photo',
                  media: { source: lp },
                  // Caption chỉ gắn vào ảnh đầu tiên của lô đầu tiên
                  ...(b === 0 && i === 0 && captionText ? { caption: captionText, parse_mode: 'HTML' } : {}),
                }));
                let sentMsgs: Awaited<ReturnType<typeof tg.sendMediaGroup>>;
                try {
                  sentMsgs = await tg.sendMediaGroup(
                    config.telegram.groupId,
                    mediaItems,
                    { message_thread_id: buf.topicId } as Parameters<typeof tg.sendMediaGroup>[2],
                  );
                } catch (err) {
                  // Một ảnh sai cỡ làm Telegram từ chối cả lô (chưa ảnh nào đi) → gửi lẻ
                  if (!khongNhanDangAnh(err)) throw err;
                  await tungAnh();
                  continue;
                }
                // Chỉ map ảnh đầu tiên của album (dùng cho reply chain)
                if (b === 0 && sentMsgs.length > 0) {
                  msgStore.save(sentMsgs[0]!.message_id, buf.zaloMsgIds, quoteFor(buf.zaloMsgIds[0]!));
                }
              }
            } finally {
              for (const lp of localPaths) await cleanTemp(lp);
            }
          }),
        );

        return;
      }

      // ── 2b. Doodle (sketch/drawing) ────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.DOODLE) {
        const url = media.href || media.thumb;
        if (!url) { console.warn('[ZaloHandler] Doodle: no URL'); return; }
        const localPath = await downloadToTemp(url, `doodle_${Date.now()}.jpg`);
        try {
          const sent = await tg.sendPhoto(config.telegram.groupId, { source: localPath }, tgOpts);
          saveTgMapping(sent);
        } finally { await cleanTemp(localPath); }
        return;
      }

      if (msgType === ZALO_MSG_TYPES.GIF) {
        const url = media.href;
        if (!url) {
          console.warn('[ZaloHandler] GIF: no URL found in content:', media);
          return;
        }
        const ext = path.extname(url.split('?')[0] ?? '').toLowerCase() || '.mp4';
        const localPath = await takeEarlyDl(url, `gif_${Date.now()}${ext}`);
        try {
          const sent = await tg.sendAnimation(
            config.telegram.groupId,
            { source: localPath },
            tgOpts,
          );
          saveTgMapping(sent);
        } finally { await cleanTemp(localPath); }
        return;
      }

      // ── 4. File ────────────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.FILE) {
        const url = media.href;
        // title holds the original filename (e.g. "report.pdf")
        const fileName = media.title ?? `file_${Date.now()}`;
        if (!url) {
          console.warn('[ZaloHandler] File: no URL found in content:', media);
          return;
        }
        const localPath = await takeEarlyDl(url, fileName);
        try {
          const sentId = await sendFileToTelegram({
            localPath, fileName, topicId, captionHtml: caption,
            zaloUrl: url, botOpts: tgOpts,
          });
          if (sentId !== undefined) saveTgMapping({ message_id: sentId });
        } finally { await cleanTemp(localPath); }
        return;
      }

      // ── 5. Video ───────────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.VIDEO) {
        const url = media.href;
        if (!url) { console.warn('[ZaloHandler] Video: no URL found in content:', media); return; }
        const videoName = `video_${Date.now()}.mp4`;
        const localPath = await takeEarlyDl(url, videoName);
        try {
          const sentId = await sendFileToTelegram({
            localPath, fileName: videoName, topicId, captionHtml: caption,
            asVideo: true, zaloUrl: url, botOpts: tgOpts,
          });
          if (sentId !== undefined) saveTgMapping({ message_id: sentId });
        } finally { await cleanTemp(localPath); }
        return;
      }

      // ── 6. Voice ───────────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.VOICE) {
        const url = media.href;
        if (!url) { console.warn('[ZaloHandler] Voice: no URL found in content:', media); return; }
        const ext = path.extname(url.split('?')[0] ?? '').toLowerCase() || '.m4a';
        const localPath = await takeEarlyDl(url, `voice_${Date.now()}${ext}`);
        try {
          const sent = await tg.sendVoice(config.telegram.groupId, { source: localPath }, tgOpts);
          saveTgMapping(sent);
        } finally { await cleanTemp(localPath); }
        return;
      }

      // ── 7. Sticker – fetch real URL via getStickersDetail ──────────────────
      if (msgType === ZALO_MSG_TYPES.STICKER) {
        // Fallback sender used in every "sticker bị mất" branch below.
        // We always emit SOMETHING to TG so the user sees a sticker was sent.
        const sendStickerFallback = async (reason: string): Promise<void> => {
          console.warn(`[ZaloHandler] Sticker fallback (${reason})`);
          const placeholder = `${groupCaption(displaySenderName)}\n🎟️ <i>[Sticker]</i>`;
          try {
            const sent = await tg.sendMessage(
              config.telegram.groupId,
              placeholder,
              { ...tgBase, parse_mode: 'HTML' },
            );
            saveTgMapping(sent);
          } catch (fbErr) {
            console.error('[ZaloHandler] Sticker fallback send failed:', fbErr);
          }
        };

        const stickerId = media.id;
        if (!stickerId) {
          await sendStickerFallback('no id in content');
          return;
        }
        try {

          const details: any[] = await api.getStickersDetail([stickerId]);
          const detail = details?.[0];
          const url: string | undefined =
            detail?.stickerWebpUrl ?? detail?.stickerUrl ?? detail?.stickerSpriteUrl;
          if (!url) {
            await sendStickerFallback('no URL in detail');
            return;
          }
          const ext = path.extname(url.split('?')[0] ?? '').toLowerCase() || '.webp';
          let localPath: string;
          try {
            localPath = await downloadToTemp(url, `sticker_${Date.now()}${ext}`);
          } catch (dlErr) {
            console.warn('[ZaloHandler] Sticker download failed:', dlErr);
            await sendStickerFallback('download failed');
            return;
          }
          try {
            let sent: { message_id: number };
            try {
              // Try native TG sticker (webp ≤512 KB displays as a proper sticker)
              sent = await tg.sendSticker(
                config.telegram.groupId,
                { source: localPath },
                tgBase as Parameters<typeof tg.sendSticker>[2],
              );
            } catch {
              // Fall back to photo if file is too large or format unsupported
              try {
                sent = await tg.sendPhoto(config.telegram.groupId, { source: localPath }, tgOpts);
              } catch (photoErr) {
                console.warn('[ZaloHandler] Sticker sendPhoto also failed:', photoErr);
                await sendStickerFallback('TG send failed');
                return;
              }
            }
            saveTgMapping(sent);
          } finally { await cleanTemp(localPath); }
        } catch (stickerErr) {
          console.error('[ZaloHandler] Sticker fetch error:', stickerErr);
          await sendStickerFallback('fetch error');
        }
        return;
      }

      // ── 8. Link ────────────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.LINK) {
        const href  = media.href;
        const title = media.title ?? href;
        if (!href) return;
        // href/title trước đây nhét thẳng vào HTML: link chứa & " < là Telegram
        // trả 400 "can't parse entities" và tin nhắn biến mất không dấu vết.
        const linkText = formatGroupMsgHtml(displaySenderName, linkHtml(href, title));
        const sent = await tg.sendMessage(config.telegram.groupId, linkText, {
          ...tgBase,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: false },
        });
        saveTgMapping(sent);
        return;
      }

      // ── 9. Web content (Zalo instant: bank card, mini app, etc.) ──────────
      if (msgType === ZALO_MSG_TYPES.WEBCONTENT) {
        // For bank cards: fetch HTML, parse data, send QR image + caption
        if (media.action === 'zinstant.bankcard' && media.params) {
          try {
            const parsedParams = JSON.parse(media.params) as {
              pcItem?: { data_url?: string };
              item?:   { data_url?: string };
            };
            const dataUrl = parsedParams.pcItem?.data_url ?? parsedParams.item?.data_url;
            if (dataUrl) {
              const htmlResp = await fetch(`${dataUrl}?data=html`);
              const html = await htmlResp.text();
              const info = parseBankCardHtml(html);
              if (info) {
                const qrBuf = await QRCode.toBuffer(info.vietqr, {
                  width: 300, margin: 2,
                  color: { dark: '#000000ff', light: '#ffffffff' },
                });
                let caption = `🏦 <b>Tài khoản ngân hàng</b>`;
                if (info.bankName)      caption += `\nNgân hàng: <b>${info.bankName}</b>`;
                if (info.accountNumber) caption += `\nSTK: <code>${info.accountNumber}</code>`;
                if (info.holderName)    caption += `\nChủ TK: <b>${info.holderName}</b>`;
                const fullCaption = `${groupCaption(displaySenderName)}\n${caption}`;
                const sent = await tg.sendPhoto(
                  config.telegram.groupId,
                  { source: qrBuf },
                  { ...tgBase, caption: fullCaption, parse_mode: 'HTML' },
                );
                saveTgMapping(sent);
                return;
              }
            }
          } catch (err) {
            console.error('[ZaloHandler] bankcard parse error:', err);
          }
        }

        // Generic webcontent fallback
        let label = media.title || '';
        try {
          if (media.params) {
            const p = JSON.parse(media.params) as {
              customMsg?: { msg?: { vi?: string; en?: string } };
            };
            const vi = p.customMsg?.msg?.vi;
            const en = p.customMsg?.msg?.en;
            if (vi && vi.trim()) label = vi.trim();
            else if (en && en.trim()) label = en.trim();
          }
        } catch { /* use fallback */ }
        if (!label) label = '[Nội dung web]';

        const ACTION_ICONS: Record<string, string> = {
          'zinstant.bankcard': '🏦',
          'zinstant.transfer': '💸',
          'zinstant.invoice':  '🧾',
          'zinstant.qr':       '📷',
        };
        const icon = ACTION_ICONS[media.action ?? ''] ?? '📋';
        const body = `${icon} ${label}`;
        const text = `${groupCaption(displaySenderName)}\n${body}`;
        const sent = await tg.sendMessage(config.telegram.groupId, text, {
          ...tgBase,
          parse_mode: 'HTML',
        });
        saveTgMapping(sent);
        return;
      }

      // ── 10. Location ───────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.LOCATION) {
        let lat: number | undefined;
        let lng: number | undefined;
        try {
          const p = JSON.parse(media.params ?? '{}') as { latitude?: number; longitude?: number };
          lat = p.latitude;
          lng = p.longitude;
        } catch { /* ignore */ }

        if (lat !== undefined && lng !== undefined) {
          // Send as native TG location — shows map preview with Maps button
          const sent = await tg.sendLocation(
            config.telegram.groupId,
            lat,
            lng,
            { ...tgBase } as Parameters<typeof tg.sendLocation>[3],
          );
          if (sent) {
            // Send sender name as a follow-up caption since sendLocation has no HTML caption
            await tg.sendMessage(
              config.telegram.groupId,
              `${groupCaption(displaySenderName)}📍 Vị trí`,
              { ...tgBase, parse_mode: 'HTML' },
            );
          }
          saveTgMapping(sent);
        } else {
          // Fallback: Google Maps link
          const mapsUrl = media.href;
          const body    = `📍 ${linkHtml(mapsUrl, 'Vị trí')}`;
          const text    = formatGroupMsgHtml(displaySenderName, body);
          const sent    = await tg.sendMessage(config.telegram.groupId, text, { ...tgBase, parse_mode: 'HTML' });
          saveTgMapping(sent);
        }
        return;
      }

      // ── 11. Poll ────────────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.POLL) {
        let pollId: number | undefined;
        let question = '';
        let isAnonymous = false;
        let action = '';
        try {
          const p = JSON.parse(media.params ?? '{}') as {
            pollId?: number;
            question?: string;
            isAnonymous?: boolean;
            action?: string;
          };
          pollId      = p.pollId;
          question    = p.question ?? '';
          isAnonymous = p.isAnonymous ?? false;
          action      = media.action ?? '';
        } catch { /* ignore */ }

        console.log(`[ZaloHandler] Poll event: action="${action}" pollId=${pollId}`);

        if (!pollId) return;

        // Fetch full poll details (options + vote counts)
        let pollDetail: Awaited<ReturnType<typeof api.getPollDetail>> | undefined;
        try {
          pollDetail = await api.getPollDetail(pollId);
          console.log(`[ZaloHandler] Poll detail: num_vote=${pollDetail?.num_vote} options=`, pollDetail?.options?.map((o: { content: string; votes: number }) => `${o.content}=${o.votes}`).join(','));
        } catch (e) {
          console.warn('[ZaloHandler] getPollDetail failed:', e);
        }

        const existingEntry = pollStore.getByPollId(pollId);
        console.log(`[ZaloHandler] Poll existingEntry=${existingEntry ? 'found' : 'NOT found'}`);
        type ZaloPollOption = { option_id: number; content: string; votes: number; voted: boolean; voters: string[] };

        if (action === 'create' && !existingEntry) {
          const options: ZaloPollOption[] = pollDetail?.options ?? [];
          if (options.length < 2) {
            // Can't create TG poll with < 2 options, send as text
            const text = `${groupCaption(displaySenderName)}📊 <b>${escapeHtml(question)}</b>\n<i>Cuộc bình chọn mới (${options.length} lựa chọn)</i>`;
            const sent = await tg.sendMessage(config.telegram.groupId, text, { ...tgBase, parse_mode: 'HTML' });
            saveTgMapping(sent);
            return;
          }

          const header = `${displaySenderName} tạo bình chọn`;

          const tgPollMsg = await tg.sendPoll(
            config.telegram.groupId,
            question,
            options.map(o => o.content),
            {
              ...tgBase,
              is_anonymous:        isAnonymous,
              allows_multiple_answers: pollDetail?.allow_multi_choices ?? false,
              question_parse_mode: undefined,
            } as Parameters<typeof tg.sendPoll>[3],
          );

          // Send editable score message below
          const scoreText = buildScoreText(header, pollDetail?.options ?? [], pollDetail?.closed ?? false);
          const tgScoreMsg = await tg.sendMessage(
            config.telegram.groupId,
            scoreText,
            { message_thread_id: topicId, parse_mode: 'HTML' },
          );

          pollStore.save({
            pollId,
            zaloGroupId:  zaloId,
            tgPollMsgId:  tgPollMsg.message_id,
            tgPollUUID:   (tgPollMsg as { poll?: { id?: string } }).poll?.id ?? '',
            tgScoreMsgId: tgScoreMsg.message_id,
            tgThreadId:   topicId,
            options: options.map(o => ({ option_id: o.option_id, content: o.content })),
          });
          saveTgMapping(tgPollMsg);
        } else {
          // ── Vote update (or unknown existing poll after restart) ──────────
          // Small delay so Zalo server has time to record the vote before we fetch
          await new Promise(r => setTimeout(r, 800));
          let updatedDetail = pollDetail;
          try { updatedDetail = await api.getPollDetail(pollId); } catch { /* use existing */ }
          const header = `${displaySenderName} vừa bình chọn`;
          const detailOptions = updatedDetail?.options ?? [];
          const scoreText = buildScoreText(
            header,
            detailOptions.length > 0 ? detailOptions : (existingEntry?.options.map(o => ({ ...o, votes: 0, voted: false, voters: [] })) ?? []),
            updatedDetail?.closed ?? false,
          );
          console.log(`[ZaloHandler] Poll ${pollId} score:`, detailOptions.map((o: { content: string; votes: number }) => `${o.content}=${o.votes}`).join(', '));

          if (existingEntry) {
            try {
              await tg.editMessageText(
                config.telegram.groupId,
                existingEntry.tgScoreMsgId,
                undefined,
                scoreText,
                {
                  parse_mode: 'HTML',
                  reply_markup: updatedDetail?.closed
                    ? { inline_keyboard: [] }
                    : { inline_keyboard: [[{ text: '🔒 Khoá bình chọn', callback_data: `lock_poll:${pollId}` }]] },
                },
              );
              console.log(`[ZaloHandler] Poll ${pollId} score message edited OK`);
            } catch (editErr) {
              console.warn(`[ZaloHandler] Poll ${pollId} edit failed, sending new:`, editErr);
              const newScore = await tg.sendMessage(
                config.telegram.groupId,
                scoreText,
                { message_thread_id: existingEntry.tgThreadId, parse_mode: 'HTML',
                  reply_parameters: { message_id: existingEntry.tgPollMsgId, allow_sending_without_reply: true } },
              );
              pollStore.updateScoreMsg(pollId, newScore.message_id);
            }
          } else {
            // existingEntry lost (bot restarted) — just send score as standalone message
            const sent = await tg.sendMessage(
              config.telegram.groupId,
              scoreText,
              { ...tgBase, parse_mode: 'HTML' },
            );
            saveTgMapping(sent);
          }
        }
        return;
      }

      // ── Fallback ───────────────────────────────────────────────────────────
      // Before fallback: detect contact card by content shape (contactUid field)
      // Zalo sends contact cards as msgType 'chat.forward' with contactUid in content
      {
        const rawContent = msg.data.content;
        const contactUid: string | undefined =
          (typeof rawContent === 'object' && rawContent !== null && 'contactUid' in rawContent)
            ? String((rawContent as Record<string, unknown>).contactUid)
            : (media.contactUid ? String(media.contactUid) : undefined);

        if (contactUid || msgType === ZALO_MSG_TYPES.CONTACT) {
          const uid = contactUid ?? '';
          // Fetch display name from userCache or API
          let contactName = userCache.getName(uid) ?? uid;
          if (uid && contactName === uid) {
            try {
              const resp = await api.getUserInfo(uid) as {
                changed_profiles?: Record<string, { displayName?: string }>;
              };
              contactName = resp?.changed_profiles?.[uid]?.displayName ?? uid;
              if (contactName !== uid) userCache.save(uid, contactName);
            } catch { /* non-fatal */ }
          }
          const qrUrl: string | undefined =
            (typeof rawContent === 'object' && rawContent !== null && 'qrCodeUrl' in rawContent)
              ? String((rawContent as Record<string, unknown>).qrCodeUrl)
              : media.qrCodeUrl;

          const body = `👤 <b>Danh thiếp</b>\nTên: <b>${escapeHtml(contactName)}</b>\nZalo ID: <code>${uid}</code>`;
          const fullText = `${groupCaption(displaySenderName)}\n${body}`;

          if (qrUrl) {
            // Send QR code image + caption
            try {
              const localPath = await downloadToTemp(qrUrl, `qr_${Date.now()}.jpg`);
              const sent = await tg.sendPhoto(
                config.telegram.groupId,
                { source: localPath },
                { ...tgBase, caption: fullText, parse_mode: 'HTML' },
              );
              saveTgMapping(sent);
              await cleanTemp(localPath);
            } catch {
              const sent = await tg.sendMessage(config.telegram.groupId, fullText, { ...tgBase, parse_mode: 'HTML' });
              saveTgMapping(sent);
            }
          } else {
            const sent = await tg.sendMessage(config.telegram.groupId, fullText, { ...tgBase, parse_mode: 'HTML' });
            saveTgMapping(sent);
          }
          return;
        }
      }

      console.log(`[ZaloHandler] Unhandled msgType="${msgType}" content:`, JSON.stringify(msg.data.content));
      const fallback = `${groupCaption(displaySenderName)}\n<i>[${msgType}]</i>`;
      const sentFallback = await tg.sendMessage(config.telegram.groupId, fallback, {
        ...tgBase,
        parse_mode: 'HTML',
      });
      saveTgMapping(sentFallback);
    } catch (err) {
      // Topic bị xoá trên Telegram: ghi nhận gọn một dòng, không in cả chồng lỗi
      if (noteTopicSendError(err, curTopicId)) {
        console.warn(`[ZaloHandler] Topic ${curTopicId ?? '?'} không còn trên Telegram — bỏ tin (zaloId=${msg.threadId})`);
      } else {
        // Ghi kèm hội thoại + loại tin: trước đây chỉ in lỗi trơn, không biết tin nào mất
        console.error(
          `[ZaloHandler] Error (zaloId=${msg.threadId}, type=${msg.type}, msgType=${msg.data?.msgType ?? '?'}, ` +
          `msgId=${msg.data?.msgId ?? '?'}, topic=${curTopicId ?? '?'}):`, err,
        );
      }
    } finally {
      // Mọi đường thoát (return sớm, throw) đều đi qua đây → không rò file tạm.
      raTin(msg.data.msgId);
      void discardEarlyDl();
    }
  });

  // ── Undo (thu hồi tin nhắn) ────────────────────────────────────────────────
  // By design: do NOT delete the mirrored Telegram message when a Zalo
  // message is recalled. We only annotate the original message with a marker
  // so the user can still see history. Comment out the section if you want
  // complete silence (no marker at all).

  api.listener.on('undo', async (undo: any) => {
    try {
      const data = undo?.data;
      // The recalled Zalo message ID
      const zaloMsgId = String(data?.content?.globalMsgId ?? data?.msgId ?? '');
      if (!zaloMsgId) return;

      const tgMsgId = msgStore.getTgMsgIdFuzzy(zaloMsgId);
      if (tgMsgId === undefined) {
        daThuHoi(zaloMsgId);
        console.log(`[ZaloHandler] Undo: no TG mapping for zaloMsgId=${zaloMsgId}`);
        return;
      }

      // Find which topic this message belongs to
      const zaloId = undo?.threadId ?? data?.idTo;
      const type   = (undo?.isGroup ? 1 : 0) as 0 | 1;
      const topicId = store.getTopicByZalo(String(zaloId), type);
      if (topicId === undefined || store.isDead(topicId)) return;

      // DO NOT delete the TG message; just send an annotation as a reply.
      await tg.sendMessage(
        config.telegram.groupId,
        `<i>🗑 (Tin trên Zalo đã được thu hồi — giữ nguyên trên Telegram)</i>`,
        {
          message_thread_id: topicId,
          parse_mode: 'HTML',
          reply_parameters: { message_id: tgMsgId, allow_sending_without_reply: true },
        },
      );
      console.log(`[ZaloHandler] Undo: annotated TG msg ${tgMsgId} (zaloMsgId=${zaloMsgId}) — not deleted`);
    } catch (err) {
      console.error('[ZaloHandler] Undo error:', err);
    }
  });

  // ── Reaction (cảm xúc) ─────────────────────────────────────────────────────
  const REACTION_EMOJI: Record<string, string> = {
    '/-heart':   '❤️',
    '/-strong':  '👍',
    ':>':        '😄',
    ':o':        '😮',
    ':-((':      '😢',
    ':-h':       '😡',
    ':-*':       '😘',
    ":')":       '😂',
    '/-shit':    '💩',
    '/-rose':    '🌹',
    '/-break':   '💔',
    '/-weak':    '👎',
    ';xx':       '🥰',
    ';-/':       '😕',
    ';-)':       '😉',
    '/-fade':    '✨',
    '/-ok':      '👌',
    '/-v':       '✌️',
    '/-thanks':  '🙏',
    '/-punch':   '👊',
    '/-no':      '🙅',
    '/-loveu':   '🤟',
    '--b':       '😞',
    ':((': '😭',
    'x-)':       '😎',
    '_()_':      '🙏',
    '/-bd':      '🎂',
    '/-bome':    '💣',
    '/-beer':    '🍺',
    '/-li':      '☀️',
    '/-share':   '🔁',
    '/-bad':     '😤',
    '':          '❌',  // remove reaction
  };

  api.listener.on('reaction', async (reaction: any) => {
    try {
      const data = reaction?.data;
      const rIcon: string = data?.content?.rIcon ?? '';
      const emoji = REACTION_EMOJI[rIcon] ?? rIcon;

      // If empty reaction icon → user removed reaction; skip notification
      if (!rIcon) return;

      const gMsgIds: Array<{ gMsgID?: string | number }> = data?.content?.rMsg ?? [];
      const zaloMsgId = String(gMsgIds[0]?.gMsgID ?? '');
      if (!zaloMsgId) return;

      const tgMsgId = msgStore.getTgMsgIdFuzzy(zaloMsgId);
      if (tgMsgId === undefined) return;

      const zaloId = reaction?.threadId ?? data?.idTo;
      const type   = (reaction?.isGroup ? 1 : 0) as 0 | 1;
      const topicId = store.getTopicByZalo(String(zaloId), type);
      if (topicId === undefined || store.isDead(topicId)) return;

      const dName = data?.dName ?? data?.uidFrom ?? 'ai đó';

      // NOTE: Removed "auto mirror" block here.
      // Original code re-called api.addReaction() inside this listener for DMs,
      // which created an INFINITE LOOP: any reaction event (including ones the
      // bot itself just made via TG→Zalo) re-triggered this handler, which
      // re-fired addReaction, generating hundreds of reactions per second.
      // TG→Zalo reaction mirroring is already handled in telegram/handler.ts
      // (tgBot.on('message_reaction')), so this block was redundant anyway.

      // Send reaction emoji as a reply to the forwarded TG message
      await tg.sendMessage(
        config.telegram.groupId,
        `${emoji} <b>${escapeHtml(dName)}</b>`,
        {
          message_thread_id: topicId,
          parse_mode: 'HTML',
          reply_parameters: { message_id: tgMsgId, allow_sending_without_reply: true },
        },
      );
    } catch (err) {
      console.error('[ZaloHandler] Reaction error:', err);
    }
  });

  // ── Group events (vào/rời nhóm) ────────────────────────────────────────────

  api.listener.on('group_event', async (event: any) => {
    try {
      const type    = event?.type as string | undefined;
      const data    = event?.data;
      const groupId = String(event?.threadId ?? data?.groupId ?? '');
      if (!groupId) return;

      // ── Poll vote: UPDATE_BOARD with BoardType.Poll ────────────────────────
      if (type === 'update_board' || type === 'remove_board') {
        // groupTopic.params is a JSON string containing poll info
        const rawParams = data?.groupTopic?.params ?? data?.topic?.params ?? '';
        let params: { boardType?: number; pollId?: number } = {};
        try { params = JSON.parse(rawParams); } catch { /* ignore */ }
        // BoardType.Poll = 3
        if (params.boardType === 3 && params.pollId) {
          const pollId = params.pollId;
          console.log(`[ZaloHandler] group_event update_board pollId=${pollId}`);
          const entry = pollStore.getByPollId(pollId);
          if (entry) {
            await new Promise(r => setTimeout(r, 600));
            let detail: Awaited<ReturnType<typeof api.getPollDetail>> | undefined;
            try { detail = await api.getPollDetail(pollId); } catch { /* ignore */ }
            if (detail?.options) {
              const actorName = data?.updateMembers?.[0]?.dName ?? data?.creatorId ?? '';
              const header = actorName ? `${actorName} vừa bình chọn` : 'Cập nhật bình chọn';
              const scoreText = buildScoreText(header, detail.options, detail.closed ?? false);
              console.log(`[ZaloHandler] Poll ${pollId} update:`, detail.options.map((o: { content: string; votes: number }) => `${o.content}=${o.votes}`).join(', '));
              try {
                await tg.editMessageText(
                  config.telegram.groupId,
                  entry.tgScoreMsgId,
                  undefined,
                  scoreText,
                  {
                    parse_mode: 'HTML',
                    reply_markup: detail.closed
                      ? { inline_keyboard: [] }
                      : { inline_keyboard: [[{ text: '🔒 Khoá bình chọn', callback_data: `lock_poll:${pollId}` }]] },
                  },
                );
              } catch {
                const newScore = await tg.sendMessage(
                  config.telegram.groupId,
                  scoreText,
                  { message_thread_id: entry.tgThreadId, parse_mode: 'HTML',
                    reply_parameters: { message_id: entry.tgPollMsgId, allow_sending_without_reply: true },
                    reply_markup: detail.closed
                      ? { inline_keyboard: [] }
                      : { inline_keyboard: [[{ text: '🔒 Khoá bình chọn', callback_data: `lock_poll:${pollId}` }]] } },
                );
                pollStore.updateScoreMsg(pollId, newScore.message_id);
              }
            }
          } else {
            console.log(`[ZaloHandler] update_board pollId=${pollId} not in pollStore (no TG mapping)`);
          }
        }
        return;
      }

      // Only notify for join/leave/remove — skip setting changes, pins, etc.
      const NOTIFY_TYPES = new Set(['join', 'leave', 'remove_member', 'block_member']);
      if (!type || !NOTIFY_TYPES.has(type)) return;

      const topicId = store.getTopicByZalo(groupId, 1 /* Group */);
      if (topicId === undefined || store.isDead(topicId)) return;

      const members: Array<{ dName?: string }> = data?.updateMembers ?? [];
      const names = members.map(m => m.dName ?? '?').join(', ');
      const actor  = data?.creatorId === data?.sourceId ? '' : '';  // unused for now
      void actor;

      let notifText = '';
      if (type === 'join') {
        notifText = `➕ <b>${escapeHtml(names)}</b> đã tham gia nhóm`;
      } else if (type === 'leave') {
        notifText = `➖ <b>${escapeHtml(names)}</b> đã rời nhóm`;
      } else if (type === 'remove_member') {
        notifText = `🚫 <b>${escapeHtml(names)}</b> đã bị xóa khỏi nhóm`;
      } else if (type === 'block_member') {
        notifText = `🔒 <b>${escapeHtml(names)}</b> đã bị chặn khỏi nhóm`;
      }

      if (!notifText) return;

      await tg.sendMessage(
        config.telegram.groupId,
        `<i>${notifText}</i>`,
        { message_thread_id: topicId, parse_mode: 'HTML' },
      );
      console.log(`[ZaloHandler] GroupEvent type=${type} group=${groupId}`);
    } catch (err) {
      if (isThreadNotFoundError(err)) return;   // topic đã xoá — tin thường sẽ lo việc đánh dấu
      console.error('[ZaloHandler] GroupEvent error:', err);
    }
  });
}