import path from 'path';

import type { ZaloAPI } from '../zalo/types.js';
import { store, msgStore, userCache } from '../store.js';
import { tg } from './bot.js';
import { config } from '../config.js';
import { downloadToTemp, cleanTemp } from '../utils/media.js';
import {
  groupCaption, formatGroupMsg, escapeHtml, linkHtml, clampHtml,
  TG_TEXT_MAX, TG_CAPTION_MAX, TG_UPLOAD_MAX, humanSize,
} from '../utils/format.js';
import { getOrCreateTopic, getCachedGroupInfo } from '../zalo/handler.js';

/**
 * Hai tác vụ chạy nền dài hơi của bot, tách khỏi telegram/handler.ts (vốn đã
 * hơn 2.500 dòng) để mỗi file còn đọc được:
 *
 *   /sync_all      — tạo topic Telegram cho toàn bộ bạn bè + nhóm Zalo
 *   /sync_history  — kéo ~50 tin gần nhất của mỗi nhóm đã có topic
 *
 * Cả hai đều chạy rất chậm có chủ đích: Zalo chặn khi gọi quá nhanh (mã 221) và
 * Telegram giới hạn ~20 tin/phút cho mỗi nhóm. Các hằng số giãn nhịp bên dưới
 * là kết quả của việc đó, không phải tuỳ tiện.
 */

/** Trạng thái dùng chung để lệnh /sync_cancel bật cờ dừng. */
export const syncAllState     = { running: false, cancel: false };
export const syncHistoryState = { running: false, cancel: false };

// ── /sync_all state & worker ──────────────────────────────────────────────


// ctx is loosely-typed here — Telegraf's command-context type is a generic
// union that doesn't infer cleanly via Parameters<>. We only use ctx.message,
// ctx.telegram, and ctx.reply, all of which are present at runtime.

export const runSyncAllJob = async (api: ZaloAPI, ctx: any): Promise<void> => {
  const threadId = ctx.message && 'message_thread_id' in ctx.message
    ? (ctx.message.message_thread_id as number | undefined)
    : undefined;
  const replyOpts = threadId ? { message_thread_id: threadId } : {};

  // Pacing parameters
  const BASE_DELAY_MS  = 5000;   // balanced
  const BACKOFF_221_MS = 15000;  // when Zalo says "Vượt quá số request"
  const MAX_BACKOFFS   = 3;      // give up after N consecutive 221s on the same item

  /** Sleep helper that also responds to cancel. Returns true if cancelled. */
  const sleep = async (ms: number): Promise<boolean> => {
    const stepMs = 250;
    let elapsed = 0;
    while (elapsed < ms) {
      if (syncAllState.cancel) return true;
      await new Promise(r => setTimeout(r, Math.min(stepMs, ms - elapsed)));
      elapsed += stepMs;
    }
    return syncAllState.cancel;
  };

  /** Robust string error matcher for Telegram + Zalo rate limits. */
  const isRateLimit221 = (err: unknown): boolean => {
    const e = err as { code?: number; message?: string } | undefined;
    if (e?.code === 221) return true;
    const msg = e?.message ?? String(err);
    return /Vượt quá số request|code:?\s*221/i.test(msg);
  };
  const isTelegram429 = (err: unknown): { retryAfter: number } | null => {
    const e = err as { response?: { error_code?: number; parameters?: { retry_after?: number } }; message?: string } | undefined;
    if (e?.response?.error_code === 429) {
      return { retryAfter: e.response.parameters?.retry_after ?? 30 };
    }
    const msg = e?.message ?? String(err);
    const m = /retry after (\d+)/i.exec(msg);
    if (m) return { retryAfter: Number(m[1]) };
    return null;
  };

  // 1. Fetch lists from Zalo (1 call each, retry on 221)
  const sendUpdate = async (text: string): Promise<{ message_id: number } | undefined> => {
    try {
      return await tg.sendMessage(
        config.telegram.groupId, text,
        { ...replyOpts, parse_mode: 'HTML' },
      );
    } catch (e) {
      console.error('[/sync_all] sendMessage failed:', e);
      return undefined;
    }
  };
  const editUpdate = async (msgId: number, text: string): Promise<void> => {
    try {
      await tg.editMessageText(
        config.telegram.groupId, msgId, undefined, text,
        { parse_mode: 'HTML' },
      );
    } catch { /* message-not-modified or rate-limited: ignore */ }
  };

  await sendUpdate('🔄 <b>Bắt đầu /sync_all</b>\nĐang lấy danh sách bạn bè & nhóm từ Zalo…');

  type Friend = { userId: string; displayName: string };
  let friends: Friend[] = [];

  const fetchWithRetry = async <T>(label: string, fn: () => Promise<T>): Promise<T | null> => {
    for (let attempt = 0; attempt < MAX_BACKOFFS; attempt++) {
      if (syncAllState.cancel) return null;
      try { return await fn(); }
      catch (err) {
        if (isRateLimit221(err)) {
          await sendUpdate(`⚠️ ${label}: dính rate-limit Zalo (221). Chờ ${BACKOFF_221_MS / 1000}s rồi thử lại (attempt ${attempt + 1}/${MAX_BACKOFFS})…`);
          if (await sleep(BACKOFF_221_MS)) return null;
          continue;
        }
        console.error(`[/sync_all] ${label} failed:`, err);
        await sendUpdate(`❌ ${label} thất bại: <code>${escapeHtml(String((err as Error).message ?? err))}</code>`);
        return null;
      }
    }
    await sendUpdate(`❌ ${label}: bỏ cuộc sau ${MAX_BACKOFFS} lần thử.`);
    return null;
  };

  const rawFriends = await fetchWithRetry('getAllFriends', () => (api as any).getAllFriends() as Promise<Friend[] | undefined>);
  if (rawFriends === null) return;  // cancelled or gave up
  friends = Array.isArray(rawFriends) ? rawFriends : [];

  // Pace between the two list-fetch calls to avoid back-to-back hammering
  if (await sleep(BASE_DELAY_MS)) return;

  const rawGroups = await fetchWithRetry('getAllGroups', () => (api as any).getAllGroups() as Promise<{ gridVerMap?: Record<string, string> } | undefined>);
  if (rawGroups === null) return;
  const groupIds: string[] = rawGroups?.gridVerMap ? Object.keys(rawGroups.gridVerMap) : [];

  // Filter out items that already have topics — saves API calls and respects resume.
  const friendsTodo = friends.filter(f => store.getTopicByZalo(f.userId, 0) === undefined);
  const groupsTodo  = groupIds.filter(gid => store.getTopicByZalo(gid, 1) === undefined);
  const total       = friendsTodo.length + groupsTodo.length;

  if (total === 0) {
    await sendUpdate(`✅ Không có gì cần sync.\nFriends: ${friends.length} (đã có topic hết)\nGroups: ${groupIds.length} (đã có topic hết)`);
    return;
  }

  // ETA: BASE_DELAY_MS per item, plus the createForumTopic time (~0.5-1s each)
  const etaMin = Math.ceil((total * (BASE_DELAY_MS + 800)) / 60000);
  const progMsg = await sendUpdate(
    `📋 Sẽ tạo topic cho:\n• <b>${friendsTodo.length}</b> bạn bè (DM)\n• <b>${groupsTodo.length}</b> nhóm\n` +
    `<b>Tổng: ${total}</b> — ước tính ~${etaMin} phút.\n\nDùng /sync_cancel để dừng giữa chừng.`,
  );

  let done = 0;
  let created = 0;
  let skipped = 0;
  let failed  = 0;
  let lastReportTs = Date.now();
  const startTs = Date.now();

  const reportProgress = async (forceMsg?: string): Promise<void> => {
    const elapsed = Math.round((Date.now() - startTs) / 1000);
    const text =
      `🔄 <b>/sync_all đang chạy…</b>\n` +
      `Tiến độ: <b>${done}/${total}</b> ` +
      `(✅ ${created} mới • ⏭️ ${skipped} đã có • ❌ ${failed} lỗi)\n` +
      `Thời gian: ${elapsed}s` +
      (forceMsg ? `\n\n${forceMsg}` : '');
    if (progMsg?.message_id) await editUpdate(progMsg.message_id, text);
  };

  // 2. Process items one by one with pacing
  const processItem = async (
    label: string,
    zaloId: string,
    type: 0 | 1,
    displayName: string,
    avatarUrl?: string,
  ): Promise<void> => {
    // Double-check (race-safe): another concurrent message may have created the topic
    if (store.getTopicByZalo(zaloId, type) !== undefined) {
      skipped++;
      return;
    }

    let attempt = 0;
    while (attempt < MAX_BACKOFFS) {
      if (syncAllState.cancel) return;
      try {
        await getOrCreateTopic(zaloId, type, displayName, avatarUrl);
        created++;
        return;
      } catch (err) {
        const tg429 = isTelegram429(err);
        if (tg429) {
          const wait = (tg429.retryAfter + 2) * 1000;  // +2s safety margin
          console.warn(`[/sync_all] TG 429 on ${label}, sleeping ${wait}ms`);
          if (await sleep(wait)) return;
          attempt++;
          continue;
        }
        if (isRateLimit221(err)) {
          console.warn(`[/sync_all] Zalo 221 on ${label}, backing off`);
          if (await sleep(BACKOFF_221_MS)) return;
          attempt++;
          continue;
        }
        console.error(`[/sync_all] ${label} failed:`, err);
        failed++;
        return;
      }
    }
    console.error(`[/sync_all] ${label}: gave up after ${MAX_BACKOFFS} retries`);
    failed++;
  };

  // 2a. Friends first (cheaper — no member-cache populate triggered)
  for (const f of friendsTodo) {
    if (syncAllState.cancel) break;
    const name = f.displayName?.trim() || `Zalo ${f.userId}`;
    // Cache name for later mention resolution
    userCache.save(f.userId, name);
    await processItem(`friend "${name}"`, f.userId, 0, name);
    done++;

    if (done === 1 || done % 5 === 0 || Date.now() - lastReportTs > 30000) {
      await reportProgress();
      lastReportTs = Date.now();
    }
    if (done < total) {
      if (await sleep(BASE_DELAY_MS)) break;
    }
  }

  // 2b. Groups
  for (const gid of groupsTodo) {
    if (syncAllState.cancel) break;
    // Fetch group info to get a proper name + avatar.
    // getCachedGroupInfo handles its own try/catch and returns {} on failure.
    let info: { name?: string; avt?: string } = {};
    try { info = await getCachedGroupInfo(api, gid); }
    catch { /* fall through with empty info */ }
    const name = info.name?.trim() || `Group ${gid}`;
    await processItem(`group "${name}"`, gid, 1, name, info.avt);
    done++;

    if (done % 5 === 0 || Date.now() - lastReportTs > 30000) {
      await reportProgress();
      lastReportTs = Date.now();
    }
    if (done < total) {
      if (await sleep(BASE_DELAY_MS)) break;
    }
  }

  // 3. Final report
  const wasCancelled = syncAllState.cancel;
  const elapsed = Math.round((Date.now() - startTs) / 1000);
  const summary =
    (wasCancelled ? '🛑 <b>/sync_all đã bị huỷ</b>\n' : '✅ <b>/sync_all hoàn tất</b>\n') +
    `Tiến độ cuối: <b>${done}/${total}</b>\n` +
    `• ✅ Tạo mới: ${created}\n• ⏭️ Đã có sẵn: ${skipped}\n• ❌ Thất bại: ${failed}\n` +
    `Thời gian: ${elapsed}s` +
    (failed > 0 ? '\n\nℹ️ Các mục thất bại có thể chạy /sync_all lần nữa để retry (đã có topic sẽ tự skip).' : '');
  if (progMsg?.message_id) await editUpdate(progMsg.message_id, summary);
  else await sendUpdate(summary);
};

// ── /sync_history state & worker ───────────────────────────────────────────


export const runSyncHistoryJob = async (api: ZaloAPI, ctx: any): Promise<void> => {
  const threadId = ctx.message && 'message_thread_id' in ctx.message
    ? (ctx.message.message_thread_id as number | undefined)
    : undefined;
  const replyOpts = threadId ? { message_thread_id: threadId } : {};

  // Pacing
  const GROUP_DELAY_MS   = 7000;   // between groups (Zalo getGroupChatHistory)
  const MSG_DELAY_MS     = 1500;   // between forwarded msgs (Telegram throttle)
  const BACKOFF_221_MS   = 15000;
  // Đây là chiều Zalo → Telegram, tức bot TẢI LÊN → hạn mức thật là 50 MB
  // (code cũ chặn nhầm ở 20 MB nên bỏ oan mọi file 20-50 MB).
  const TG_MAX_FILE_SIZE = TG_UPLOAD_MAX;
  const HISTORY_COUNT    = 50;     // max msgs per group (zca-js default)

  const sleep = async (ms: number): Promise<boolean> => {
    const stepMs = 250;
    let elapsed = 0;
    while (elapsed < ms) {
      if (syncHistoryState.cancel) return true;
      await new Promise(r => setTimeout(r, Math.min(stepMs, ms - elapsed)));
      elapsed += stepMs;
    }
    return syncHistoryState.cancel;
  };

  const isRateLimit221 = (err: unknown): boolean => {
    const e = err as { code?: number; message?: string } | undefined;
    if (e?.code === 221) return true;
    const msg = e?.message ?? String(err);
    return /Vượt quá số request|code:?\s*221/i.test(msg);
  };
  const isTelegram429 = (err: unknown): { retryAfter: number } | null => {
    const e = err as { response?: { error_code?: number; parameters?: { retry_after?: number } }; message?: string } | undefined;
    if (e?.response?.error_code === 429) {
      return { retryAfter: e.response.parameters?.retry_after ?? 30 };
    }
    const msg = e?.message ?? String(err);
    const m = /retry after (\d+)/i.exec(msg);
    if (m) return { retryAfter: Number(m[1]) };
    return null;
  };

  const sendUpdate = async (text: string): Promise<{ message_id: number } | undefined> => {
    try {
      return await tg.sendMessage(
        config.telegram.groupId, text,
        { ...replyOpts, parse_mode: 'HTML' },
      );
    } catch (e) { console.error('[/sync_history] sendMessage failed:', e); return undefined; }
  };
  const editUpdate = async (msgId: number, text: string): Promise<void> => {
    try {
      await tg.editMessageText(
        config.telegram.groupId, msgId, undefined, text,
        { parse_mode: 'HTML' },
      );
    } catch { /* ignore message-not-modified */ }
  };

  /** Format a Zalo timestamp into HH:MM dd/MM. ts is millis as string. */
  const fmtTs = (ts: string | number): string => {
    const n = typeof ts === 'number' ? ts : Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '';
    const d = new Date(n);
    const pad = (x: number): string => String(x).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())} ${pad(d.getDate())}/${pad(d.getMonth() + 1)}`;
  };

  /** Inline content parser — extracts text and main media URL/href.
   *  Mirrors what zalo/handler.ts parseContent() does, but minimal. */
  type ParsedContent = {
    text?: string;
    url?: string;        // photo/file/video direct URL
    title?: string;      // for link/file: display name
    msgType: string;     // 'text' | 'photo' | 'file' | 'video' | 'sticker' | 'link' | 'other'
    sizeBytes?: number;
  };

  const parseHistoryContent = (msgType: string, content: any): ParsedContent => {
    if (typeof content === 'string') {
      return { text: content, msgType: 'text' };
    }
    const c = content as Record<string, unknown>;
    const href  = typeof c.href === 'string' ? c.href : undefined;
    const title = typeof c.title === 'string' ? c.title : undefined;
    const description = typeof c.description === 'string' ? c.description : undefined;
    // Try to extract file size from `params` (Zalo often packs metadata as JSON-in-string)
    let sizeBytes: number | undefined;
    if (typeof c.params === 'string') {
      try {
        const p = JSON.parse(c.params) as Record<string, unknown>;
        if (typeof p.fileSize === 'number') sizeBytes = p.fileSize;
        else if (typeof p.fileSize === 'string') sizeBytes = Number(p.fileSize) || undefined;
      } catch { /* ignore */ }
    }
    // Detect msg type from msgType field (passed in) + content shape
    const mt = (msgType || '').toLowerCase();
    if (/photo|image|doodle|gif/.test(mt))
      return { url: href, title, text: description, msgType: 'photo', sizeBytes };
    if (/video/.test(mt))
      return { url: href, title, text: description, msgType: 'video', sizeBytes };
    if (/file/.test(mt))
      return { url: href, title, msgType: 'file', sizeBytes };
    if (/sticker/.test(mt))
      return { msgType: 'sticker' };
    if (/link|webcontent/.test(mt))
      return { url: href, title, text: description, msgType: 'link' };
    // Fallback: if there's a href, treat as link; otherwise plain text via description/title
    if (href) return { url: href, title, text: description, msgType: 'link' };
    return { text: title ?? description, msgType: 'other' };
  };

  await sendUpdate(
    '🔄 <b>Bắt đầu /sync_history</b>\n' +
    'Đang lấy danh sách nhóm có topic trong Telegram…',
  );

  // 1. Get list of groups that have a Telegram topic mapped.
  //    msgStore exports store.listAll() — use that to enumerate.
  //    But we don't have a direct "list zaloIds with topic" API on store;
  //    we use the same lookup pattern as /sync_all: getAllGroups → filter by getTopicByZalo.
  type GroupsResp = { gridVerMap?: Record<string, string> } | undefined;
  let groupIds: string[] = [];
  try {

    const rawGroups = await (api as any).getAllGroups() as GroupsResp;
    groupIds = rawGroups?.gridVerMap ? Object.keys(rawGroups.gridVerMap) : [];
  } catch (err) {
    console.error('[/sync_history] getAllGroups failed:', err);
    await sendUpdate(`❌ Không lấy được danh sách nhóm: <code>${escapeHtml(String((err as Error).message ?? err))}</code>`);
    return;
  }

  // Filter only groups that already have topics (otherwise we don't know where to send)
  const groupsWithTopic = groupIds.filter(gid => store.getTopicByZalo(gid, 1) !== undefined);
  if (groupsWithTopic.length === 0) {
    await sendUpdate('ℹ️ Không có nhóm nào đã có topic trong Telegram. Dùng /sync_all để tạo topic trước.');
    return;
  }

  const etaMin = Math.ceil(
    (groupsWithTopic.length * GROUP_DELAY_MS + groupsWithTopic.length * HISTORY_COUNT * MSG_DELAY_MS / 2) / 60000,
  );
  const progMsg = await sendUpdate(
    `📋 Sẽ duyệt history <b>${HISTORY_COUNT}</b> tin gần nhất của <b>${groupsWithTopic.length}</b> nhóm.\n` +
    `Tin nào chưa sync (không có trong cache) sẽ được forward sang Telegram theo thứ tự cũ → mới.\n` +
    `Ước tính ~${etaMin} phút (có thể lâu hơn nếu dính rate-limit).\n\n` +
    `Dùng /sync_history_cancel để dừng.`,
  );

  let groupsDone   = 0;
  let totalForwarded = 0;
  let totalSkipped   = 0;  // already synced
  let totalFailed    = 0;
  let totalOversize  = 0;  // file vượt hạn mức tải lên → gửi link thay thế
  const startTs = Date.now();
  let lastReportTs = Date.now();

  const reportProgress = async (): Promise<void> => {
    const elapsed = Math.round((Date.now() - startTs) / 1000);
    const text =
      `🔄 <b>/sync_history đang chạy…</b>\n` +
      `Nhóm: <b>${groupsDone}/${groupsWithTopic.length}</b>\n` +
      `Forward: ✅ ${totalForwarded} • ⏭️ ${totalSkipped} đã sync • ` +
      `📎 ${totalOversize} quá lớn • ❌ ${totalFailed} lỗi\n` +
      `Thời gian: ${elapsed}s`;
    if (progMsg?.message_id) await editUpdate(progMsg.message_id, text);
  };

  // Forward a single history message. Returns one of:
  //  'ok' | 'skipped' | 'oversize' | 'failed'
  const forwardOne = async (

    m: any,
    topicId: number,
    zaloId: string,
  ): Promise<'ok' | 'skipped' | 'oversize' | 'failed'> => {
    const data = m.data ?? m;  // GroupMessage wraps data; also accept raw
    const msgId   = String(data.msgId ?? '');
    const realMsgId = data.realMsgId ? String(data.realMsgId) : undefined;
    if (!msgId) return 'failed';

    // Already synced?
    if (msgStore.getTgMsgId(msgId) !== undefined) return 'skipped';
    if (realMsgId && msgStore.getTgMsgId(realMsgId) !== undefined) return 'skipped';

    const senderName = (data.dName as string | undefined)?.trim() || `Zalo ${data.uidFrom}`;
    const msgType   = (data.msgType as string | undefined) ?? 'text';
    const tsLabel   = fmtTs(data.ts);
    const tsPrefix  = tsLabel ? `🕘 ${tsLabel} · ` : '';

    const parsed = parseHistoryContent(msgType, data.content);

    const tgBase = { message_thread_id: topicId } as const;

    // Helper: save mapping after a successful TG send
    const saveMapping = (tgMsgId: number): void => {
      const ids = realMsgId && realMsgId !== msgId ? [msgId, realMsgId] : [msgId];
      msgStore.save(tgMsgId, ids, {
        msgId,
        cliMsgId: String(data.cliMsgId ?? ''),
        uidFrom:  String(data.uidFrom ?? ''),
        ts:       String(data.ts ?? ''),
        msgType,
        content:  data.content,
        ttl:      Number(data.ttl ?? 0),
        propertyExt: data.propertyExt,
        zaloId,
        threadType: 1,
      });
    };

    {
      // TEXT
      if (parsed.msgType === 'text' || parsed.msgType === 'other') {
        const body = parsed.text ?? `[${msgType}]`;
        const fullText = clampHtml(`${tsPrefix}${formatGroupMsg(senderName, body)}`, TG_TEXT_MAX);
        const sent = await tg.sendMessage(
          config.telegram.groupId, fullText,
          { ...tgBase, parse_mode: 'HTML' },
        );
        saveMapping(sent.message_id);
        return 'ok';
      }

      // STICKER (placeholder — original sticker URL not in content)
      if (parsed.msgType === 'sticker') {
        const fullText = `${tsPrefix}${groupCaption(senderName)}\n🎟️ <i>[Sticker]</i>`;
        const sent = await tg.sendMessage(
          config.telegram.groupId, fullText,
          { ...tgBase, parse_mode: 'HTML' },
        );
        saveMapping(sent.message_id);
        return 'ok';
      }

      // LINK
      if (parsed.msgType === 'link') {
        const title = parsed.title || parsed.url || 'Link';
        const body  = linkHtml(parsed.url, title) +
                      (parsed.text ? `\n${escapeHtml(parsed.text)}` : '');
        const fullText = clampHtml(`${tsPrefix}${groupCaption(senderName)}\n${body}`, TG_TEXT_MAX);
        const sent = await tg.sendMessage(
          config.telegram.groupId, fullText,
          { ...tgBase, parse_mode: 'HTML' },
        );
        saveMapping(sent.message_id);
        return 'ok';
      }

      // MEDIA: photo / video / file — need URL + download
      if (!parsed.url) {
        // No URL → fallback to placeholder
        const fullText = `${tsPrefix}${groupCaption(senderName)}\n<i>[${escapeHtml(msgType)}] (không có URL)</i>`;
        const sent = await tg.sendMessage(
          config.telegram.groupId, fullText,
          { ...tgBase, parse_mode: 'HTML' },
        );
        saveMapping(sent.message_id);
        return 'ok';
      }

      // Size check BEFORE downloading
      if (parsed.sizeBytes !== undefined && parsed.sizeBytes > TG_MAX_FILE_SIZE) {
        const fileName = parsed.title || 'file';
        const fullText =
          `${tsPrefix}${groupCaption(senderName)}\n` +
          `📎 <b>${escapeHtml(fileName)}</b> (${humanSize(parsed.sizeBytes)})\n` +
          `⚠️ Quá ${humanSize(TG_UPLOAD_MAX)} — không tải lên Telegram được.\n` +
          `${linkHtml(parsed.url, 'Link Zalo CDN')} (có thể đã hết hạn)`;
        const sent = await tg.sendMessage(
          config.telegram.groupId, fullText,
          { ...tgBase, parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
        );
        saveMapping(sent.message_id);
        return 'oversize';
      }

      // Download then send
      const ext = path.extname(parsed.url.split('?')[0] ?? '').toLowerCase() ||
                  (parsed.msgType === 'photo' ? '.jpg' :
                   parsed.msgType === 'video' ? '.mp4' : '');
      const fileName = parsed.title || `${parsed.msgType}_${Date.now()}${ext}`;
      let localPath: string;
      try {
        localPath = await downloadToTemp(parsed.url, fileName);
      } catch (dlErr) {
        console.warn('[/sync_history] download failed:', dlErr);
        // Fallback to link placeholder
        const fullText =
          `${tsPrefix}${groupCaption(senderName)}\n` +
          `<i>[${escapeHtml(msgType)}]</i> — không tải được. ` +
          `${linkHtml(parsed.url, 'Link Zalo')}`;
        const sent = await tg.sendMessage(
          config.telegram.groupId, fullText,
          { ...tgBase, parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
        );
        saveMapping(sent.message_id);
        return 'ok';
      }

      try {
        const caption = clampHtml(
          `${tsPrefix}${groupCaption(senderName)}` +
          (parsed.text ? `\n${escapeHtml(parsed.text)}` : ''),
          TG_CAPTION_MAX,
        );
        let sent: { message_id: number };
        if (parsed.msgType === 'photo') {
          sent = await tg.sendPhoto(
            config.telegram.groupId,
            { source: localPath },
            { ...tgBase, caption, parse_mode: 'HTML' },
          );
        } else if (parsed.msgType === 'video') {
          sent = await tg.sendVideo(
            config.telegram.groupId,
            { source: localPath },
            { ...tgBase, caption, parse_mode: 'HTML' },
          );
        } else {
          // file
          sent = await tg.sendDocument(
            config.telegram.groupId,
            { source: localPath, filename: fileName },
            { ...tgBase, caption, parse_mode: 'HTML' },
          );
        }
        saveMapping(sent.message_id);
        return 'ok';
      } finally {
        await cleanTemp(localPath);
      }
    }
    // Lỗi (kể cả Telegram 429) được ném lên cho vòng lặp gọi hàm này xử lý:
    // nó sẽ ngủ đúng retry_after rồi thử lại.
  };

  // 2. Loop groups
  for (const gid of groupsWithTopic) {
    if (syncHistoryState.cancel) break;
    const topicId = store.getTopicByZalo(gid, 1);
    if (topicId === undefined) { groupsDone++; continue; }

    // Resolve group name for the report
    let groupName = `Group ${gid}`;
    try {
      const info = await getCachedGroupInfo(api, gid);
      if (info.name) groupName = info.name;
    } catch { /* ignore */ }

    // Fetch history (with 221 backoff)

    let history: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (syncHistoryState.cancel) break;
      try {

        history = await (api as any).getGroupChatHistory(gid, HISTORY_COUNT);
        break;
      } catch (err) {
        if (isRateLimit221(err)) {
          console.warn(`[/sync_history] 221 on ${groupName}, backoff ${BACKOFF_221_MS}ms`);
          if (await sleep(BACKOFF_221_MS)) break;
          continue;
        }
        console.error(`[/sync_history] getGroupChatHistory(${groupName}) failed:`, err);
        break;
      }
    }
    if (syncHistoryState.cancel) break;

    const msgs: any[] = history?.groupMsgs ?? [];
    // Zalo returns newest → oldest. Reverse for chronological order.
    const ordered = msgs.slice().reverse();

    // Forward each, skipping already-synced ones
    for (const m of ordered) {
      if (syncHistoryState.cancel) break;

      // Skip bot's own echoes (isSelf=true means we sent it from TG; tin của bot)
      if (m.isSelf) continue;

      let result: 'ok' | 'skipped' | 'oversize' | 'failed' = 'failed';
      for (let attempt = 0; attempt < 3; attempt++) {
        if (syncHistoryState.cancel) break;
        try {
          result = await forwardOne(m, topicId, gid);
          break;
        } catch (err) {
          const tg429 = isTelegram429(err);
          if (tg429) {
            const wait = (tg429.retryAfter + 2) * 1000;
            console.warn(`[/sync_history] TG 429, sleeping ${wait}ms`);
            if (await sleep(wait)) break;
            continue;
          }
          console.error('[/sync_history] forward error:', err);
          result = 'failed';
          break;
        }
      }
      if      (result === 'ok')       totalForwarded++;
      else if (result === 'skipped')  totalSkipped++;
      else if (result === 'oversize') totalOversize++;
      else                            totalFailed++;

      // Per-msg pacing
      if (await sleep(MSG_DELAY_MS)) break;
    }

    groupsDone++;
    if (groupsDone % 5 === 0 || Date.now() - lastReportTs > 30000) {
      await reportProgress();
      lastReportTs = Date.now();
    }
    // Per-group pacing
    if (groupsDone < groupsWithTopic.length) {
      if (await sleep(GROUP_DELAY_MS)) break;
    }
  }

  const wasCancelled = syncHistoryState.cancel;
  const elapsed = Math.round((Date.now() - startTs) / 1000);
  const summary =
    (wasCancelled ? '🛑 <b>/sync_history đã bị huỷ</b>\n' : '✅ <b>/sync_history hoàn tất</b>\n') +
    `Nhóm đã xử lý: <b>${groupsDone}/${groupsWithTopic.length}</b>\n` +
    `• ✅ Forward mới: ${totalForwarded}\n` +
    `• ⏭️ Đã sync sẵn: ${totalSkipped}\n` +
    `• 📎 File quá lớn (gửi link): ${totalOversize}\n` +
    `• ❌ Lỗi: ${totalFailed}\n` +
    `Thời gian: ${elapsed}s\n\n` +
    `ℹ️ Zalo chỉ trả về ~${HISTORY_COUNT} tin gần nhất/nhóm. Tin cũ hơn không lấy được.`;
  if (progMsg?.message_id) await editUpdate(progMsg.message_id, summary);
  else await sendUpdate(summary);
};
// ───────────────────────────────────────────────────────────────────────────
