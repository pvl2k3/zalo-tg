/**
 * SỬA TÊN TOPIC SAI
 *
 * Lỗi hay gặp: topic chat riêng mang tên CHÍNH CHỦ ("👤 Nguyễn Văn An")
 * thay vì tên người kia (ví dụ Lê Thị B). Nguyên nhân: topic được tạo từ một tin
 * MÌNH gửi trước, không tra được tên người kia nên lấy tên người gửi = mình.
 * Nhóm Zalo đổi tên thì topic cũng không đổi theo.
 *
 * Module này:
 *   1. followName(): mỗi tin tới, nếu biết tên đúng mà topic đang mang tên khác → đổi.
 *   2. repairTopicNames(): lúc khởi động (và mỗi 24h) quét toàn bộ topic:
 *        - chat riêng mang tên chính chủ / tên tạm → tra tên thật qua Zalo, đổi
 *        - nhóm có tên khác tên hiện tại trên Zalo → đổi
 *      Gọi API theo lô 50, giãn nhịp, để không dính giới hạn của Zalo/Telegram.
 *   3. safeDmName(): chặn tạo topic mới mang tên chính chủ.
 */
import type { ZaloAPI } from './types.js';
import { store, selfInfo, userCache, type TopicEntry } from '../store.js';
import { tg } from '../telegram/bot.js';
import { config } from '../config.js';
import { topicName } from '../utils/format.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const norm = (s: string) => s.normalize('NFC').trim();

/** Tên tạm khi chưa tra được tên người kia — sẽ được sửa sau. */
export function placeholderName(zaloId: string): string {
  return `Zalo …${zaloId.slice(-6)}`;
}

/** Tên topic này có chắc chắn sai không (tên chính chủ, tên tạm, rỗng). */
export function isBadName(e: Pick<TopicEntry, 'name' | 'type' | 'zaloId'>): boolean {
  const n = norm(e.name ?? '');
  if (!n) return true;
  if (e.type === 0) {
    const me = selfInfo.getName();
    if (me && n === norm(me)) return true;
    if (n === placeholderName(e.zaloId) || n === `Zalo ${e.zaloId}`) return true;
  } else if (n === `Nhóm ${e.zaloId}`) return true;
  return false;
}

/** Tên dùng khi TẠO topic chat riêng: không bao giờ trả về tên chính chủ. */
export function safeDmName(zaloId: string, candidate: string | undefined): string {
  const me = selfInfo.getName();
  const c = candidate?.trim();
  if (!c || (me && norm(c) === norm(me)) || c === zaloId) return placeholderName(zaloId);
  return c;
}

const lastRename = new Map<number, number>();
const RENAME_COOLDOWN_MS = 10 * 60_000;

/** Đổi tên topic trên Telegram + cập nhật topics.json. Trả về true nếu đã đổi. */
export async function renameTopic(entry: TopicEntry, newName: string, why: string): Promise<boolean> {
  const name = newName.trim();
  if (!name || norm(name) === norm(entry.name ?? '')) return false;
  if (entry.type === 0 && isBadName({ ...entry, name })) return false;   // không đổi sang một tên sai khác
  if (entry.topicId === 1) return false;                                  // topic General dùng chung
  const last = lastRename.get(entry.topicId) ?? 0;
  if (Date.now() - last < RENAME_COOLDOWN_MS) return false;
  lastRename.set(entry.topicId, Date.now());
  try {
    await tg.editForumTopic(config.telegram.groupId, entry.topicId, { name: topicName(name, entry.type) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('TOPIC_NOT_MODIFIED')) {
      console.warn(`[TopicName] Không đổi được tên topic ${entry.topicId} "${entry.name}" → "${name}": ${msg}`);
      return false;
    }
  }
  store.set({ ...entry, name });
  console.log(`[TopicName] Đổi tên topic ${entry.topicId}: "${entry.name}" → "${name}" (${why})`);
  return true;
}

/**
 * Gọi khi có tin tới và biết tên đúng của hội thoại.
 * - Nhóm: tên nhóm hiện tại trên Zalo → đổi nếu khác.
 * - Chat riêng: chỉ đổi khi topic đang mang tên sai (tên chính chủ/tên tạm),
 *   hoặc khi tên người kia gửi tới (dName) khác tên topic.
 */
export function followName(zaloId: string, type: 0 | 1, correctName: string | undefined): void {
  if (!correctName?.trim()) return;
  const topicId = store.getTopicByZalo(zaloId, type);
  if (topicId === undefined) return;
  const entry = store.getEntryByTopic(topicId);
  if (!entry || norm(entry.name) === norm(correctName)) return;
  void renameTopic(entry, correctName, type === 1 ? 'nhóm đổi tên / tên cũ sai' : 'tên người kia');
}

// ── Quét sửa hàng loạt ────────────────────────────────────────────────────────

type Profiles = Record<string, { displayName?: string; zaloName?: string }>;
let repairing = false;

export async function repairTopicNames(api: ZaloAPI): Promise<void> {
  if (repairing) return;
  repairing = true;
  let fixed = 0;
  try {
    const all = store.all();

    // 1. Chat riêng mang tên sai
    const badDm = all.filter((e) => e.type === 0 && isBadName(e));
    if (badDm.length) console.log(`[TopicName] ${badDm.length} topic chat riêng mang tên sai — đang tra tên thật…`);
    for (let i = 0; i < badDm.length; i += 50) {
      const batch = badDm.slice(i, i + 50);
      let profiles: Profiles = {};
      try {
        const resp = await (api as any).getUserInfo(batch.map((e) => e.zaloId)) as { changed_profiles?: Profiles; unchanged_profiles?: Profiles };
        profiles = { ...(resp?.unchanged_profiles ?? {}), ...(resp?.changed_profiles ?? {}) };
      } catch (err) {
        console.warn('[TopicName] getUserInfo lỗi:', err instanceof Error ? err.message : err);
      }
      for (const e of batch) {
        const p = profiles[e.zaloId];
        const name = userCache.getName(e.zaloId) || p?.displayName?.trim() || p?.zaloName?.trim();
        if (name && await renameTopic(e, name, 'sửa hàng loạt')) { fixed++; await sleep(3500); }
      }
      await sleep(5000);
    }

    // 2. Nhóm: so với tên hiện tại trên Zalo
    const groups = all.filter((e) => e.type === 1 && e.topicId !== 1);
    for (let i = 0; i < groups.length; i += 50) {
      const batch = groups.slice(i, i + 50);
      let map: Record<string, { name?: string }> = {};
      try {
        const resp = await (api as any).getGroupInfo(batch.map((e) => e.zaloId)) as { gridInfoMap?: Record<string, { name?: string }> };
        map = resp?.gridInfoMap ?? {};
      } catch (err) {
        console.warn('[TopicName] getGroupInfo lỗi:', err instanceof Error ? err.message : err);
      }
      for (const e of batch) {
        const name = map[e.zaloId]?.name?.trim();
        if (name && norm(name) !== norm(e.name) && await renameTopic(e, name, 'sửa hàng loạt (nhóm)')) { fixed++; await sleep(3500); }
      }
      await sleep(5000);
    }
    console.log(`[TopicName] Quét xong: đã sửa ${fixed} tên topic.` +
      (store.all().filter((e) => e.type === 0 && isBadName(e)).length
        ? ` Còn ${store.all().filter((e) => e.type === 0 && isBadName(e)).length} chat riêng chưa tra được tên (sẽ tự sửa khi người đó nhắn tới).`
        : ''));
  } catch (err) {
    console.warn('[TopicName] Quét sửa tên lỗi:', err);
  } finally {
    repairing = false;
  }
}

let repairTimer: ReturnType<typeof setInterval> | null = null;

/** Gọi sau khi đăng nhập Zalo: quét sau 90 giây, rồi mỗi 24 giờ. */
export function scheduleTopicRepair(api: ZaloAPI): void {
  setTimeout(() => { void repairTopicNames(api); }, 90_000).unref?.();
  if (repairTimer) clearInterval(repairTimer);
  repairTimer = setInterval(() => { void repairTopicNames(api); }, 24 * 60 * 60_000);
  repairTimer.unref?.();
}
