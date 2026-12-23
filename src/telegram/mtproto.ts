import { statSync } from 'fs';
import { basename } from 'path';
import { config } from '../config.js';
import { humanSize } from '../utils/format.js';

/**
 * Cầu nối file LỚN qua tài khoản Telegram cá nhân (giao thức MTProto).
 *
 * VÌ SAO CẦN:
 * Bot Telegram bị chặn cứng — tải xuống tối đa 20 MB, tải lên tối đa 50 MB.
 * Đó là giới hạn của Telegram, không sửa bằng code được. Tài khoản người dùng
 * thì được tới 2 GB (4 GB nếu có Premium). Nên khi gặp file quá lớn, bot nhờ
 * tài khoản cá nhân "vác" hộ, còn mọi thứ khác vẫn do bot làm như cũ.
 *
 * ĐIỀU KIỆN: cần 3 giá trị trong .env — TG_API_ID, TG_API_HASH, TG_SESSION.
 * Lấy bằng cách chạy MỘT LẦN:  npm run login-tg
 * Chưa có thì module này tự tắt, bot chạy y như trước (chỉ là không gửi được
 * file lớn), tuyệt đối không làm bot sập.
 *
 * LƯU Ý: file lớn sẽ hiện trên Telegram như do TÀI KHOẢN CÁ NHÂN gửi, không
 * phải bot — đây là hệ quả tất yếu của cách làm này.
 */

type TgClient = any;

let _client: TgClient | null = null;
let _connecting: Promise<TgClient | null> | null = null;
let _disabledReason: string | null = null;
/** ID Telegram của chính tài khoản lớn — để nhận ra tin do mình đăng. */
let _selfAccountId: number | undefined;

// ── Chống vòng lặp: nhận ra tin do CHÍNH BOT đăng bằng tài khoản lớn ─────────
//
// VẤN ĐỀ ĐÃ XẢY RA THẬT:
// Khi Zalo gửi sang file 72 MB, bot nhờ tài khoản cá nhân đăng lên Telegram.
// Tin đó hiện trong nhóm y như một tin bình thường DO NGƯỜI DÙNG GỬI. Bot đọc
// nhóm, thấy "tin mới của người dùng" → gửi ngược về Zalo → Zalo dội lại →
// lên Telegram lần nữa. Kết quả: mỗi file lớn nhân đôi ở cả hai bên.
//
// Không thể bỏ qua theo NGƯỜI GỬI, vì người dùng vẫn cần tự gửi file từ
// Telegram sang Zalo bằng chính tài khoản đó. Phải nhận diện chính xác TỪNG TIN.
//
// Hai lớp nhận diện, bù cho nhau:
//   1. Theo message_id — chắc chắn tuyệt đối, nhưng chỉ biết SAU khi gửi xong.
//   2. Theo (tên file + cỡ file) trong lúc đang gửi — bù đúng khoảng trống
//      giữa lúc Telegram tạo tin và lúc hàm gửi trả về id.

interface PendingSelfPost {
  fileName: string;
  size:     number;
  ts:       number;
}
const _pendingSelfPosts = new Set<PendingSelfPost>();
/** message_id → thời điểm ghi nhận */
const _selfPostedIds = new Map<number, number>();
/** Giữ id trong 30 phút: đủ lâu để cả tin đến muộn cũng bị chặn. */
const SELF_POSTED_TTL_MS = 30 * 60 * 1000;

function prunePosted(): void {
  const cutoff = Date.now() - SELF_POSTED_TTL_MS;
  for (const [id, ts] of _selfPostedIds) if (ts < cutoff) _selfPostedIds.delete(id);
}

/** Ghi nhận một message_id do bot tự đăng. */
export function markSelfPosted(msgId: number): void {
  if (!Number.isFinite(msgId) || msgId <= 0) return;
  _selfPostedIds.set(msgId, Date.now());
  prunePosted();
}

/**
 * Tin nhắn Telegram này có phải do CHÍNH BOT đăng bằng tài khoản lớn không?
 * Dùng ở đầu bộ xử lý tin Telegram để không gửi ngược về Zalo.
 */
 
export function isOurOwnTelegramPost(msg: any): boolean {
  const msgId = msg?.message_id;
  if (typeof msgId === 'number' && _selfPostedIds.has(msgId)) return true;

  // Chưa kịp biết id → so khớp theo tên + cỡ file của lượt đang gửi dở
  if (_pendingSelfPosts.size === 0) return false;

  const media = msg?.document ?? msg?.video ?? msg?.audio;
  const name: string | undefined = media?.file_name;
  const size: number | undefined = media?.file_size;
  if (!name && !size) return false;

  // Nếu biết người gửi mà lại KHÔNG phải tài khoản lớn thì chắc chắn không phải của bot
  const fromId: number | undefined = msg?.from?.id;
  if (fromId !== undefined && _selfAccountId !== undefined && fromId !== _selfAccountId) return false;

  for (const p of _pendingSelfPosts) {
    const nameMatch = !!name && p.fileName === name;
    const sizeMatch = !!size && p.size === size;
    if (nameMatch || sizeMatch) {
      if (typeof msgId === 'number') markSelfPosted(msgId);
      return true;
    }
  }
  return false;
}

/** Tài khoản lớn đã cấu hình đủ 3 giá trị chưa? */
export function isBigFileConfigured(): boolean {
  const c = config.mtproto;
  return !!(c.apiId && c.apiHash && c.session);
}

/**
 * Có được phép ĐĂNG file lên Telegram bằng tài khoản cá nhân không?
 * Mặc định TẮT — đây là chiều từng gây file nhân đôi ở cả hai bên.
 */
export function isBigFileUploadEnabled(): boolean {
  return config.mtproto.allowUpload && isBigFileConfigured();
}

/**
 * Có được phép TẢI file lớn từ Telegram về không? Mặc định BẬT.
 * Chiều này chỉ đọc tin có sẵn, không đăng gì dưới tên chính chủ.
 */
export function isBigFileDownloadEnabled(): boolean {
  return config.mtproto.allowDownload && isBigFileConfigured();
}

/** Lý do vì sao không tải xuống được (để hiện cho người dùng). */
export function bigFileDisabledReason(): string | null {
  if (!isBigFileConfigured()) {
    return 'chưa cấu hình tài khoản lớn (chạy: npm run login-tg)';
  }
  if (!config.mtproto.allowDownload) {
    return 'tính năng file lớn đang tắt (TG_BIGFILE_DOWNLOAD=0 trong .env)';
  }
  return _disabledReason;
}

/**
 * Kết nối (một lần, dùng lại về sau). Trả null nếu không dùng được.
 * Không bao giờ ném lỗi ra ngoài.
 */
export async function getBigFileClient(): Promise<TgClient | null> {
  if (_client) return _client;
  if (_disabledReason) return null;
  if (!isBigFileConfigured()) return null;
  if (_connecting) return _connecting;

  _connecting = (async () => {
    try {
      // Nạp động: chưa cài teleproto thì bot vẫn chạy bình thường
      const { TelegramClient, sessions } = await import('teleproto');
      const client = new TelegramClient(
        new sessions.StringSession(config.mtproto.session),
        config.mtproto.apiId,
        config.mtproto.apiHash,
        {
          connectionRetries: 3,
          // Bot chạy nền, không có ai ngồi trả lời câu hỏi đăng nhập
          autoReconnect: true,
          requestRetries: 2,
        },
      );
      await client.connect();

      const authorized = await client.isUserAuthorized();
      if (!authorized) {
        _disabledReason = 'phiên đăng nhập tài khoản lớn đã hết hạn (chạy lại: npm run login-tg)';
        console.warn(`[BigFile] ${_disabledReason}`);
        try { await client.disconnect(); } catch { /* ignore */ }
        return null;
      }

      const me = await client.getMe();
      const name = [me?.firstName, me?.lastName].filter(Boolean).join(' ') || me?.username || '?';
      // Nhớ id để phân biệt tin do bot đăng hộ với tin người dùng tự gõ
      _selfAccountId = me?.id !== undefined ? Number(me.id) : undefined;
      console.log(`[BigFile] Tài khoản lớn sẵn sàng: ${name} (tối đa 2 GB)`);
      _client = client;
      return client;
    } catch (err) {
      _disabledReason = `không kết nối được tài khoản lớn: ${err instanceof Error ? err.message : String(err)}`;
      console.warn(`[BigFile] ${_disabledReason}`);
      return null;
    } finally {
      _connecting = null;
    }
  })();

  return _connecting;
}

/**
 * TẢI XUỐNG một file lớn từ Telegram (chiều Telegram → Zalo).
 *
 * Bot chỉ biết `file_id`, mà `file_id` là của riêng bot — tài khoản cá nhân
 * không dùng được. Nên phải lấy lại chính TIN NHẮN đó theo (nhóm, số hiệu tin)
 * rồi tải phần đính kèm từ tin nhắn ấy. Tài khoản cá nhân phải là thành viên
 * của nhóm cầu nối — điều này luôn đúng vì chính chủ tạo ra nhóm đó.
 *
 * @returns đường dẫn file tạm, hoặc null nếu không làm được.
 */
export async function downloadBigMessageMedia(
  tgChatId: number,
  tgMessageId: number,
  destPath: string,
): Promise<string | null> {
  const client = await getBigFileClient();
  if (!client) return null;

  try {
    const { Api } = await import('teleproto');
    const msgs = await client.getMessages(tgChatId, { ids: [tgMessageId] });
    const msg = msgs?.[0];
    if (!msg) {
      console.warn(`[BigFile] Không tìm thấy tin ${tgMessageId} trong nhóm ${tgChatId}`);
      return null;
    }
    if (!msg.media) {
      console.warn(`[BigFile] Tin ${tgMessageId} không có file đính kèm`);
      return null;
    }
    void Api;

    const started = Date.now();
    await client.downloadMedia(msg, {
      outputFile: destPath,
      progressCallback: makeProgressLogger('Tải xuống'),
    });
    console.log(`[BigFile] Đã tải xuống tin ${tgMessageId} → ${destPath} (${Math.round((Date.now() - started) / 1000)}s)`);
    return destPath;
  } catch (err) {
    console.error('[BigFile] Tải xuống thất bại:', err);
    return null;
  }
}

/**
 * TẢI LÊN một file lớn vào nhóm/topic Telegram (chiều Zalo → Telegram).
 *
 * @returns message_id của tin vừa gửi, hoặc null nếu không làm được.
 */
export async function uploadBigFile(
  tgChatId: number,
  topicId: number | undefined,
  filePath: string,
  caption: string,
  opts?: { asVideo?: boolean; fileName?: string },
): Promise<number | null> {
  // ĐANG TẮT theo mặc định — xem config.mtproto.allowUpload để biết lý do.
  // Chặn ngay từ đây để dù có chỗ nào lỡ gọi tới cũng không đăng gì lên
  // Telegram dưới tên tài khoản cá nhân.
  if (!isBigFileUploadEnabled()) {
    console.log('[BigFile] Bỏ qua tải lên: tính năng đăng bằng tài khoản cá nhân đang TẮT.');
    return null;
  }

  const client = await getBigFileClient();
  if (!client) return null;

  try {
    const size = statSync(filePath).size;
    const started = Date.now();

    // teleproto KHÔNG nhận luồng đọc (ReadStream) — chỉ nhận đường dẫn, Buffer
    // hoặc CustomFile. Bản đầu truyền ReadStream nên nổ:
    //   "Could not create file from {fd:4, path:..., flags:'r', ...}"
    //
    // Dùng CustomFile để vừa đúng kiểu, vừa đặt được TÊN HIỂN THỊ thật. Nếu chỉ
    // truyền đường dẫn thì Telegram lấy tên file tạm ("dl_123.bin")
    // chứ không phải tên gốc ("ban-ve.zip").
    const uploads = await import('teleproto/client/uploads.js');
    const CustomFile = (uploads as { CustomFile?: unknown }).CustomFile
      ?? (uploads as { default?: { CustomFile?: unknown } }).default?.CustomFile;
    if (typeof CustomFile !== 'function') {
      throw new Error('teleproto: không tìm thấy CustomFile');
    }
    const displayName = opts?.fileName?.trim() || basename(filePath);
     
    const toSend = new (CustomFile as new (n: string, s: number, p: string) => unknown)(
      displayName, size, filePath,
    );

    // Đánh dấu TRƯỚC khi gửi. Telegram tạo tin ngay khi tải lên xong, có thể
    // trước cả lúc hàm này trả về id — không đánh dấu trước thì bot đọc thấy
    // tin đó và tưởng người dùng vừa gửi, rồi chuyển ngược về Zalo.
    const pending: PendingSelfPost = { fileName: displayName, size, ts: Date.now() };
    _pendingSelfPosts.add(pending);

    let sent;
    try {
      sent = await client.sendFile(tgChatId, {
        file: toSend,
        caption,
        parseMode: 'html',
        forceDocument: !opts?.asVideo,
        workers: 4,
        // Đưa vào đúng topic của nhóm diễn đàn
        ...(topicId !== undefined ? { replyTo: topicId } : {}),
        progressCallback: makeProgressLogger(`Tải lên ${displayName}`),
      });
    } finally {
      // Giữ thêm 30 giây phòng khi Telegram báo tin về chậm
      setTimeout(() => _pendingSelfPosts.delete(pending), 30_000).unref?.();
    }

    const msgId: number | undefined = sent?.id;
    if (typeof msgId === 'number') markSelfPosted(msgId);
    console.log(
      `[BigFile] Đã tải lên ${displayName} (${humanSize(size)}) ` +
      `trong ${Math.round((Date.now() - started) / 1000)}s, msgId=${msgId}`,
    );
    return msgId ?? null;
  } catch (err) {
    console.error('[BigFile] Tải lên thất bại:', err);
    return null;
  }
}

// ── Kênh kho: trạm trung chuyển file lớn Zalo → Telegram ────────────────────
//
// Tài khoản cá nhân đẩy file lên một kênh riêng tư (chỉ chính chủ + bot), rồi
// bot copyMessage sang topic (làm ở zalo/handler.ts). Khác uploadBigFile ở chỗ
// KHÔNG đăng gì vào nhóm cầu nối dưới tên chính chủ, nên không cần cơ chế
// chống vòng lặp: tin trong kênh kho là "channel_post", bộ xử lý tin của bot
// (chỉ nghe nhóm cầu nối và chat riêng) không bao giờ đụng tới.

/** Đã bật đường kênh kho chưa? (có tài khoản lớn + có TG_STORAGE_CHAT_ID) */
export function isStorageRelayEnabled(): boolean {
  return config.mtproto.storageChatId !== 0 && isBigFileConfigured();
}

/**
 * Lấy "địa chỉ" kênh kho cho thư viện. Phiên lưu dạng chuỗi không nhớ kênh nào
 * giữa các lần chạy, nên lần đầu có thể phải nạp danh sách hội thoại rồi mới
 * tìm ra. Kết quả được giữ lại cho các lần sau.
 */
let _storagePeer: unknown = null;
async function resolveStoragePeer(client: TgClient): Promise<unknown> {
  if (_storagePeer) return _storagePeer;
  const id = config.mtproto.storageChatId;
  try {
    _storagePeer = await client.getInputEntity(id);
  } catch {
    await client.getDialogs({ limit: 300 });
    _storagePeer = await client.getInputEntity(id);
  }
  return _storagePeer;
}

/**
 * Đẩy một file lên kênh kho bằng tài khoản cá nhân.
 * @returns số hiệu tin trong kênh kho (bot dùng để copyMessage), null nếu không làm được.
 */
export async function uploadToStorage(
  filePath: string,
  opts?: { asVideo?: boolean; fileName?: string },
): Promise<number | null> {
  if (!isStorageRelayEnabled()) return null;
  const client = await getBigFileClient();
  if (!client) return null;

  try {
    const size = statSync(filePath).size;
    const started = Date.now();
    // Xem chú thích trong uploadBigFile: phải dùng CustomFile để giữ đúng tên gốc
    const uploads = await import('teleproto/client/uploads.js');
    const CustomFile = (uploads as { CustomFile?: unknown }).CustomFile
      ?? (uploads as { default?: { CustomFile?: unknown } }).default?.CustomFile;
    if (typeof CustomFile !== 'function') throw new Error('teleproto: không tìm thấy CustomFile');
    const displayName = opts?.fileName?.trim() || basename(filePath);
    const toSend = new (CustomFile as new (n: string, s: number, p: string) => unknown)(displayName, size, filePath);

    const peer = await resolveStoragePeer(client);
    const sent = await client.sendFile(peer, {
      file: toSend,
      forceDocument: !opts?.asVideo,
      workers: 4,
      progressCallback: makeProgressLogger(`Kênh kho ← ${displayName}`),
    });
    const msgId: number | undefined = sent?.id;
    console.log(
      `[BigFile] Đã đẩy ${displayName} (${humanSize(size)}) lên kênh kho ` +
      `trong ${Math.round((Date.now() - started) / 1000)}s, msgId=${msgId}`,
    );
    return typeof msgId === 'number' ? msgId : null;
  } catch (err) {
    _storagePeer = null;   // lần sau tìm lại kênh từ đầu
    console.error('[BigFile] Đẩy lên kênh kho thất bại:', err);
    return null;
  }
}

/** Xoá một tin khỏi kênh kho (sau khi bot đã chép sang topic). Không bao giờ ném lỗi. */
export async function deleteFromStorage(msgId: number): Promise<void> {
  try {
    const client = await getBigFileClient();
    if (!client) return;
    await client.deleteMessages(await resolveStoragePeer(client), [msgId], { revoke: true });
  } catch (err) {
    console.warn(`[BigFile] Không xoá được tin ${msgId} khỏi kênh kho (không sao, chỉ tốn chỗ):`, err);
  }
}

/**
 * In tiến độ mỗi 10% để log không bị ngập.
 *
 * CẨN THẬN: teleproto lúc trả về BigInt, lúc trả về Number tuỳ chỗ gọi. Bản
 * đầu viết `done * 100n` nên khi nhận Number là nổ ngay
 * "Cannot mix BigInt and other types" — và vì hàm này chạy TRONG lúc tải,
 * lỗi đó làm rớt TOÀN BỘ việc tải file lớn. Nay ép cả hai về Number trước.
 */
export function makeProgressLogger(label: string): (done: unknown, total: unknown) => void {
  let lastPct = -10;
  const toNum = (v: unknown): number => {
    if (typeof v === 'bigint') return Number(v);
    if (typeof v === 'number') return v;
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  return (done: unknown, total: unknown) => {
    try {
      const d = toNum(done);
      const t = toNum(total);
      if (t <= 0) return;
      const pct = Math.floor((d / t) * 100);
      if (pct >= lastPct + 10) {
        lastPct = pct;
        console.log(`[BigFile] ${label}: ${pct}%`);
      }
    } catch { /* in tiến độ hỏng thì kệ, KHÔNG được làm rớt việc truyền file */ }
  };
}

/** Ngắt kết nối (gọi lúc tắt bot). */
export async function closeBigFileClient(): Promise<void> {
  const c = _client;
  _client = null;
  if (!c) return;
  try { await c.disconnect(); } catch { /* đang thoát */ }
}
