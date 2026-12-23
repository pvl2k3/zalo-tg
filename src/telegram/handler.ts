import { ThreadType } from 'zca-js';
import { statSync } from 'fs';

import type { ZaloAPI } from '../zalo/types.js';
import { store, msgStore, userCache, friendsCache, groupsCache, sentMsgStore, pollStore, mediaGroupStore, echoSeenStore } from '../store.js';
import { tgBot, tg } from './bot.js';
import { isBigFileDownloadEnabled, bigFileDisabledReason, downloadBigMessageMedia, isOurOwnTelegramPost } from './mtproto.js';
import { config } from '../config.js';
import { coQuyen } from './quyen.js';
import { downloadToTemp, cleanTemp, convertToM4a, extractVideoThumbnail, reserveTempPath } from '../utils/media.js';
import { escapeHtml, humanSize, stripBridgeHeader, TG_DOWNLOAD_MAX } from '../utils/format.js';
import { sendTimeoutForSize, raceWithTimeout, watchLateSend, SendTimeoutError, SEND_GIVE_UP_MS } from '../utils/send-timeout.js';
import { triggerQRLogin } from '../zalo/client.js';
import type { KetQuaAnh, YeuCauAnh } from '../zalo/rieng-anh.js';
import { ensureGroupMembers } from '../zalo/handler.js';
import {
  runSyncAllJob, runSyncHistoryJob,
  syncAllState as _syncAllState, syncHistoryState as _syncHistoryState,
} from './sync-jobs.js';

// ── Gửi tin có ảnh ─────────────────────────────────────────────────────────

/**
 * Như api.sendMessage, nhưng nick có zCloud thì ảnh đi ở dạng ảnh gốc (xem zalo/rieng-anh.ts).
 * Tin không có ảnh, hoặc nick không có zCloud, thì chạy y như cũ.
 */
async function sendWithPhotos(
  api: ZaloAPI,
  content: Exclude<Parameters<ZaloAPI['sendMessage']>[0], string>,
  zaloId: string,
  threadType: ThreadType,
): ReturnType<ZaloAPI['sendMessage']> {
  const send = (api as unknown as { mmGuiAnh?: (y: YeuCauAnh) => Promise<KetQuaAnh> }).mmGuiAnh;
  if (typeof send !== 'function') return api.sendMessage(content, zaloId, threadType);
  const r = await send({
    tin: content, id: zaloId, nhom: threadType === ThreadType.Group,
    // Tải ảnh gốc lên có khi quá 3 giây: bật lại cờ "đang gửi" sát lúc gửi, và nhớ ngay mã tin,
    // để tin Zalo dội về không bị đưa ngược lên Telegram.
    sapGui: () => sentMsgStore.markSending(zaloId),
    daGui: (msgId) => echoSeenStore.add([String(msgId)]),
  });
  if (r.goc) console.log(`[TG→Zalo] Ảnh gửi ở dạng gốc${r.cach && r.cach !== 'ngay' ? ` (link ảnh: ${r.cach})` : ''}${r.doi === undefined ? '' : r.doi < 0 ? ', máy chủ ảnh chưa cho xem lúc gửi' : `, đợi ảnh ${r.doi} ms`}`);
  else if (r.ly) console.warn(`[TG→Zalo] Ảnh gửi ở dạng HD: ${r.ly}`);
  return r as Awaited<ReturnType<ZaloAPI['sendMessage']>>;
}

// ── Mention resolution helper ──────────────────────────────────────────────

type TgEntity = { type: string; offset: number; length: number; user?: { first_name: string; last_name?: string } };

/**
 * Resolve TG mention entities (or plain-text @Name patterns) in a string
 * to Zalo mention objects. Works for both msg.text+entities and
 * msg.caption+caption_entities.
 */
function resolveTgMentions(
  text: string,
  entities: ReadonlyArray<TgEntity> | undefined,
  /**
   * ID nhóm Zalo đích, hoặc undefined nếu là DM (DM không có mention).
   * Truyền vào để tra tên trong đúng nhóm — tên trùng nhau ("Anh Tuấn") rất
   * phổ biến, tra bảng chung sẽ tag nhầm người ở nhóm khác.
   */
  zaloGroupId: string | undefined,
): Array<{ pos: number; uid: string; len: number }> {
  const result: Array<{ pos: number; uid: string; len: number }> = [];
  if (!zaloGroupId) return result;

  // 1. Named TG entities (@username or text_mention with user object)
  if (entities) {
    for (const e of entities) {
      if (e.type === 'mention') {
        const rawName = text.slice(e.offset + 1, e.offset + e.length); // strip leading @
        const uid = userCache.resolveByName(rawName, zaloGroupId);
        if (uid) result.push({ pos: e.offset, uid, len: e.length });
      } else if (e.type === 'text_mention' && e.user) {
        const rawName = e.user.first_name + (e.user.last_name ? ` ${e.user.last_name}` : '');
        const uid = userCache.resolveByName(rawName, zaloGroupId);
        if (uid) result.push({ pos: e.offset, uid, len: e.length });
      }
    }
  }

  // 2. Plain-text @Name patterns (only if no entity matched above)
  if (result.length === 0) {
    const atPattern = /@([\p{L}\p{N}_]+(?:\s[\p{L}\p{N}_]+){0,3})/gu;
    let m: RegExpExecArray | null;
    while ((m = atPattern.exec(text)) !== null) {
      const captured = m[1];
      if (/^(all|everyone|tất\s*cả)$/i.test(captured)) {
        result.push({ pos: m.index, uid: '-1', len: m[0].length });
        continue;
      }
      const words = captured.split(' ');
      for (let end = words.length; end >= 1; end--) {
        const candidate = words.slice(0, end).join(' ');
        const uid = userCache.resolveByName(candidate, zaloGroupId);
        if (uid) {
          result.push({ pos: m.index, uid, len: ('@' + candidate).length });
          break;
        }
      }
    }
  }

  return result;
}

/** Có ký tự @ trong chuỗi không → mới cần bỏ công nạp danh sách thành viên. */
function hasMentionSyntax(text: string | undefined, entities: ReadonlyArray<TgEntity> | undefined): boolean {
  if (entities?.some(e => e.type === 'mention' || e.type === 'text_mention')) return true;
  return !!text && text.includes('@');
}

function normalizePhoneSearchQuery(query: string): string | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  if (!/^[+()\d.\s-]+$/.test(trimmed)) return null;

  const digitsOnly = trimmed.replace(/\D/g, '');
  if (digitsOnly.length < 9 || digitsOnly.length > 15) return null;

  return digitsOnly;
}

function buildTopicUrl(topicId: number): string {
  const chatId = String(config.telegram.groupId);
  const internalChatId = chatId.startsWith('-100') ? chatId.slice(4) : chatId.replace(/^-/, '');
  return `https://t.me/c/${internalChatId}/${topicId}`;
}

/** Track in-progress QR login so we don't stack multiple flows. */
let qrLoginInProgress = false;

/**
 * Start a Zalo QR login flow and forward the QR image + status messages
 * back to the Telegram chat/topic where /login was sent.
 */
async function handleLoginCommand(
  chatId: number,
  threadId: number | undefined,
  onNewApi: (api: ZaloAPI) => void,
): Promise<void> {
  if (qrLoginInProgress) {
    await tg.sendMessage(
      chatId,
      '⏳ Đang có phiên đăng nhập khác đang chạy. Vui lòng chờ...',
      threadId ? { message_thread_id: threadId } : {},
    );
    return;
  }

  qrLoginInProgress = true;
  const msgOpts = threadId ? { message_thread_id: threadId } : {};

  try {
    await tg.sendMessage(chatId, '🔄 Đang tạo mã QR Zalo...', msgOpts);

    const newApi = await triggerQRLogin({
      onQRReady: async (imagePath) => {
        await tg.sendPhoto(
          chatId,
          { source: imagePath },
          {
            ...msgOpts,
            caption: '📱 Mở ứng dụng <b>Zalo</b> → Cài đặt → Quét mã QR để đăng nhập.',
            parse_mode: 'HTML',
          },
        );
      },
      onExpired: async () => {
        await tg.sendMessage(chatId, '⏰ QR hết hạn, đang tạo mã mới...', msgOpts);
      },
      onScanned: async (displayName) => {
        await tg.sendMessage(
          chatId,
          `✅ Đã quét! Chờ xác nhận từ <b>${displayName}</b>...`,
          { ...msgOpts, parse_mode: 'HTML' },
        );
      },
      onDeclined: async () => {
        await tg.sendMessage(chatId, '❌ Đăng nhập bị từ chối trên điện thoại.', msgOpts);
      },
      onSuccess: async () => {
        await tg.sendMessage(
          chatId,
          '🎉 Đăng nhập Zalo thành công! Bridge đang hoạt động.',
          msgOpts,
        );
      },
    });

    onNewApi(newApi);
  } catch (err) {
    await tg.sendMessage(
      chatId,
      `❌ Đăng nhập thất bại: ${String(err)}`,
      msgOpts,
    ).catch(() => undefined);
  } finally {
    qrLoginInProgress = false;
  }
}

/**
 * Wire up Telegram → Zalo forwarding.
 *
 * @param initialApi  Starting Zalo API (null if not yet logged in).
 * @param onZaloLogin Called with the new API after a successful /login so the
 *                    caller can re-attach the Zalo listener on the fresh API.
 */
export function setupTelegramHandler(
  initialApi: ZaloAPI | null,
  onZaloLogin: (api: ZaloAPI) => Promise<void>,
): (api: ZaloAPI) => void {
  /** Mutable reference so /login can swap in a new API instance. */
  let currentApi: ZaloAPI | null = initialApi;

  /** Exposed setter so index.ts can inject the auto-logged-in API. */
  const setCurrentApi = (api: ZaloAPI) => { currentApi = api; };
  // ── /sync_all & /sync_history ──────────────────────────────────────────────
  // Phần thân của hai tác vụ này nằm ở telegram/sync-jobs.ts (khoảng 670 dòng).
  // Ở đây chỉ còn phần đăng ký lệnh bên dưới.

  // escapeHtml giờ import từ utils/format.ts (bản local trùng tên đã bỏ) để
  // chỉ có MỘT cách escape trong toàn bộ project.
  // ──────────────────────────────────────────────────────────────────────────

  tgBot.command('login', async (ctx) => {
    const isPrivate   = ctx.chat.type === 'private';
    const isFromGroup = ctx.chat.id === config.telegram.groupId;
    if (!isPrivate && !isFromGroup) {
      console.log(`[/login] Bỏ qua từ chat ${ctx.chat.id} (không phải group ${config.telegram.groupId} hoặc DM)`);
      return;
    }
    // Ai biết tên bot cũng nhắn riêng cho bot được. Chưa kiểm quyền mà chạy /login thì người lạ làm rớt phiên
    // Zalo đang chạy, hoặc quét bằng nick của họ rồi chiếm luôn bot.
    if (isPrivate && !(await coQuyen((nhom, nguoi) => tg.getChatMember(nhom, nguoi), config.telegram.groupId, ctx.from?.id))) {
      console.warn(`[/login] Từ chối người dùng ${ctx.from?.id}: không phải quản trị viên của nhóm cầu nối`);
      await ctx.reply('⛔ Chỉ quản trị viên của nhóm cầu nối mới đăng nhập Zalo được.').catch(() => undefined);
      return;
    }
    const threadId = isFromGroup ? ctx.message.message_thread_id : undefined;
    await handleLoginCommand(ctx.chat.id, threadId, (newApi) => {
      currentApi = newApi;
      void onZaloLogin(newApi).catch((e: unknown) => console.error('[/login] onZaloLogin error:', e));
    });
  });

  // /topic – manage bridge topic mappings
  // Usage inside a topic:  /topic info | /topic delete
  // Usage from General:    /topic list
  tgBot.command('topic', async (ctx) => {
    if (ctx.chat.id !== config.telegram.groupId) return;
    const topicId = 'message_thread_id' in ctx.message
      ? (ctx.message.message_thread_id as number | undefined)
      : undefined;
    const arg = (ctx.message.text ?? '').split(/\s+/)[1]?.toLowerCase() ?? '';
    const replyOpts = topicId ? { message_thread_id: topicId } : {};

    if (arg === 'list' || !arg) {
      const all = store.all();
      if (all.length === 0) {
        await tg.sendMessage(config.telegram.groupId, '📭 Chưa có topic nào.', replyOpts);
        return;
      }
      const lines = all.map(e =>
        `• <b>${e.name}</b> — topicId=${e.topicId}, zaloId=${e.zaloId}, type=${e.type === 1 ? 'group' : 'dm'}`,
      );
      await tg.sendMessage(
        config.telegram.groupId,
        `📋 <b>Bridge topics</b> (${all.length}):\n${lines.join('\n')}`,
        { ...replyOpts, parse_mode: 'HTML' },
      );
      return;
    }

    if (!topicId) {
      await tg.sendMessage(
        config.telegram.groupId,
        '⚠️ Lệnh này phải được gửi trong một topic cụ thể.',
        replyOpts,
      );
      return;
    }

    if (arg === 'info') {
      const entry = store.getEntryByTopic(topicId);
      if (!entry) {
        await tg.sendMessage(config.telegram.groupId, '❌ Topic này chưa được map.', replyOpts);
        return;
      }
      await tg.sendMessage(
        config.telegram.groupId,
        `ℹ️ <b>${entry.name}</b>\nzaloId: <code>${entry.zaloId}</code>\ntype: ${entry.type === 1 ? 'group' : 'dm'}`,
        { ...replyOpts, parse_mode: 'HTML' },
      );
      return;
    }

    if (arg === 'delete') {
      const removed = store.remove(topicId);
      if (!removed) {
        await tg.sendMessage(config.telegram.groupId, '❌ Topic này chưa được map.', replyOpts);
        return;
      }
      await tg.sendMessage(
        config.telegram.groupId,
        `🗑️ Đã xoá mapping: <b>${removed.name}</b> (zaloId=${removed.zaloId})`,
        { ...replyOpts, parse_mode: 'HTML' },
      );
      return;
    }

    await tg.sendMessage(
      config.telegram.groupId,
      '❓ Dùng: <code>/topic list</code> | <code>/topic info</code> | <code>/topic delete</code>',
      { ...replyOpts, parse_mode: 'HTML' },
    );
  });

  tgBot.command('recall', async (ctx) => {
    if (ctx.chat.id !== config.telegram.groupId) return;
    // By design: /recall is DISABLED. We do not recall Zalo messages
    // anymore (avoids accidental recalls + keeps Zalo/TG histories independent).
    await ctx.reply(
      'ℹ️ Lệnh /recall đã bị tắt. Tin nhắn trên Zalo và Telegram được giữ độc lập, không thu hồi qua lại.\n\n' +
      'Nếu muốn thu hồi, hãy thu hồi trực tiếp trong app (Zalo trên app Zalo, Telegram bằng cách xóa tin).'
    );
  });

  // ── /sync_all & /sync_cancel ────────────────────────────────────────────────
  // State for the bulk sync job. Only one job may run at a time.
  // Module-scoped to telegram/handler.ts so /sync_cancel can flip the flag.
  tgBot.command('sync_all', async (ctx) => {
    if (ctx.chat.id !== config.telegram.groupId) return;
    if (!currentApi) {
      await ctx.reply('❌ Zalo chưa kết nối. Dùng /login trước.');
      return;
    }
    if (_syncAllState.running) {
      await ctx.reply('⏳ Một tác vụ /sync_all đang chạy. Dùng /sync_cancel để dừng trước.');
      return;
    }

    // Snapshot the api reference at job start. If user re-logins mid-job,
    // we keep using the original to avoid confusing partial-state.
    const api = currentApi;
    _syncAllState.running = true;
    _syncAllState.cancel  = false;

    // Run the job in the background; do NOT await — Telegram command handlers
    // should return quickly so the bot stays responsive to /sync_cancel.
    void runSyncAllJob(api, ctx).finally(() => {
      _syncAllState.running = false;
      _syncAllState.cancel  = false;
    });
  });

  tgBot.command('sync_cancel', async (ctx) => {
    if (ctx.chat.id !== config.telegram.groupId) return;
    if (!_syncAllState.running) {
      await ctx.reply('ℹ️ Không có /sync_all nào đang chạy.');
      return;
    }
    _syncAllState.cancel = true;
    await ctx.reply('🛑 Đã yêu cầu dừng /sync_all. Job sẽ kết thúc sau bước hiện tại…');
  });
  // ────────────────────────────────────────────────────────────────────────────

  // ── /sync_history & /sync_history_cancel ────────────────────────────────────
  // Fetch up to 50 recent messages from EACH group that has a topic in
  // topics.json, and forward any that haven't been synced yet (i.e. msgId
  // not in msgStore). Order: oldest → newest within each group.
  tgBot.command('sync_history', async (ctx) => {
    if (ctx.chat.id !== config.telegram.groupId) return;
    if (!currentApi) {
      await ctx.reply('❌ Zalo chưa kết nối. Dùng /login trước.');
      return;
    }
    if (_syncHistoryState.running) {
      await ctx.reply('⏳ Một tác vụ /sync_history đang chạy. Dùng /sync_history_cancel để dừng trước.');
      return;
    }
    const api = currentApi;
    _syncHistoryState.running = true;
    _syncHistoryState.cancel  = false;
    void runSyncHistoryJob(api, ctx).finally(() => {
      _syncHistoryState.running = false;
      _syncHistoryState.cancel  = false;
    });
  });

  tgBot.command('sync_history_cancel', async (ctx) => {
    if (ctx.chat.id !== config.telegram.groupId) return;
    if (!_syncHistoryState.running) {
      await ctx.reply('ℹ️ Không có /sync_history nào đang chạy.');
      return;
    }
    _syncHistoryState.cancel = true;
    await ctx.reply('🛑 Đã yêu cầu dừng /sync_history. Job sẽ kết thúc sau group hiện tại…');
  });
  // ────────────────────────────────────────────────────────────────────────────

  tgBot.command('search', async (ctx) => {
    if (ctx.chat.id !== config.telegram.groupId) return;
    const threadId = 'message_thread_id' in ctx.message
      ? (ctx.message.message_thread_id as number | undefined)
      : undefined;
    const replyOpts = threadId ? { message_thread_id: threadId } : {};

    const query = (ctx.message.text ?? '').replace(/^\/search(?:@[A-Za-z0-9_]+)?\s*/i, '').trim();
    if (!query) {
      await tg.sendMessage(
        config.telegram.groupId,
        '🔍 Cú pháp: <code>/search Tên hoặc số điện thoại</code>\nHỗ trợ cả <code>/search ...</code> lẫn <code>/search@ten_bot_cua_ban ...</code>.\nVí dụ số: <code>090.000.0000</code> hoặc <code>090 000 0000</code>.',
        { ...replyOpts, parse_mode: 'HTML' },
      );
      return;
    }

    if (!currentApi) { await tg.sendMessage(config.telegram.groupId, '❌ Zalo chưa kết nối', replyOpts); return; }

    const phoneQuery = normalizePhoneSearchQuery(query);
    if (phoneQuery) {
      try {
        const user = await currentApi.findUser(phoneQuery) as {
          uid?: string;
          display_name?: string;
          zalo_name?: string;
        } | undefined;

        if (!user?.uid) {
          await tg.sendMessage(
            config.telegram.groupId,
            `🔍 Không tìm thấy tài khoản Zalo cho số <b>${phoneQuery}</b>.`,
            { ...replyOpts, parse_mode: 'HTML' },
          );
          return;
        }

        const displayName = user.display_name || user.zalo_name || `Zalo ${user.uid}`;
        const existingTopicId = store.getTopicByZalo(user.uid, 0);
        const button: { text: string; callback_data: string } | { text: string; url: string } = existingTopicId !== undefined
          ? { text: `👤 ${displayName} ✅`, url: buildTopicUrl(existingTopicId) }
          : { text: `👤 ${displayName}`, callback_data: `sc:${user.uid}` };

        await tg.sendMessage(
          config.telegram.groupId,
          `📱 Tìm thấy theo số <b>${phoneQuery}</b>:

✅ = đã có topic • Nhấn để mở nếu đã map, hoặc tạo nếu chưa có`,
          {
            ...replyOpts,
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [[button]],
            },
          },
        );
        return;
      } catch (err) {
        console.error('[/search] findUser failed:', err);
        await tg.sendMessage(
          config.telegram.groupId,
          `❌ Lỗi tìm số điện thoại <b>${phoneQuery}</b>: ${err instanceof Error ? err.message : String(err)}`,
          { ...replyOpts, parse_mode: 'HTML' },
        );
        return;
      }
    }

    // Refresh friends cache if stale
    if (!friendsCache.isFresh()) {
      try {
        const raw = await currentApi.getAllFriends() as Array<{ userId: string; displayName: string }> | undefined;
        if (raw) friendsCache.set(raw.map(f => ({ userId: f.userId, displayName: f.displayName })));
      } catch (err) { console.error('[/search] getAllFriends failed:', err); }
    }

    // Refresh groups cache if stale
    if (!groupsCache.isFresh()) {
      try {
        const rawGroups = await currentApi.getAllGroups() as { gridVerMap?: Record<string, string> } | undefined;
        const groupIds = Object.keys(rawGroups?.gridVerMap ?? {});
        if (groupIds.length > 0) {
          // Fetch info in batches of 50
          const BATCH = 50;
          const allGroupInfo: Array<{ groupId: string; name: string; totalMember: number }> = [];
          for (let i = 0; i < groupIds.length; i += BATCH) {
            const batch = groupIds.slice(i, i + BATCH);
            try {
              const info = await currentApi.getGroupInfo(batch) as {
                gridInfoMap?: Record<string, { name: string; totalMember: number }>;
              } | undefined;
              for (const [gid, g] of Object.entries(info?.gridInfoMap ?? {})) {
                allGroupInfo.push({ groupId: gid, name: g.name, totalMember: g.totalMember });
              }
            } catch { /* skip batch on error */ }
          }
          groupsCache.set(allGroupInfo);
        }
      } catch (err) { console.error('[/search] getAllGroups failed:', err); }
    }

    const friendResults = friendsCache.search(query, 8);
    const groupResults  = groupsCache.search(query, 8);

    if (friendResults.length === 0 && groupResults.length === 0) {
      await tg.sendMessage(
        config.telegram.groupId,
        `🔍 Không tìm thấy bạn bè hay nhóm nào có tên chứa "<b>${query}</b>".`,
        { ...replyOpts, parse_mode: 'HTML' },
      );
      return;
    }

    const buttons: Array<Array<{ text: string; callback_data: string } | { text: string; url: string }>> = [];
    for (const f of friendResults) {
      const existingTopicId = store.getTopicByZalo(f.userId, 0);
      const row: Array<{ text: string; callback_data: string } | { text: string; url: string }> = [existingTopicId !== undefined
        ? { text: `👤 ${f.displayName} ✅`, url: buildTopicUrl(existingTopicId) }
        : { text: `👤 ${f.displayName}`, callback_data: `sc:${f.userId}` }];
      buttons.push(row);
    }
    for (const g of groupResults) {
      const existingTopicId = store.getTopicByZalo(g.groupId, 1);
      const row: Array<{ text: string; callback_data: string } | { text: string; url: string }> = [existingTopicId !== undefined
        ? { text: `👥 ${g.name} (${g.totalMember} TV) ✅`, url: buildTopicUrl(existingTopicId) }
        : { text: `👥 ${g.name} (${g.totalMember} TV)`, callback_data: `sg:${g.groupId}` }];
      buttons.push(row);
    }

    const parts: string[] = [`🔍 Kết quả "<b>${query}</b>":`, ''];
    if (friendResults.length > 0) parts.push(`👤 <b>Bạn bè</b> (${friendResults.length}):`);
    if (groupResults.length > 0)  parts.push(`👥 <b>Nhóm</b> (${groupResults.length}):`);
    parts.push('', '✅ = đã có topic • Nhấn để mở nếu đã map, hoặc tạo nếu chưa có');

    await tg.sendMessage(
      config.telegram.groupId,
      parts.join('\n'),
      { ...replyOpts, parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } },
    );
  });

  // /addgroup — list all groups without a topic and let user pick
  tgBot.command('addgroup', async (ctx) => {
    if (ctx.chat.id !== config.telegram.groupId) return;
    const threadId = 'message_thread_id' in ctx.message
      ? (ctx.message.message_thread_id as number | undefined)
      : undefined;
    const replyOpts = threadId ? { message_thread_id: threadId } : {};

    if (!currentApi) { await tg.sendMessage(config.telegram.groupId, '❌ Zalo chưa kết nối', replyOpts); return; }

    // Refresh groups cache if stale
    if (!groupsCache.isFresh()) {
      await tg.sendMessage(config.telegram.groupId, '⏳ Đang tải danh sách nhóm...', replyOpts);
      try {
        const rawGroups = await currentApi.getAllGroups() as { gridVerMap?: Record<string, string> } | undefined;
        const groupIds = Object.keys(rawGroups?.gridVerMap ?? {});
        const BATCH = 50;
        const allGroupInfo: Array<{ groupId: string; name: string; totalMember: number }> = [];
        for (let i = 0; i < groupIds.length; i += BATCH) {
          const batch = groupIds.slice(i, i + BATCH);
          try {
            const info = await currentApi.getGroupInfo(batch) as {
              gridInfoMap?: Record<string, { name: string; totalMember: number }>;
            } | undefined;
            for (const [gid, g] of Object.entries(info?.gridInfoMap ?? {})) {
              allGroupInfo.push({ groupId: gid, name: g.name, totalMember: g.totalMember });
            }
          } catch { /* skip */ }
        }
        groupsCache.set(allGroupInfo);
      } catch (err) {
        console.error('[/addgroup] failed:', err);
        await tg.sendMessage(config.telegram.groupId, '❌ Không lấy được danh sách nhóm.', replyOpts);
        return;
      }
    }

    // Show unmapped groups (no topic yet), sorted by name
    const unmapped = groupsCache.search('', 50)
      .filter(g => store.getTopicByZalo(g.groupId, 1) === undefined)
      .sort((a, b) => a.name.localeCompare(b.name, 'vi'));

    if (unmapped.length === 0) {
      await tg.sendMessage(
        config.telegram.groupId,
        '✅ Tất cả nhóm Zalo đã có topic rồi!',
        replyOpts,
      );
      return;
    }

    const buttons = unmapped.slice(0, 30).map(g => ([{
      text: `👥 ${g.name} (${g.totalMember} TV)`,
      callback_data: `sg:${g.groupId}`,
    }]));

    await tg.sendMessage(
      config.telegram.groupId,
      `📋 <b>Nhóm chưa có topic</b> (${unmapped.length}):\nNhấn để tạo topic:`,
      { ...replyOpts, parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } },
    );
  });

  // ── /addfriend <số điện thoại> ─────────────────────────────────────────────
  tgBot.command('addfriend', async (ctx) => {
    if (ctx.chat.id !== config.telegram.groupId) return;
    const threadId = 'message_thread_id' in ctx.message
      ? (ctx.message.message_thread_id as number | undefined)
      : undefined;
    const replyOpts = threadId ? { message_thread_id: threadId } : {};

    if (!currentApi) {
      await tg.sendMessage(config.telegram.groupId, '❌ Zalo chưa kết nối', replyOpts);
      return;
    }

    const text = ctx.message && 'text' in ctx.message ? ctx.message.text : '';
    const phone = text.split(/\s+/)[1]?.replace(/[^0-9+]/g, '');
    if (!phone) {
      await tg.sendMessage(
        config.telegram.groupId,
        '⚠️ Dùng: <code>/addfriend &lt;số điện thoại&gt;</code>\nVí dụ: <code>/addfriend 0912345678</code>',
        { ...replyOpts, parse_mode: 'HTML' },
      );
      return;
    }

    try {
      const user = await currentApi.findUser(phone) as {
        uid?: string; display_name?: string; zalo_name?: string; avatar?: string;
        globalId?: string;
      } | undefined;

      if (!user?.uid) {
        await tg.sendMessage(
          config.telegram.groupId,
          `❌ Không tìm thấy người dùng với SĐT <code>${phone}</code>`,
          { ...replyOpts, parse_mode: 'HTML' },
        );
        return;
      }

      const name = user.display_name ?? user.zalo_name ?? `UID ${user.uid}`;
      const status = await currentApi.getFriendRequestStatus(user.uid) as {
        is_friend?: number; is_requested?: number; is_requesting?: number;
      } | undefined;

      let statusLine = '';
      if (status?.is_friend) statusLine = '✅ Đã là bạn bè';
      else if (status?.is_requesting) statusLine = '⏳ Đang chờ họ chấp nhận';
      else if (status?.is_requested) statusLine = '📩 Họ đang chờ bạn chấp nhận';

      const keyboard = statusLine ? [] : [[{
        text: `➕ Kết bạn với ${name}`,
        callback_data: `af:${user.uid}`,
      }]];

      await tg.sendMessage(
        config.telegram.groupId,
        `👤 <b>${name}</b>\n📱 ${phone}${statusLine ? `\n${statusLine}` : ''}`,
        {
          ...replyOpts,
          parse_mode: 'HTML',
          ...(keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {}),
        },
      );
    } catch (err) {
      console.error('[/addfriend]', err);
      await tg.sendMessage(config.telegram.groupId, '❌ Lỗi tìm kiếm người dùng.', replyOpts);
    }
  });

  // ── /friendrequests ────────────────────────────────────────────────────────
  tgBot.command('friendrequests', async (ctx) => {
    if (ctx.chat.id !== config.telegram.groupId) return;
    const threadId = 'message_thread_id' in ctx.message
      ? (ctx.message.message_thread_id as number | undefined)
      : undefined;
    const replyOpts = threadId ? { message_thread_id: threadId } : {};

    if (!currentApi) {
      await tg.sendMessage(config.telegram.groupId, '❌ Zalo chưa kết nối', replyOpts);
      return;
    }

    try {
      // Lời mời nhóm đang chờ
      const [sentReqs, groupInvites] = await Promise.all([
        currentApi.getSentFriendRequest() as Promise<Record<string, {
          zaloName: string; displayName: string; fReqInfo: { message: string; time: number };
        }>>,
        currentApi.getGroupInviteBoxList({ invPerPage: 20 }) as Promise<{
          invitations: Array<{
            groupInfo: { groupId: string; name: string; totalMember: number };
            inviterInfo: { dName: string };
            expiredTs: string;
          }>;
          total: number;
        }>,
      ]);

      const parts: string[] = [];

      // Lời mời kết bạn đã gửi
      const sentList = Object.values(sentReqs ?? {});
      if (sentList.length > 0) {
        parts.push(`📤 <b>Lời mời kết bạn đã gửi (${sentList.length})</b>`);
        for (const u of sentList.slice(0, 15)) {
          const name = u.displayName || u.zaloName;
          const msg  = u.fReqInfo?.message ? ` — "${u.fReqInfo.message}"` : '';
          parts.push(`• ${name}${msg}`);
        }
      }

      // Lời mời tham gia nhóm
      const invites = groupInvites?.invitations ?? [];
      if (invites.length > 0) {
        parts.push(`\n📬 <b>Lời mời tham gia nhóm (${invites.length})</b>`);
        const groupButtons: Array<[{ text: string; callback_data: string }]> = [];
        for (const inv of invites.slice(0, 15)) {
          const g   = inv.groupInfo;
          const exp = new Date(Number(inv.expiredTs) * 1000).toLocaleDateString('vi-VN');
          parts.push(`• 👥 <b>${g.name}</b> (${g.totalMember} TV)\n  Mời bởi: ${inv.inviterInfo.dName} · HH: ${exp}`);
          groupButtons.push([{
            text: `✅ Tham gia ${g.name}`,
            callback_data: `jgi:${g.groupId}`,
          }]);
        }

        if (parts.length === 0) parts.push('✅ Không có lời mời nào đang chờ.');

        await tg.sendMessage(
          config.telegram.groupId,
          parts.join('\n'),
          { ...replyOpts, parse_mode: 'HTML', reply_markup: { inline_keyboard: groupButtons } },
        );
        return;
      }

      if (parts.length === 0) parts.push('✅ Không có lời mời nào đang chờ.');
      await tg.sendMessage(config.telegram.groupId, parts.join('\n'), { ...replyOpts, parse_mode: 'HTML' });
    } catch (err) {
      console.error('[/friendrequests]', err);
      await tg.sendMessage(config.telegram.groupId, '❌ Lỗi lấy danh sách lời mời.', replyOpts);
    }
  });

  // ── /joingroup <link> ──────────────────────────────────────────────────────
  tgBot.command('joingroup', async (ctx) => {
    if (ctx.chat.id !== config.telegram.groupId) return;
    const threadId = 'message_thread_id' in ctx.message
      ? (ctx.message.message_thread_id as number | undefined)
      : undefined;
    const replyOpts = threadId ? { message_thread_id: threadId } : {};

    if (!currentApi) {
      await tg.sendMessage(config.telegram.groupId, '❌ Zalo chưa kết nối', replyOpts);
      return;
    }

    const text = ctx.message && 'text' in ctx.message ? ctx.message.text : '';
    const link = text.split(/\s+/)[1]?.trim();
    if (!link) {
      await tg.sendMessage(
        config.telegram.groupId,
        '⚠️ Dùng: <code>/joingroup &lt;link nhóm Zalo&gt;</code>',
        { ...replyOpts, parse_mode: 'HTML' },
      );
      return;
    }

    try {
      // Lấy thông tin nhóm trước (chỉ để hiển thị tên) — KHÔNG được để bước này
      // làm hỏng việc tham gia nhóm.
      //
      // Hai lỗi cũ ở đây, cả hai đều khiến /joingroup gần như luôn thất bại:
      //   1. Gọi getGroupLinkInfo(link) với một CHUỖI, trong khi zca-js cần
      //      object { link }. Tham số sai → hàm ném lỗi → nhảy thẳng xuống
      //      catch và báo "link hết hạn", dù link hoàn toàn hợp lệ.
      //   2. Đọc kết quả ở linkInfo.groupInfo.name, nhưng zca-js trả `name` và
      //      `totalMember` ở NGAY CẤP NGOÀI CÙNG → tên nhóm luôn undefined.
      let groupName: string | undefined;
      let totalMember: number | undefined;
      try {
        const linkInfo = await currentApi.getGroupLinkInfo({ link }) as {
          name?: string; totalMember?: number;
        } | undefined;
        groupName   = linkInfo?.name?.trim() || undefined;
        totalMember = linkInfo?.totalMember;
      } catch (infoErr) {
        console.warn('[/joingroup] getGroupLinkInfo lỗi (vẫn thử tham gia):', infoErr);
      }

      await currentApi.joinGroupLink(link);

      const memberText = totalMember ? ` (${totalMember} TV)` : '';
      await tg.sendMessage(
        config.telegram.groupId,
        groupName
          ? `✅ Đã tham gia nhóm <b>${escapeHtml(groupName)}</b>${memberText}!`
          : '✅ Đã gửi yêu cầu tham gia nhóm thành công!',
        { ...replyOpts, parse_mode: 'HTML' },
      );
      // Invalidate group cache
      groupsCache.set([]);
    } catch (err) {
      console.error('[/joingroup]', err);
      await tg.sendMessage(config.telegram.groupId, '❌ Không thể tham gia nhóm. Link có thể đã hết hạn hoặc không hợp lệ.', replyOpts);
    }
  });

  // ── /leavegroup ─────────────────────────────────────────────────────────────
  // Phải gửi trong topic của nhóm muốn rời. Hiển thị confirm button.
  tgBot.command('leavegroup', async (ctx) => {
    if (ctx.chat.id !== config.telegram.groupId) return;
    const threadId = 'message_thread_id' in ctx.message
      ? (ctx.message.message_thread_id as number | undefined)
      : undefined;
    const replyOpts = threadId ? { message_thread_id: threadId } : {};

    if (!threadId) {
      await tg.sendMessage(
        config.telegram.groupId,
        '⚠️ Hãy gửi lệnh này <b>trong topic của nhóm</b> muốn rời.',
        { ...replyOpts, parse_mode: 'HTML' },
      );
      return;
    }

    const entry = store.getEntryByTopic(threadId);
    if (!entry || entry.type !== 1) {
      await tg.sendMessage(
        config.telegram.groupId,
        '❌ Topic này không phải nhóm Zalo.',
        replyOpts,
      );
      return;
    }

    if (!currentApi) {
      await tg.sendMessage(config.telegram.groupId, '❌ Zalo chưa kết nối', replyOpts);
      return;
    }

    await tg.sendMessage(
      config.telegram.groupId,
      `⚠️ Bạn chắc muốn rời nhóm <b>${entry.name}</b>?\nBot sẽ rời nhóm Zalo và xoá topic này.`,
      {
        ...replyOpts,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[
            { text: '✅ Rời nhóm', callback_data: `lg:${threadId}` },
            { text: '❌ Huỷ',      callback_data: 'lg:cancel'       },
          ]],
        },
      },
    );
  });

  tgBot.on('callback_query', async (ctx) => {
    const data = 'data' in ctx.callbackQuery ? ctx.callbackQuery.data : undefined;

    if (data?.startsWith('lock_poll:')) {
      const pollId = Number(data.slice('lock_poll:'.length));
      const entry = pollStore.getByPollId(pollId);
      if (!entry || !currentApi) {
        await ctx.answerCbQuery('❌ Không tìm thấy bình chọn.');
        return;
      }
      try {
        await doLockPoll(entry, currentApi);
        await ctx.answerCbQuery('✅ Đã khoá bình chọn');
      } catch (err) {
        console.error('[TG→Zalo] lock_poll callback error:', err);
        try { await ctx.answerCbQuery('❌ Lỗi khoá bình chọn'); } catch { /* ignore */ }
      }
      return;
    }

    // ── lg: leave group confirm ──────────────────────────────────────────────
    if (data?.startsWith('lg:')) {
      if (data === 'lg:cancel') {
        await ctx.answerCbQuery('❌ Đã huỷ');
        await ctx.editMessageReplyMarkup(undefined);
        return;
      }
      const topicId = Number(data.slice(3));
      const entry = store.getEntryByTopic(topicId);
      if (!entry || !currentApi) {
        await ctx.answerCbQuery('❌ Không tìm thấy topic');
        return;
      }
      try {
        await currentApi.leaveGroup(entry.zaloId);
        store.remove(topicId);
        groupsCache.set([]);
        await ctx.answerCbQuery('✅ Đã rời nhóm');
        await ctx.editMessageReplyMarkup(undefined);
        // Đóng topic (close = archive, không xoá hẳn để còn lịch sử)
        await tg.closeForumTopic(config.telegram.groupId, topicId)
          .catch(() => undefined);
        await tg.sendMessage(
          config.telegram.groupId,
          `🚪 Đã rời nhóm <b>${entry.name}</b> và đóng topic.`,
          { message_thread_id: topicId, parse_mode: 'HTML' },
        ).catch(() => undefined);
      } catch (err) {
        console.error('[cb/lg]', err);
        await ctx.answerCbQuery('❌ Rời nhóm thất bại');
      }
      return;
    }

    // ── af: send friend request ──────────────────────────────────────────────
    if (data?.startsWith('af:')) {
      const userId = data.slice(3);
      if (!currentApi) { await ctx.answerCbQuery('❌ Zalo chưa kết nối'); return; }
      try {
        await currentApi.sendFriendRequest('Xin chào! Mình muốn kết bạn với bạn 😊', userId);
        await ctx.answerCbQuery('✅ Đã gửi lời mời kết bạn!');
        await ctx.editMessageReplyMarkup(undefined);
      } catch (err) {
        console.error('[cb/af]', err);
        await ctx.answerCbQuery('❌ Gửi lời mời thất bại');
      }
      return;
    }

    // ── jgi: join group from invite box ─────────────────────────────────────
    if (data?.startsWith('jgi:')) {
      const groupId = data.slice(4);
      if (!currentApi) { await ctx.answerCbQuery('❌ Zalo chưa kết nối'); return; }
      try {
        await currentApi.joinGroupInviteBox(groupId);
        await ctx.answerCbQuery('✅ Đã tham gia nhóm!');
        await ctx.editMessageReplyMarkup(undefined);
        groupsCache.set([]);
      } catch (err) {
        console.error('[cb/jgi]', err);
        await ctx.answerCbQuery('❌ Không thể tham gia nhóm');
      }
      return;
    }

    if (!data?.startsWith('sc:') && !data?.startsWith('sg:')) return;

    const isGroup = data.startsWith('sg:');
    const entityId = data.slice(3);
    if (!entityId) { await ctx.answerCbQuery('❌ Dữ liệu không hợp lệ'); return; }
    const threadType: 0 | 1 = isGroup ? 1 : 0;

    // Check if topic already exists
    const existing = store.getTopicByZalo(entityId, threadType);
    if (existing !== undefined) {
      await ctx.answerCbQuery('ℹ️ Topic đã tồn tại');
      const currentThreadId = 'message' in ctx.callbackQuery && ctx.callbackQuery.message && 'message_thread_id' in ctx.callbackQuery.message
        ? (ctx.callbackQuery.message.message_thread_id as number | undefined)
        : undefined;
      await tg.sendMessage(
        config.telegram.groupId,
        `💬 Topic cho ${isGroup ? 'nhóm' : 'người'} này đã có sẵn. Nhấn nút bên dưới để mở.`,
        {
          ...(currentThreadId ? { message_thread_id: currentThreadId } : {}),
          reply_markup: {
            inline_keyboard: [[
              { text: 'Mở topic', url: buildTopicUrl(existing) },
            ]],
          },
        },
      );
      return;
    }

    // Resolve display name
    let displayName: string | undefined;
    if (!isGroup) {
      displayName = friendsCache.search('', 0).find(f => f.userId === entityId)?.displayName;
      if (!displayName) {
        try {
          const resp = await currentApi?.getUserInfo(entityId) as {
            changed_profiles?: Record<string, { displayName?: string }>;
          } | undefined;
          displayName = resp?.changed_profiles?.[entityId]?.displayName;
        } catch { /* ignore */ }
      }
      if (!displayName) displayName = `Zalo ${entityId}`;
    } else {
      displayName = groupsCache.search('', 0).find(g => g.groupId === entityId)?.name;
      if (!displayName) {
        try {
          const info = await currentApi?.getGroupInfo(entityId) as {
            gridInfoMap?: Record<string, { name: string }>;
          } | undefined;
          displayName = info?.gridInfoMap?.[entityId]?.name;
        } catch { /* ignore */ }
      }
      if (!displayName) displayName = `Nhóm ${entityId}`;
    }

    // Create TG forum topic
    try {
      const icon = isGroup ? 0x6FB9F0 : 0xFF93B2;
      const prefix = isGroup ? '👥' : '👤';
      const topic = await tg.createForumTopic(
        config.telegram.groupId,
        `${prefix} ${displayName}`.slice(0, 128),
        { icon_color: icon },
      );
      const topicId = topic.message_thread_id;
      store.set({ topicId, zaloId: entityId, type: threadType, name: displayName });
      console.log(`[search/cb] Created ${isGroup ? 'group' : 'DM'} topic "${displayName}" (topicId=${topicId})`);

      await ctx.answerCbQuery('✅ Đã tạo topic!');
      await tg.sendMessage(
        config.telegram.groupId,
        isGroup
          ? `✅ Đã tạo topic cho nhóm <b>${displayName}</b>.\nTin nhắn từ nhóm sẽ xuất hiện tại đây.`
          : `✅ Đã tạo topic cho <b>${displayName}</b>.\nNhắn tin tại đây để chat với họ qua Zalo.`,
        { message_thread_id: topicId, parse_mode: 'HTML' },
      );
    } catch (err) {
      console.error('[search/cb] createForumTopic failed:', err);
      await ctx.answerCbQuery('❌ Tạo topic thất bại');
    }
  });

  // Bot phải là admin và allowed_updates phải có "message_reaction"
  tgBot.on('message_reaction', async (ctx) => {
    try {
      if (!currentApi) return;
      const update = ctx.messageReaction;
      if (!update) return;

      // Determine which reaction was added (new_reaction - old_reaction)
      type EmojiReaction = { type: 'emoji'; emoji: string };
      const isEmoji = (r: { type: string }): r is EmojiReaction => r.type === 'emoji';
      const oldEmojis = new Set(
        update.old_reaction

          .filter(r => isEmoji(r as any))

          .map(r => (r as any).emoji as string),
      );
      const added = update.new_reaction

        .filter(r => isEmoji(r as any) && !oldEmojis.has((r as any).emoji as string));

      // If nothing was added (only removed), skip
      if (added.length === 0) return;

      const tgEmoji = (added[0] as any).emoji as string;

      // Bảng đủ 73 emoji Telegram cho phép thả (TelegramEmoji, @telegraf/types 4.16.3)
      // → icon reaction Zalo (enum Reactions của zca-js 2.1.2). Zalo không có thì chọn icon gần nghĩa nhất.
      // Khoá đã bỏ ký tự biến thể U+FE0F; khi tra cũng bỏ (TG có lúc gửi "❤️", có lúc "❤").
      const TG_TO_ZALO: Record<string, string> = {
        '👍': '/-strong',   // LIKE
        '👎': '/-weak',     // DISLIKE
        '❤': '/-heart',     // HEART
        '🔥': '/-heart',    // Zalo không có lửa → tim
        '❤‍🔥': '/-heart',   // tim lửa → tim
        '💘': '/-heart',
        '🍓': '/-heart',    // không có → tim
        '🦄': '/-heart',    // không có → tim
        '🎅': '/-heart',    // không có → tim
        '🎄': '/-heart',    // không có → tim
        '☃': '/-heart',     // không có → tim
        '🥰': ';xx',        // LOVE (mắt tim)
        '😍': ';xx',
        '🤗': ';xx',
        '😁': ':>',         // HAHA
        '🤡': ':>',
        '🌚': ':>',
        '🍌': ':>',
        '😈': ':>',
        '👻': ':>',
        '🎃': ':>',
        '🤪': ':>',
        '👾': ':>',
        '🤣': ":')",        // TEARS_OF_JOY
        '🤯': ':o',         // WOW
        '😱': ':o',
        '🤩': ':o',
        '👀': ':o',
        '😢': ':-((',       // CRY
        '😭': ':((',        // VERY_SAD
        '🤬': ':-h',        // ANGRY
        '😡': ':-h',
        '🖕': ':-h',
        '👏': ':handclap',  // HANDCLAP
        '🤔': ';-/',        // CONFUSED
        '🤨': ';-/',
        '🥴': ';-/',
        '🤷': ';-/',
        '🤷‍♂': ';-/',
        '🤷‍♀': ';-/',
        '🎉': '/-bd',       // BIRTHDAY (bánh kem)
        '🤮': '/-bad',      // BAD
        '💩': '/-shit',     // SHIT
        '🙏': '_()_',       // PRAY
        '👌': '/-ok',       // OK
        '💯': '/-ok',
        '🤝': '/-ok',
        '✍': '/-ok',
        '🫡': '/-ok',
        '🕊': '/-v',        // PEACE
        '🥱': '|-)',        // SLEEPY
        '😴': '|-)',
        '🐳': '/-strong',   // không có → like
        '🌭': '/-strong',   // không có → like
        '⚡': '/-strong',   // không có → like
        '🏆': '/-strong',   // không có → like
        '👨‍💻': '/-strong',  // không có → like
        '💊': '/-strong',   // không có → like
        '💔': '/-break',    // BROKEN_HEART
        '😐': ':--|',       // NEUTRAL
        '🗿': ':--|',
        '🍾': '/-beer',     // BEER
        '💋': ':-*',        // KISS
        '😘': ':-*',
        '🤓': '8-)',        // NERD
        '🙈': ';-s',        // EMBARRASSED
        '🙉': ';-s',
        '🙊': ';-x',        // SILENT
        '😇': ';-d',        // BIG_SMILE
        '😨': ';-a',        // AFRAID
        '💅': 'x-)',        // COOL
        '🆒': 'x-)',
        '😎': 'b-)',        // SUNGLASSES
        // Không có trong danh sách thả của TG nhưng giữ lại cho chắc
        '😄': ':>', '😂': ":')", '😮': ':o', '😉': ';-)', '😕': ';-/',
        '✌': '/-v', '👊': '/-punch', '🌹': '/-rose',
      };

      const tgKey = tgEmoji.replace(/️/g, '');
      let zaloIcon = TG_TO_ZALO[tgKey];
      if (!zaloIcon) {
        // Emoji mới/ custom emoji chưa có trong bảng → thả like cho khỏi mất, ghi log để bổ sung
        console.log(`[TG→Zalo] Reaction: chưa map TG emoji "${tgEmoji}" → dùng like`);
        zaloIcon = '/-strong';
      }

      // Look up Zalo quote data for this TG message
      const tgMsgId = update.message_id;
      const quote   = msgStore.getQuote(tgMsgId);
      if (!quote) {
        console.log(`[TG→Zalo] Reaction: no Zalo quote for TG msg ${tgMsgId}`);
        return;
      }

      const { ThreadType } = await import('zca-js');
      const zaloThreadType = quote.threadType === 1 ? ThreadType.Group : ThreadType.User;

      // Truyền CHUỖI icon (không truyền object {rType, source}): zca-js tự tra rType đúng
      // cho từng icon. Trước đây truyền rType: 0 cố định → Zalo luôn hiện 'haha' (rType 0 = HAHA).
      await currentApi.addReaction(
        zaloIcon as any,
        {
          data: { msgId: quote.msgId, cliMsgId: quote.cliMsgId },
          threadId: quote.zaloId,
          type: zaloThreadType,
        },
      );
      console.log(`[TG→Zalo] Reaction "${tgEmoji}" → Zalo "${zaloIcon}" on msg ${quote.msgId}`);
    } catch (err) {
      console.error('[TG→Zalo] Reaction error:', err);
    }
  });

  tgBot.on('message', async (ctx) => {
    try {
      const msg = ctx.message;

      // Tin CHUYỂN TIẾP từ chính bot (chủ forward một tin Zalo sang topic khác):
      // gỡ dòng tên người gửi bot đã gắn, nếu không Zalo nhận thêm một tin chữ
      // "Nguyễn Văn An" đứng trước file. Xem stripBridgeHeader().
      {
        const m = msg as unknown as {
          forward_origin?: { type?: string; sender_user?: { id?: number } };
          text?: string; entities?: TgEntity[];
          caption?: string; caption_entities?: TgEntity[];
        };
        const botId = ctx.botInfo?.id;
        if (botId !== undefined && m.forward_origin?.type === 'user' && m.forward_origin.sender_user?.id === botId) {
          if (typeof m.caption === 'string') {
            const s = stripBridgeHeader(m.caption, m.caption_entities);
            if (s.text !== m.caption) {
              console.log(`[TG→Zalo] Tin chuyển tiếp từ bot — gỡ dòng tên người gửi khỏi chú thích (msgId=${msg.message_id})`);
              if (s.text) { m.caption = s.text; m.caption_entities = s.entities; }
              else { delete m.caption; delete m.caption_entities; }
            }
          } else if (typeof m.text === 'string') {
            const s = stripBridgeHeader(m.text, m.entities);
            // Tin chữ chỉ gỡ khi còn lại nội dung — không bao giờ biến thành tin rỗng
            if (s.text && s.text !== m.text) { m.text = s.text; m.entities = s.entities; }
          }
        }
      }
      // Only handle messages from our bridge group
      if (ctx.chat.id !== config.telegram.groupId) return;

      // ── CHẶN PHÁT LẠI TIN CŨ ─────────────────────────────────────────────
      // Telegram GIỮ LẠI các tin bot chưa xử lý và phát lại hết ngay khi bot
      // khởi động. Không chặn thì tin cũ hàng giờ trước bị đẩy sang Zalo.
      // Tin cũ quá thì bỏ, không chuyển tiếp nữa.
      //
      // Vẫn cho qua tin trong vòng vài phút, để khởi động lại nhanh không làm
      // mất tin đang trao đổi dở.
      const msgAgeSec = msg.date ? Math.floor(Date.now() / 1000) - msg.date : 0;
      if (msgAgeSec > config.telegram.maxMessageAgeSec) {
        console.warn(
          `[TG→Zalo] BỎ QUA tin cũ ${Math.round(msgAgeSec / 60)} phút tuổi ` +
          `(msgId=${msg.message_id}) — tránh dội tin cũ vào Zalo sau khi khởi động lại`,
        );
        return;
      }

      // Must originate from a topic (all bridged conversations live in topics)
      const topicId =
        'message_thread_id' in msg ? (msg.message_thread_id as number | undefined) : undefined;
      if (!topicId) return;

      // ── CHẶN VÒNG LẶP ────────────────────────────────────────────────────
      // File lớn từ Zalo được bot đăng lên Telegram bằng TÀI KHOẢN CÁ NHÂN,
      // nên nó hiện ra y như một tin do người dùng gửi. Nếu không chặn ở đây,
      // bot sẽ chuyển nó ngược về Zalo, Zalo dội lại, và file nhân đôi ở cả
      // hai bên. Đây là lỗi đã xảy ra thật với file 72 MB.
      //
      // Chỉ bỏ qua ĐÚNG những tin do bot tự đăng — người dùng vẫn tự gửi file
      // từ Telegram sang Zalo bình thường.
      if (isOurOwnTelegramPost(msg)) {
        console.log(
          `[TG→Zalo] Bỏ qua tin do chính bot đăng bằng tài khoản lớn ` +
          `(msgId=${msg.message_id}) — tránh gửi vòng lại Zalo`,
        );
        return;
      }

      // Zalo not connected yet
      if (!currentApi) {
        console.warn('[TG→Zalo] currentApi is null – Zalo not connected. Ignoring message.');
        return;
      }

      // Capture api reference so closures below always use the same instance
      const api = currentApi;

      // Look up the corresponding Zalo conversation
      const entry = store.getEntryByTopic(topicId);
      if (!entry) {
        console.warn(`[TG→Zalo] No Zalo mapping for topicId=${topicId}`);
        return;
      }

      const { zaloId } = entry;
      // Ensure numeric value is correctly mapped to ThreadType enum at runtime
      const threadType: ThreadType = entry.type === 1 ? ThreadType.Group : ThreadType.User;

      // Helper: send TG error notification back to the same topic
      const notifyError = async (action: string, err: unknown) => {
        const errMsg = err instanceof Error ? err.message : String(err);
        const code = (err as { code?: number }).code;
        console.error(`[TG→Zalo] ${action} failed (zaloId=${zaloId}, type=${threadType}):`, err);

        // Provide a friendlier explanation for common Zalo error codes
        let hint = '';
        if (code === 114) {
          hint = threadType === ThreadType.User
            ? '\n💡 <i>Zalo từ chối: chưa kết bạn hoặc người dùng đã bật giới hạn tin nhắn từ người lạ.</i>'
            : '\n💡 <i>Zalo từ chối tham số (code 114).</i>';
        } else if (code === -216) {
          hint = '\n💡 <i>Phiên đăng nhập Zalo hết hạn. Dùng /login để đăng nhập lại.</i>';
        }

        await tg
          .sendMessage(
            config.telegram.groupId,
            `⚠️ Gửi thất bại: <b>${escapeHtml(action)}</b>\n<code>${escapeHtml(errMsg)}${code != null ? ` (code ${code})` : ''}</code>${hint}`,
            { message_thread_id: topicId, parse_mode: 'HTML' },
          )
          .catch(() => undefined);
      };

      if ('text' in msg && msg.text) {
        // Skip bot commands that were already handled above
        if (msg.text.startsWith('/')) return;
        console.log(`[TG→Zalo] sendMessage → zaloId=${zaloId} type=${threadType} text="${msg.text.slice(0, 80)}"`);
        // Look up Zalo quote data if this TG message is a reply
        const replyToMsgId = msg.reply_to_message?.message_id;
        const zaloQuote = replyToMsgId !== undefined ? msgStore.getQuote(replyToMsgId) : undefined;

        const textEntities = ('entities' in msg ? msg.entities : undefined) as ReadonlyArray<TgEntity> | undefined;
        // Chỉ nạp danh sách thành viên khi tin thật sự có @mention — tránh gọi
        // API Zalo thừa cho mọi tin nhắn thường.
        if (entry.type === 1 && hasMentionSyntax(msg.text, textEntities) && !userCache.hasGroup(zaloId)) {
          await ensureGroupMembers(api, zaloId);
        }
        const zaloMentions = resolveTgMentions(
          msg.text,
          textEntities,
          entry.type === 1 ? zaloId : undefined,
        );

        sentMsgStore.markSending(zaloId);
        try {
          const sendResult = await api.sendMessage(
            {
              msg: msg.text,
              ...(zaloQuote ? { quote: zaloQuote } : {}),
              ...(zaloMentions.length ? { mentions: zaloMentions } : {}),
            },
            zaloId,
            threadType,
          ).catch(async (err: unknown) => {
            // Code 114 often means the quote data is incompatible (e.g. quoting
            // a media message whose content structure differs from what zca-js
            // expects). Retry without the quote so the text still goes through.
            if ((err as { code?: number }).code === 114 && zaloQuote) {
              console.warn('[TG→Zalo] code 114 with quote, retrying without quote');
              return api.sendMessage(
                {
                  msg: msg.text,
                  ...(zaloMentions.length ? { mentions: zaloMentions } : {}),
                },
                zaloId,
                threadType,
              );
            }
            throw err;
          });
          const zaloMsgId = sendResult?.message?.msgId;
          // Try to also extract a secondary ID — Zalo's listener echo may report
          // a different ID than what the send HTTP returned, so indexing by both
          // protects against echo leaking through to TG as duplicate messages.
          const sendResultLoose = sendResult as unknown as {
            message?: { msgId?: string | number; cliMsgId?: string | number };
          } | null | undefined;
          const altId = sendResultLoose?.message?.cliMsgId;
          if (zaloMsgId !== undefined) {
            sentMsgStore.save(msg.message_id, {
              msgId: zaloMsgId,
              ...(altId !== undefined ? { msgIdAlt: altId } : {}),
              zaloId,
              threadType,
            });
          }
        } catch (err) {
          await notifyError('sendMessage', err);
        } finally {
          sentMsgStore.unmarkSending(zaloId);
        }
        return;
      }

      // helper: download TG file → send via uploadAttachment → cleanup
      const TG_FILE_LIMIT = TG_DOWNLOAD_MAX;

      /** Báo không lấy được file, kèm hướng dẫn bật tài khoản lớn nếu chưa bật. */
      const notifyTooBig = async (filename: string, sizeBytes?: number) => {
        const reason = bigFileDisabledReason();
        const hint = reason
          ? `\n💡 <i>Muốn gửi file tới 2 GB: ${escapeHtml(reason)}</i>`
          : '';
        await notifyError(
          `sendAttachment(${filename})`,
          new Error(
            `File (${humanSize(sizeBytes)}) vượt giới hạn ${humanSize(TG_DOWNLOAD_MAX)} ` +
            `mà bot Telegram được phép tải xuống${hint ? '' : ' — và tài khoản lớn cũng tải hụt'}`,
          ),
        );
        if (hint) {
          await tg.sendMessage(config.telegram.groupId, hint.trim(), {
            message_thread_id: topicId, parse_mode: 'HTML',
          }).catch(() => undefined);
        }
      };

      /**
       * Lấy một file từ Telegram về máy, tự chọn đường phù hợp:
       *   ≤ 20 MB → dùng bot (nhanh, đơn giản)
       *   > 20 MB → nhờ tài khoản cá nhân qua MTProto (tới 2 GB)
       *
       * Trả null nếu không lấy được (đã tự báo lỗi vào topic).
       */
      const fetchTgFileToTemp = async (
        fileId: string,
        filename: string,
        fileSize?: number,
      ): Promise<string | null> => {
        const tooBigForBot = fileSize !== undefined && fileSize > TG_FILE_LIMIT;

        if (!tooBigForBot) {
          try {
            const link = await tg.getFileLink(fileId);
            return await downloadToTemp(link.toString(), filename, { preserveName: true });
          } catch (err: unknown) {
            // Telegram chỉ báo "file is too big" khi thật sự vượt hạn mức —
            // lúc này mới cần tới tài khoản lớn.
            const isTooBig = err instanceof Error && err.message.includes('file is too big');
            if (!isTooBig) throw err;
          }
        }

        // Đường file lớn: tài khoản cá nhân lấy lại chính TIN NHẮN này rồi tải
        // phần đính kèm. (file_id là của riêng bot nên tài khoản dùng không được.)
        if (!isBigFileDownloadEnabled()) { await notifyTooBig(filename, fileSize); return null; }

        console.log(`[TG→Zalo] File lớn (${humanSize(fileSize)}) — chuyển sang tài khoản lớn: ${filename}`);
        const dest = reserveTempPath(filename);
        const got = await downloadBigMessageMedia(ctx.chat.id, msg.message_id, dest);
        if (!got) { await notifyTooBig(filename, fileSize); return null; }
        return got;
      };

      const sendAttachment = async (
        fileId: string,
        filename: string,
        fileSize?: number,
        caption?: string,
        captionMentions?: Array<{ pos: number; uid: string; len: number }>,
      ) => {
        // Pass Zalo quote if the TG message is a reply to a forwarded Zalo message
        const replyToMsgId = 'reply_to_message' in msg
          ? (msg as { reply_to_message?: { message_id: number } }).reply_to_message?.message_id
          : undefined;
        const zaloQuote = replyToMsgId !== undefined ? msgStore.getQuote(replyToMsgId) : undefined;

        const localPath = await fetchTgFileToTemp(fileId, filename, fileSize);
        if (!localPath) return;

        // Ghi nhận file này để lát nữa Zalo dội về thì nhận ra ngay.
        // Cờ markSending() chỉ sống 3 giây — không đủ cho file lớn (gửi mất
        // 6-20 giây), đó là lý do file 72 MB từng bị đưa ngược lên Telegram.
        let _sentSize = 0;
        try { _sentSize = statSync(localPath).size; } catch { /* không có cỡ thì khớp theo tên */ }
        sentMsgStore.markSentFile(zaloId, filename, _sentSize);
        sentMsgStore.markSending(zaloId);

        // Mốc chờ theo cỡ file (mốc cố định 30 giây thì file lớn bị báo hỏng oan).
        // Hết mốc thì lần gửi VẪN chạy tiếp (không huỷ được) → không xoá file tạm, theo dõi tới khi
        // Zalo trả lời rồi báo lại. Xem src/utils/send-timeout.ts.
        const sendTimeoutMs = sendTimeoutForSize(_sentSize);
        const startedAt = Date.now();
        let lastAttempt: Promise<unknown> | undefined;
        let lateWatch = false;
        const withTimeout = <T>(p: Promise<T>) => { lastAttempt = p; return raceWithTimeout(p, sendTimeoutMs); };

        type AttachSendResult = { message?: { msgId?: number } | null; attachment?: Array<{ msgId?: number }> };
        const recordResult = (sendResult: AttachSendResult) => {
          const zaloMsgId = sendResult?.message?.msgId ?? sendResult?.attachment?.[0]?.msgId;
          const sendResultLoose = sendResult as unknown as {
            message?:    { cliMsgId?: string | number };
            attachment?: Array<{ cliMsgId?: string | number }>;
          };
          const altId = sendResultLoose?.message?.cliMsgId ?? sendResultLoose?.attachment?.[0]?.cliMsgId;
          if (zaloMsgId !== undefined) {
            sentMsgStore.save(msg.message_id, {
              msgId: zaloMsgId,
              ...(altId !== undefined ? { msgIdAlt: altId } : {}),
              zaloId,
              threadType,
            });
          }
        };

        try {
          console.log(`[TG→Zalo] Sending ${filename} (${humanSize(_sentSize)}, chờ tối đa ${Math.round(sendTimeoutMs / 1000)}s) → zaloId=${zaloId} type=${threadType}`);

          // zca-js splits internally when msg is non-empty + quote is set:
          //   1) sends caption+quote as text (reply indicator in Zalo)
          //   2) sends attachment without quote
          // When no caption, skip the quote — adding a placeholder text just to
          // carry the quote would create visible noise in the conversation.
          const effectiveCaption = caption ?? '';

          const sendResult = await withTimeout(sendWithPhotos(api,
            {
              msg: effectiveCaption,
              attachments: [localPath],
              ...(effectiveCaption.length && zaloQuote ? { quote: zaloQuote } : {}),
              ...(captionMentions?.length ? { mentions: captionMentions } : {}),
            },
            zaloId,
            threadType,
          )).catch(async (err: unknown) => {
            // Code 114 with quote: quote data incompatible with this message type.
            // Retry without quote so the attachment still goes through.
            if ((err as { code?: number }).code === 114) {
              console.warn('[TG→Zalo] code 114 on attachment+quote, retrying without quote');
              return withTimeout(sendWithPhotos(api,
                {
                  msg: effectiveCaption,
                  attachments: [localPath],
                  ...(captionMentions?.length ? { mentions: captionMentions } : {}),
                },
                zaloId,
                threadType,
              ));
            }
            throw err;
          }) as AttachSendResult;

          recordResult(sendResult);
          console.log(`[TG→Zalo] Send OK (${Math.round((Date.now() - startedAt) / 1000)}s): ${filename}`);
        } catch (err) {
          if (err instanceof SendTimeoutError && lastAttempt) {
            lateWatch = true;
            const attempt = lastAttempt;
            const secs = Math.round(err.ms / 1000);
            const giveUpMin = Math.round(SEND_GIVE_UP_MS / 60_000);
            console.warn(`[TG→Zalo] ${filename}: quá ${secs}s Zalo chưa xác nhận — chờ tiếp (tối đa ${giveUpMin} phút từ lúc gửi)`);
            await tg.sendMessage(
              config.telegram.groupId,
              `⏳ <b>${escapeHtml(filename)}</b> (${humanSize(_sentSize)}): sau ${secs} giây Zalo chưa xác nhận. ` +
              `Bot vẫn đang chờ (tối đa ${giveUpMin} phút) và sẽ báo lại. <b>Đừng gửi lại vội</b> — kẻo thành 2 bản.`,
              { message_thread_id: topicId, parse_mode: 'HTML' },
            ).catch(() => undefined);
            // Dấu "file vừa gửi" chỉ sống 5 phút — làm mới trong lúc chờ để tin file dội về
            // không bị đẩy ngược lên Telegram.
            const refresh = setInterval(() => sentMsgStore.markSentFile(zaloId, filename, _sentSize), 4 * 60_000);
            void watchLateSend(attempt, SEND_GIVE_UP_MS - (Date.now() - startedAt), {
              onDone: async (v) => {
                recordResult(v as AttachSendResult);
                const s = Math.round((Date.now() - startedAt) / 1000);
                console.log(`[TG→Zalo] Send OK (muộn, ${s}s): ${filename}`);
                await tg.sendMessage(
                  config.telegram.groupId,
                  `✅ <b>${escapeHtml(filename)}</b> đã tới Zalo (mất ${s} giây).`,
                  { message_thread_id: topicId, parse_mode: 'HTML' },
                ).catch(() => undefined);
              },
              onFail: (e) => notifyError(`sendAttachment(${filename})`, e),
              onGiveUp: () => notifyError(
                `sendAttachment(${filename})`,
                new Error(`Quá ${giveUpMin} phút Zalo không xác nhận — coi như hỏng. Xem trên Zalo, chưa có thì gửi lại.`),
              ),
              cleanup: async () => { clearInterval(refresh); await cleanTemp(localPath); },
            });
          } else {
            await notifyError(`sendAttachment(${filename})`, err);
          }
        } finally {
          sentMsgStore.unmarkSending(zaloId);
          if (!lateWatch) await cleanTemp(localPath);
        }
      };

      // Helper: extract caption + resolved mentions from any media message
      const getCaptionMentions = async () => {
        const cap = ('caption' in msg ? (msg as { caption?: string }).caption : undefined);
        const capEntities = ('caption_entities' in msg
          ? (msg as { caption_entities?: ReadonlyArray<TgEntity> }).caption_entities
          : undefined);
        if (entry.type === 1 && hasMentionSyntax(cap, capEntities) && !userCache.hasGroup(zaloId)) {
          await ensureGroupMembers(api, zaloId);
        }
        const capMentions = cap
          ? resolveTgMentions(cap, capEntities, entry.type === 1 ? zaloId : undefined)
          : undefined;
        return { cap, capMentions };
      };

      // Helper: flush a media group — download all files and send as single Zalo message
      const flushMediaGroup = async (
        items: import('../store.js').MediaGroupItem[],
        meta: { topicId: number; zaloId: string; threadType: 0 | 1; replyToMsgId?: number },
      ) => {
        const replyMsgId = meta.replyToMsgId;
        const zaloQuote = replyMsgId !== undefined ? msgStore.getQuote(replyMsgId) : undefined;
        const caption = items[0]?.caption ?? '';
        const capMentions = items[0]?.captionMentions;
        const localPaths: string[] = [];
        /** Giữ song song với localPaths để map lại tgMsgId theo đúng thứ tự. */
        const sentItems: import('../store.js').MediaGroupItem[] = [];
        try {
          for (const item of items) {
            if ((item.fileSize ?? 0) > 20 * 1024 * 1024) continue; // skip oversized
            let fileLink: URL;
            try { fileLink = await tg.getFileLink(item.fileId); }
            catch { continue; }
            localPaths.push(await downloadToTemp(fileLink.toString(), item.fname, { preserveName: true }));
            sentItems.push(item);
          }
          if (localPaths.length === 0) return;

          // Đánh dấu ĐANG GỬI trước khi gọi Zalo — nếu không, echo của album
          // quay về listener và bị coi là tin mới → ảnh hiện 2 lần trên Telegram.
          sentMsgStore.markSending(meta.zaloId);
          let sendResult;
          try {
            sendResult = await sendWithPhotos(api,
              {
                msg: caption,
                attachments: localPaths,
                ...(zaloQuote ? { quote: zaloQuote } : {}),
                ...(capMentions?.length ? { mentions: capMentions } : {}),
              },
              meta.zaloId,
              meta.threadType === 1 ? ThreadType.Group : ThreadType.User,
            );
          } finally {
            sentMsgStore.unmarkSending(meta.zaloId);
          }

          // Lưu MỌI msgId mà Zalo trả về (1 msgId cho mỗi attachment) để chặn
          // echo chắc chắn, kể cả khi listener báo id của phần tử thứ n.
          const attachments = (sendResult as { attachment?: Array<{ msgId?: string | number; cliMsgId?: string | number }> })?.attachment ?? [];
          const rootMsgId   = sendResult?.message?.msgId;
          const firstTgId   = sentItems[0]?.tgMsgId;
          let saved = 0;

          for (let i = 0; i < attachments.length; i++) {
            const msgId = attachments[i]?.msgId;
            if (msgId === undefined) continue;
            const tgMsgId = sentItems[i]?.tgMsgId ?? firstTgId;
            if (tgMsgId === undefined) continue;
            sentMsgStore.save(tgMsgId, {
              msgId,
              ...(attachments[i]?.cliMsgId !== undefined ? { msgIdAlt: attachments[i]!.cliMsgId } : {}),
              zaloId: meta.zaloId,
              threadType: meta.threadType,
            });
            saved++;
          }
          if (rootMsgId !== undefined && firstTgId !== undefined) {
            sentMsgStore.save(firstTgId, { msgId: rootMsgId, zaloId: meta.zaloId, threadType: meta.threadType });
            saved++;
          }
          console.log(`[TG→Zalo] Media group sent: ${localPaths.length} files, đã map ${saved} msgId (chống echo)`);
        } catch (err) {
          console.error('[TG→Zalo] Media group send failed:', err);
        } finally {
          for (const lp of localPaths) await cleanTemp(lp);
        }
      };

      // Capture api reference for closures (already defined above but re-alias for flush closure)
      const _api = api;

      if ('photo' in msg && msg.photo && msg.photo.length > 0) {
        const photo = msg.photo[msg.photo.length - 1]!;
        const { cap, capMentions } = await getCaptionMentions();
        const mediaGroupId = ('media_group_id' in msg ? (msg as { media_group_id?: string }).media_group_id : undefined);
        if (mediaGroupId) {
          const replyToMsgId = msg.reply_to_message?.message_id;
          mediaGroupStore.add(
            mediaGroupId,
            { fileId: photo.file_id, fname: 'photo.jpg', fileSize: photo.file_size, caption: cap, captionMentions: capMentions, tgMsgId: msg.message_id },
            { topicId, zaloId, threadType: entry.type, replyToMsgId },
            (items, meta) => { void flushMediaGroup(items, meta); },
          );

          void _api; // keep reference
          return;
        }
        await sendAttachment(photo.file_id, 'photo.jpg', photo.file_size, cap, capMentions);
        return;
      }

      if ('animation' in msg && msg.animation) {
        const fname = msg.animation.file_name ?? 'animation.gif';
        const { cap, capMentions } = await getCaptionMentions();
        await sendAttachment(msg.animation.file_id, fname, msg.animation.file_size, cap, capMentions);
        return;
      }

      if ('document' in msg && msg.document) {
        const doc   = msg.document;
        const fname = doc.file_name ?? `file_${Date.now()}.bin`;
        const { cap, capMentions } = await getCaptionMentions();
        await sendAttachment(doc.file_id, fname, doc.file_size, cap, capMentions);
        return;
      }

      if ('video' in msg && msg.video) {
        const vid   = msg.video;
        const fname = vid.file_name?.endsWith('.mp4') ? vid.file_name : `video_${Date.now()}.mp4`;
        const { cap, capMentions } = await getCaptionMentions();
        const mediaGroupId = ('media_group_id' in msg ? (msg as { media_group_id?: string }).media_group_id : undefined);
        if (mediaGroupId) {
          const replyToMsgId = msg.reply_to_message?.message_id;
          mediaGroupStore.add(
            mediaGroupId,
            { fileId: vid.file_id, fname, fileSize: vid.file_size, caption: cap, captionMentions: capMentions, tgMsgId: msg.message_id },
            { topicId, zaloId, threadType: entry.type, replyToMsgId },
            (items, meta) => { void flushMediaGroup(items, meta); },
          );
          return;
        }

        // Tải video về (tự chọn bot hay tài khoản lớn) → đẩy lên CDN Zalo →
        // gửi dạng video xem được ngay trong Zalo.
        const localVideoPath = await fetchTgFileToTemp(vid.file_id, fname, vid.file_size);
        if (!localVideoPath) return;
        let localThumbPath: string | undefined;
        try {
          // Extract first frame as thumbnail
          try { localThumbPath = await extractVideoThumbnail(localVideoPath); } catch { /* no thumb */ }

          // Upload video to Zalo CDN

          const videoUploads: any[] = await api.uploadAttachment([localVideoPath], zaloId, threadType);
          const videoUpload = videoUploads?.find((r: { fileType?: string }) => r.fileType === 'video') as
            { fileUrl?: string } | undefined;

          if (!videoUpload?.fileUrl) {
            // Fallback: send as file attachment
            await sendAttachment(vid.file_id, fname, vid.file_size, cap, capMentions);
            return;
          }

          // Upload thumbnail image to Zalo CDN
          let thumbUrl = videoUpload.fileUrl; // worst-case: same URL (shows broken thumb but video works)
          if (localThumbPath) {
            try {

              const thumbUploads: any[] = await api.uploadAttachment([localThumbPath], zaloId, threadType);
              const tu = thumbUploads?.[0] as { normalUrl?: string } | undefined;
              if (tu?.normalUrl) thumbUrl = tu.normalUrl;
            } catch { /* keep fallback thumbUrl */ }
          }

          sentMsgStore.markSending(zaloId);
          try {

            const result = await (api.sendVideo as (...a: any[]) => Promise<{ msgId?: number }>)(
              {
                videoUrl:     videoUpload.fileUrl,
                thumbnailUrl: thumbUrl,
                width:        vid.width,
                height:       vid.height,
                duration:     (vid.duration ?? 0) * 1000,
                msg:          cap ?? '',
              },
              zaloId,
              threadType,
            );
            if (result?.msgId !== undefined) {
              const resultLoose = result as unknown as { msgId?: string | number; cliMsgId?: string | number };
              const altId = resultLoose?.cliMsgId;
              sentMsgStore.save(msg.message_id, {
                msgId: result.msgId,
                ...(altId !== undefined ? { msgIdAlt: altId } : {}),
                zaloId,
                threadType,
              });
            }
          } finally {
            sentMsgStore.unmarkSending(zaloId);
          }
        } catch (err) {
          console.error('[TG→Zalo] sendVideo failed, fallback to attachment:', err);
          // Fallback: send as regular file
          try { await sendAttachment(vid.file_id, fname, vid.file_size, cap, capMentions); } catch { /* ignore */ }
        } finally {
          await cleanTemp(localVideoPath);
          if (localThumbPath) await cleanTemp(localThumbPath);
        }
        return;
      }

      if ('voice' in msg && msg.voice) {
        // Tin thoại Telegram luôn nhỏ (OGG Opus dưới 1 phút) nên gần như không
        // bao giờ chạm hạn mức, nhưng vẫn đi qua cùng một cửa cho nhất quán.
        const oggPath = await fetchTgFileToTemp(msg.voice.file_id, `voice_${Date.now()}.ogg`, msg.voice.file_size);
        if (!oggPath) return;
        let m4aPath: string | undefined;
        try {
          m4aPath = await convertToM4a(oggPath);
          // Upload to Zalo CDN to get a voiceUrl
          const uploaded = await api.uploadAttachment(m4aPath, zaloId, threadType) as Array<{ fileUrl?: string }>;
          const voiceUrl = uploaded[0]?.fileUrl;
          if (!voiceUrl) throw new Error('No fileUrl from uploadAttachment');
          console.log(`[TG→Zalo] Sending voice → ${voiceUrl}`);
          await api.sendVoice({ voiceUrl }, zaloId, threadType);
          console.log(`[TG→Zalo] Voice sent OK`);
        } catch (err) {
          console.error('[TG→Zalo] Voice convert/send failed, falling back to file:', err);
          await sendAttachment(msg.voice.file_id, `voice_${Date.now()}.ogg`);
        } finally {
          await cleanTemp(oggPath);
          if (m4aPath) await cleanTemp(m4aPath);
        }
        return;
      }

      if ('sticker' in msg && msg.sticker) {
        const sticker = msg.sticker;
        // For animated (tgs) or video (webm) stickers, use the jpg thumbnail
        // so Zalo receives a viewable image instead of a binary animation blob.
        const useThumb = (sticker.is_animated || sticker.is_video) && sticker.thumbnail;
        const fileId   = useThumb ? sticker.thumbnail!.file_id : sticker.file_id;
        const ext      = useThumb ? '.jpg' : '.webp';
        await sendAttachment(fileId, `sticker_${Date.now()}${ext}`);
        return;
      }

      if ('poll' in msg && msg.poll) {
        const tgPoll = msg.poll;
        console.log(`[TG→Zalo] Received TG poll: id=${tgPoll.id} question="${tgPoll.question}" is_anonymous=${tgPoll.is_anonymous}`);

        if (threadType !== 1) {
          await ctx.reply('❌ Chỉ tạo bình chọn được trong nhóm Zalo.', { message_thread_id: topicId });
          return;
        }

        try {
          // 1. Create poll on Zalo
          const created = await api.createPoll(
            {
              question:         tgPoll.question,
              options:          tgPoll.options.map((o: { text: string }) => o.text),
              isAnonymous:      false,   // force non-anonymous so poll_answer fires
              allowMultiChoices: tgPoll.allows_multiple_answers ?? false,
            },
            zaloId,
          );
          console.log(`[TG→Zalo] Zalo poll created: pollId=${created?.poll_id}`);

          // 2. Bot re-creates the same poll on TG (non-anonymous so bot gets poll_answer)
          const botPollMsg = await tg.sendPoll(
            config.telegram.groupId,
            tgPoll.question,
            tgPoll.options.map((o: { text: string }) => o.text),
            {
              message_thread_id:       topicId,
              is_anonymous:            false,
              allows_multiple_answers: tgPoll.allows_multiple_answers ?? false,
            } as Parameters<typeof tg.sendPoll>[3],
          );
          const tgPollUUID = (botPollMsg as { poll?: { id?: string } }).poll?.id ?? '';
          console.log(`[TG→Zalo] Bot TG poll sent: msgId=${botPollMsg.message_id} uuid=${tgPollUUID}`);

          // 3. Build option list from Zalo response
          const zaloPollOptions = created?.options ?? tgPoll.options.map((o: { text: string }, i: number) => ({
            option_id: i, content: o.text, votes: 0,
          }));

          // 4. Send score message below bot's poll
          const scoreLines = zaloPollOptions.map((o: { content: string }) =>
            `${o.content}\n  ${'░'.repeat(10)} 0 phiếu (0%)`,
          );
          const scoreText = `📊 <b>Kết quả bình chọn</b>\n<i>(tạo từ Telegram)</i>\n\nTổng: 0 phiếu\n\n${scoreLines.join('\n\n')}`;
          const lockPollId = created?.poll_id ?? 0;
          const tgScoreMsg = await tg.sendMessage(
            config.telegram.groupId,
            scoreText,
            {
              message_thread_id: topicId,
              parse_mode: 'HTML',
              reply_parameters: { message_id: botPollMsg.message_id, allow_sending_without_reply: true },
              reply_markup: {
                inline_keyboard: [[
                  { text: '🔒 Khoá bình chọn', callback_data: `lock_poll:${lockPollId}` },
                ]],
              },
            },
          );

          // 5. Save to pollStore — keyed by both pollId and tgPollUUID
          if (created?.poll_id) {
            pollStore.save({
              pollId:           created.poll_id,
              zaloGroupId:      zaloId,
              tgPollMsgId:      botPollMsg.message_id,
              tgOrigPollMsgId:  msg.message_id,   // user's original poll
              tgPollUUID:       tgPollUUID,
              tgScoreMsgId:     tgScoreMsg.message_id,
              tgThreadId:       topicId,
              options: zaloPollOptions.map((o: { option_id?: number; content: string }, i: number) => ({
                option_id: o.option_id ?? i,
                content:   o.content,
              })),
            });
          }
        } catch (err) {
          console.error('[TG→Zalo] createPoll failed:', err);
          await tg.sendMessage(
            config.telegram.groupId,
            '❌ Không thể tạo bình chọn trên Zalo.',
            { message_thread_id: topicId },
          );
        }
        return;
      }

      if ('location' in msg && msg.location) {
        const { latitude, longitude } = msg.location;
        const mapsUrl = `https://www.google.com/maps?q=${latitude},${longitude}`;
        try {
          // zca-js has no sendLocation — use sendLink for a map preview bubble in Zalo
          await api.sendLink(
            { msg: '', link: mapsUrl },
            zaloId,
            threadType,
          );
          console.log(`[TG→Zalo] Location sent: ${latitude},${longitude}`);
        } catch (err) {
          // sendLink hỏng (Zalo đổi API, mất mạng…) → gửi link dạng text thường
          console.warn('[TG→Zalo] sendLink lỗi, gửi dạng text:', err);
          await api.sendMessage({ msg: `📍 ${mapsUrl}` }, zaloId, threadType);
        }
        return;
      }

      if ('contact' in msg && msg.contact) {
        const contact = msg.contact as { phone_number: string; first_name: string; last_name?: string; user_id?: number };
        const fullName = [contact.first_name, contact.last_name].filter(Boolean).join(' ');
        // Try to send via sendCard if we can resolve the Zalo UID from the phone number
        // Fall back to sending contact info as a plain text message
        const cardSent = false;
        if (contact.user_id) {
          // TG user_id is not Zalo UID, skip sendCard attempt
        }
        if (!cardSent) {
          const body = `👤 <b>Danh thiếp</b>\nTên: <b>${fullName}</b>\nSĐT: <code>${contact.phone_number}</code>`;
          try {
            await api.sendMessage({ msg: `👤 ${fullName} — ${contact.phone_number}` }, zaloId, threadType);
          } catch (err) {
            await notifyError('sendContact', err);
          }
          // Also send formatted version on TG side as confirmation (just log)
          void body;
        }
        return;
      }
    } catch (err) {
      console.error('[TG→Zalo] Error:', err);
    }
  });

  async function doLockPoll(entry: import('../store.js').PollEntry, api: ZaloAPI): Promise<void> {
    await api.lockPoll(entry.pollId);
    console.log(`[TG→Zalo] Locked Zalo poll ${entry.pollId}`);
    // Stop bot's clone TG poll
    try {
      await tg.stopPoll(config.telegram.groupId, entry.tgPollMsgId);
    } catch { /* already stopped or no permission */ }
    // Stop original user poll too (if we have its message_id)
    if (entry.tgOrigPollMsgId) {
      try {
        await tg.stopPoll(config.telegram.groupId, entry.tgOrigPollMsgId);
      } catch { /* no admin rights or already stopped */ }
    }
    // Update score message: show [Đã đóng], remove lock button
    try {
      const detail = await api.getPollDetail(entry.pollId);
      if (detail?.options) {
        const total = detail.options.reduce((s: number, o: { votes: number }) => s + (o.votes ?? 0), 0);
        const lines = (detail.options as Array<{ content: string; votes: number }>).map(o => {
          const pct = total > 0 ? Math.round((o.votes / total) * 100) : 0;
          const bar = '█'.repeat(Math.round(pct / 10)) + '░'.repeat(10 - Math.round(pct / 10));
          return `${o.content}\n  ${bar} ${o.votes} phiếu (${pct}%)`;
        });
        const scoreText = `📊 <b>Kết quả bình chọn <i>[Đã đóng]</i></b>\n\nTổng: ${total} phiếu\n\n${lines.join('\n\n')}`;
        try {
          await tg.editMessageText(
            config.telegram.groupId,
            entry.tgScoreMsgId,
            undefined,
            scoreText,
            { parse_mode: 'HTML', reply_markup: { inline_keyboard: [] } },
          );
        } catch { /* too old to edit */ }
      }
    } catch { /* non-fatal */ }
  }

  tgBot.on('poll', async (ctx) => {
    try {
      const poll = ctx.poll;
      if (!poll.is_closed) return;
      const entry = pollStore.getByTgPollUUID(poll.id);
      if (!entry || !currentApi) return;
      await doLockPoll(entry, currentApi);
    } catch (err) {
      console.error('[TG→Zalo] lockPoll error:', err);
    }
  });

  tgBot.on('poll_answer', async (ctx) => {
    try {
      const answer = ctx.pollAnswer;
      // answer.option_ids: array of 0-based indices chosen in TG poll
      // answer.poll_id: TG internal poll ID (NOT the Zalo pollId)
      // We track by message_id via pollStore, but Telegraf poll_answer only has poll_id.
      // pollStore also indexes by tgPollMsgId. TG doesn't give us the message_id in poll_answer,
      // so we keep a secondary index by TG poll UUID in our store via a separate lookup.
      // Telegraf ctx.pollAnswer.poll_id is the TG poll identifier — we stored tgPollMsgId.
      // Workaround: iterate pollStore (small set) by checking tgPollUUID stored during creation.

      // Since we can only look up by tgPollMsgId but TG gives us poll_id (a string UUID),
      // we store the mapping tgPollUUID → pollId when the poll is sent.
      const tgPollUUID = answer.poll_id;
      console.log(`[TG→Zalo] poll_answer: poll_id=${tgPollUUID} option_ids=[${answer.option_ids}]`);
      const entry = pollStore.getByTgPollUUID(tgPollUUID);
      if (!entry) {
        console.log('[TG→Zalo] poll_answer: unknown poll UUID', tgPollUUID);
        return;
      }

      if (!currentApi) return;
      const api = currentApi;

      // Map TG 0-based option indices → Zalo option_ids
      const optionIds = answer.option_ids
        .map(idx => entry.options[idx]?.option_id)
        .filter((id): id is number => id !== undefined);

      // empty option_ids = user retracted vote — refresh score only, no Zalo call
      const refreshScore = async () => {
        try {
          const detail = await api.getPollDetail(entry.pollId);
          if (!detail?.options) return;
          const total = detail.options.reduce((s: number, o: { votes: number }) => s + (o.votes ?? 0), 0);
          const lines = (detail.options as Array<{ content: string; votes: number }>).map(o => {
            const pct = total > 0 ? Math.round((o.votes / total) * 100) : 0;
            const bar = '█'.repeat(Math.round(pct / 10)) + '░'.repeat(10 - Math.round(pct / 10));
            return `${o.content}\n  ${bar} ${o.votes} phiếu (${pct}%)`;
          });
          const status = detail.closed ? ' <i>[Đã đóng]</i>' : '';
          const scoreText = `📊 <b>Kết quả bình chọn${status}</b>\n\nTổng: ${total} phiếu\n\n${lines.join('\n\n')}`;
          const replyMarkup = detail.closed
            ? { inline_keyboard: [] as { text: string; callback_data: string }[][] }
            : { inline_keyboard: [[{ text: '🔒 Khoá bình chọn', callback_data: `lock_poll:${entry.pollId}` }]] };
          try {
            await tg.editMessageText(
              config.telegram.groupId,
              entry.tgScoreMsgId,
              undefined,
              scoreText,
              { parse_mode: 'HTML', reply_markup: replyMarkup },
            );
          } catch {
            const newMsg = await tg.sendMessage(
              config.telegram.groupId,
              scoreText,
              { message_thread_id: entry.tgThreadId, parse_mode: 'HTML',
                reply_parameters: { message_id: entry.tgPollMsgId, allow_sending_without_reply: true },
                reply_markup: replyMarkup },
            );
            pollStore.updateScoreMsg(entry.pollId, newMsg.message_id);
          }
        } catch (e) {
          console.warn('[TG→Zalo] poll score refresh failed:', e);
        }
      };

      if (optionIds.length === 0) {
        // Vote retracted — unvote on Zalo then refresh score
        try {
          await api.votePoll(entry.pollId, []);
          console.log(`[TG→Zalo] Unvoted poll ${entry.pollId}`);
        } catch (e) {
          console.warn('[TG→Zalo] unvote failed:', e);
        }
        await refreshScore();
        return;
      }

      // votePoll accepts single id or array
      await api.votePoll(entry.pollId, optionIds.length === 1 ? optionIds[0] : optionIds);
      console.log(`[TG→Zalo] Voted poll ${entry.pollId} options [${optionIds}]`);

      // Immediately refresh score message
      await refreshScore();
    } catch (err) {
      console.error('[TG→Zalo] poll_answer error:', err);
    }
  });

  return setCurrentApi;
}

// Called by setupTelegramHandler, but defined after so we can reference tgBot directly.

