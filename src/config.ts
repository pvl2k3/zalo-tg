import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** Root của project (src/../) */
const PROJECT_ROOT = path.resolve(__dirname, '..');

function requireEnv(key: string): string {
  const val = process.env[key];
  if (!val) throw new Error(`Missing required environment variable: ${key}`);
  return val;
}

function resolvePath(envVal: string | undefined, defaultRelative: string): string {
  const raw = envVal ?? defaultRelative;
  // Already absolute → use as-is, otherwise resolve from project root
  return path.isAbsolute(raw) ? raw : path.resolve(PROJECT_ROOT, raw);
}

export const config = {
  telegram: {
    token:   requireEnv('TG_TOKEN'),
    groupId: Number(requireEnv('TG_GROUP_ID')),
    /**
     * Tin Telegram cũ hơn ngần này thì KHÔNG chuyển sang Zalo nữa.
     *
     * Telegram giữ lại các tin bot chưa xử lý và phát lại toàn bộ ngay khi bot
     * khởi động. Không chặn thì mỗi lần khởi động lại, tin cũ hàng giờ trước
     * sẽ đổ ập vào Zalo.
     *
     * 5 phút: đủ để khởi động lại nhanh không mất tin đang trao đổi dở,
     * nhưng không đủ để lôi cả đống tin cũ ra.
     */
    maxMessageAgeSec: Number(process.env.TG_MAX_MESSAGE_AGE_SEC ?? 300) || 300,
  },
  zalo: {
    credentialsPath: resolvePath(process.env.ZALO_CREDENTIALS_PATH, 'credentials.json'),
  },
  /**
   * Tài khoản Telegram cá nhân dùng để vác file lớn (>20 MB tải xuống,
   * >50 MB tải lên) — thứ mà bot không làm được.
   *
   * Cả 3 giá trị đều KHÔNG bắt buộc: thiếu thì tính năng file lớn tự tắt,
   * bot vẫn chạy bình thường. Lấy bằng cách chạy một lần: npm run login-tg
   */
  mtproto: {
    apiId:   Number(process.env.TG_API_ID ?? 0) || 0,
    apiHash: process.env.TG_API_HASH ?? '',
    session: process.env.TG_SESSION ?? '',

    /**
     * CÓ cho phép ĐĂNG file lên Telegram bằng tài khoản cá nhân không?
     * Mặc định: KHÔNG.
     *
     * Chiều này (Zalo → Telegram, file > 50 MB) là thứ gây rắc rối:
     *   - File hiện ra như do chính chủ gửi, không phải bot → khó hiểu
     *   - Bot đọc lại chính tin đó rồi gửi ngược về Zalo → nhân đôi ở cả hai bên
     * File Zalo > 50 MB sẽ hiện thông báo kèm link Zalo.
     *
     * Bật lại: đặt TG_BIGFILE_UPLOAD=1 trong .env
     */
    allowUpload: /^(1|true|yes|on)$/i.test(process.env.TG_BIGFILE_UPLOAD ?? ''),

    /**
     * CÓ cho phép TẢI file lớn TỪ Telegram về không? Mặc định: CÓ.
     *
     * Chiều này (Telegram → Zalo, file > 20 MB) an toàn: nó chỉ ĐỌC một tin
     * đã có sẵn, không đăng gì dưới tên chính chủ, nên không gây vòng lặp.
     * Đây cũng là chiều mà bot Telegram bó tay hoàn toàn (chặn cứng ở 20 MB).
     *
     * Tắt: đặt TG_BIGFILE_DOWNLOAD=0 trong .env
     */
    allowDownload: !/^(0|false|no|off)$/i.test(process.env.TG_BIGFILE_DOWNLOAD ?? ''),

    /**
     * "Kênh kho": kênh Telegram RIÊNG TƯ chỉ có chính chủ + bot, dùng làm trạm
     * trung chuyển cho file Zalo > 50 MB (chiều Zalo → Telegram).
     *
     * Tài khoản cá nhân đẩy file lên kênh này, rồi BOT sao chép sang topic.
     * Nhờ vậy file trong topic do bot đăng (không mang tên chính chủ) và không
     * thể dội ngược về Zalo — tức là hết cả hai lý do khiến allowUpload bị tắt.
     *
     * Giá trị là id kiểu Bot API (-100…). 0 = chưa bật.
     * Tạo kênh + tự ghi giá trị này: node scripts/tao-kenh-kho.mjs
     */
    storageChatId: Number(process.env.TG_STORAGE_CHAT_ID ?? 0) || 0,
  },
  dataDir: resolvePath(process.env.DATA_DIR, 'data'),
} as const;
