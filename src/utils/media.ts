import axios from 'axios';
import { createWriteStream, mkdirSync } from 'fs';
import { unlink, rmdir, readdir, stat } from 'fs/promises';
import { spawn } from 'child_process';
import path from 'path';
import os from 'os';
import { moTepKin } from '../zalo/tep-kin.js';

const TMP_DIR = path.join(os.tmpdir(), 'zalo-tg');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

/**
 * Xoá file/thư mục tạm còn sót từ những lần chạy trước.
 *
 * Bot tải mọi ảnh/video/file qua thư mục này. Nếu process bị kill giữa chừng
 * (hoặc code bỏ quên một nhánh cleanup) thì file nằm lại vĩnh viễn — nhiều
 * topic thì ổ đĩa đầy chỉ là chuyện thời gian.
 *
 * @param maxAgeMs Chỉ xoá thứ cũ hơn ngưỡng này (mặc định 1 giờ) để không đụng
 *                 vào file mà một tiến trình khác đang tải dở.
 */
export async function sweepTempDir(maxAgeMs = 60 * 60 * 1000): Promise<void> {
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  let entries: string[];
  try { entries = await readdir(TMP_DIR); }
  catch { return; }   // thư mục chưa tồn tại → không có gì để dọn

  for (const name of entries) {
    const full = path.join(TMP_DIR, name);
    try {
      const st = await stat(full);
      if (st.mtimeMs >= cutoff) continue;
      if (st.isDirectory()) {
        // Thư mục con của preserveName: xoá file bên trong rồi xoá thư mục
        for (const inner of await readdir(full)) {
          await unlink(path.join(full, inner)).catch(() => undefined);
        }
        await rmdir(full).catch(() => undefined);
      } else {
        await unlink(full);
      }
      removed++;
    } catch { /* bỏ qua từng mục lỗi */ }
  }
  if (removed > 0) console.log(`[Media] Đã dọn ${removed} mục tạm cũ trong ${TMP_DIR}`);
}

/**
 * Cấp một đường dẫn file tạm CHƯA tải gì cả — dùng khi bên khác tự ghi vào
 * (ví dụ tài khoản lớn MTProto tải file về). Người gọi phải tự dọn bằng cleanTemp().
 */
export function reserveTempPath(fileName: string): string {
  mkdirSync(TMP_DIR, { recursive: true });
  const safe = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128) || 'file.bin';
  const subdir = path.join(TMP_DIR, `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`);
  mkdirSync(subdir, { recursive: true });
  return path.join(subdir, safe);
}

/**
 * Download a remote URL to a temp file. Returns the local file path.
 *
 * @param url        Remote URL to fetch.
 * @param fileName   Suggested file name (gets sanitized).
 * @param options.preserveName  If true, keep the file name EXACTLY as provided
 *   (sanitized but with no `<timestamp>_<random>_` prefix). The downloaded file
 *   lives in a unique random sub-directory so concurrent downloads with the
 *   same name don't collide. Use this when the file name is going to be sent
 *   to a third-party service (e.g. uploading TG→Zalo) and the user-visible
 *   name must stay clean. Caller must clean up the file via cleanTemp().
 */
export async function downloadToTemp(
  url: string,
  fileName?: string,
  options?: { preserveName?: boolean },
): Promise<string> {
  mkdirSync(TMP_DIR, { recursive: true });

  // Sanitize filename and add a unique prefix so concurrent downloads
  // with the same logical name (e.g. multiple 'photo.jpg' in a media group)
  // do not overwrite each other.
  const baseName = (fileName ?? `download_${Date.now()}`)
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 128);

  let filePath: string;
  if (options?.preserveName) {
    // Put the file in a unique subdir so the basename can stay clean
    const subdir = path.join(TMP_DIR, `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`);
    mkdirSync(subdir, { recursive: true });
    filePath = path.join(subdir, baseName);
  } else {
    filePath = path.join(TMP_DIR, `${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${baseName}`);
  }

  // TẢI CÓ KIỂM TRA + TỰ TẢI LẠI.
  //
  // Máy chủ ảnh Zalo đôi khi trả 200 nhưng thân RỖNG
  // (nhất là khi hỏi ngay lúc tin vừa tới) → file tạm 0 byte → Telegram từ chối
  // "400: file must be non-empty" → ảnh biến mất.
  //
  // Giờ: file rỗng hoặc cụt (ngắn hơn Content-Length) = THẤT BẠI, chờ một nhịp
  // rồi tải lại, tối đa DOWNLOAD_ATTEMPTS lần. Hết lượt thì NÉM LỖI để nơi gọi
  // biết mà báo, không bao giờ trả về một file rỗng nữa.
  //
  // 409 = máy chủ ảnh gốc (zCloud) vừa nhận ảnh, chưa cho xem ngay:
  // đợi lâu hơn, tối đa 6 lần trong khoảng 40 giây.
  let lastErr: unknown;
  let tries = DOWNLOAD_ATTEMPTS;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      await downloadOnce(url, filePath);
      return filePath;
    } catch (err) {
      lastErr = err;
      await unlink(filePath).catch(() => undefined);
      // 4xx (trừ 408/429) = link hết hạn / bị chặn: tải lại cũng vô ích
      const status = (err as { response?: { status?: number } })?.response?.status;
      const hopeless = typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429;
      if (status === 409) tries = NOT_READY_ATTEMPTS;
      if (hopeless || attempt >= tries) break;
      const why = err instanceof Error ? err.message : String(err);
      console.warn(`[Media] Tải lỗi lần ${attempt}/${tries} (${why}) — thử lại: ${url.slice(0, 120)}`);
      await new Promise(r => setTimeout(r, DOWNLOAD_RETRY_BASE_MS * attempt * attempt));
    }
  }
  if (options?.preserveName) await rmdir(path.dirname(filePath)).catch(() => undefined);
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** Số lần thử tải một file trước khi chịu thua. */
const DOWNLOAD_ATTEMPTS = 3;
/** Số lần thử khi máy chủ báo 409 (ảnh chưa sẵn sàng): nghỉ 0,7 · 2,8 · 6,3 · 11 · 17 giây. */
const NOT_READY_ATTEMPTS = 6;
/** Nghỉ giữa các lần thử: 0,7 giây rồi 2,8 giây (base × lần²). */
const DOWNLOAD_RETRY_BASE_MS = 700;

/** Lỗi "tải về được nhưng file rỗng/cụt" — để log đọc là hiểu ngay. */
export class EmptyDownloadError extends Error {}

/** Tải MỘT lần vào filePath. Ném lỗi nếu mạng lỗi, file rỗng, hoặc file cụt. */
async function downloadOnce(url: string, filePath: string): Promise<void> {
  const resp = await axios.get<NodeJS.ReadableStream>(url, {
    responseType: 'stream',
    timeout: 30_000,
    maxRedirects: 5,
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ZaloTGBridge/1.0)' },
  });

  await new Promise<void>((resolve, reject) => {
    const writer = createWriteStream(filePath);
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      writer.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    // Lỗi ở phía ĐỌC (đứt mạng giữa chừng) trước đây không được bắt → promise
    // treo mãi hoặc để lại file tải dở mà code vẫn coi là thành công.
    resp.data.on('error', fail);
    // Máy chủ cắt kết nối giữa chừng mà không báo lỗi → không được treo mãi
    resp.data.on('aborted', () => fail(new Error('kết nối bị cắt giữa chừng')));
    writer.on('error', fail);
    writer.on('finish', () => { if (!settled) { settled = true; resolve(); } });
    // Cuộc trò chuyện mã hoá đầu cuối: thứ tải về là bản mã, mở ngay trên đường ghi xuống đĩa
    const kin = moTepKin(url);
    if (kin) { kin.on('error', fail); resp.data.pipe(kin).pipe(writer); } else resp.data.pipe(writer);
  });

  const size = (await stat(filePath)).size;
  if (size === 0) throw new EmptyDownloadError('máy chủ trả về file RỖNG (0 byte)');
  // Chỉ so với Content-Length khi thân không bị nén (nén thì hai con số khác nhau là đúng)
  const headers = (resp as { headers?: Record<string, unknown> }).headers ?? {};
  const expected = Number(headers['content-length']);
  if (!headers['content-encoding'] && Number.isFinite(expected) && expected > 0 && size < expected) {
    throw new EmptyDownloadError(`file bị CỤT: ${size}/${expected} byte`);
  }
}

/** Remove a temp file, ignoring errors. Also removes the parent dir if
 *  it was created by downloadToTemp with preserveName (a random subdir). */
export async function cleanTemp(filePath: string): Promise<void> {
  try { await unlink(filePath); } catch { /* ignore */ }
  // If parent is a downloadToTemp-managed subdir (matches our naming pattern
  // and is inside TMP_DIR), remove it too. rmdir only succeeds if empty —
  // safe even if other code has files there.
  try {
    const parent = path.dirname(filePath);
    if (parent !== TMP_DIR && parent.startsWith(TMP_DIR)) {
      await rmdir(parent);
    }
  } catch { /* ignore — non-empty or not ours */ }
}

/**
 * Convert an audio file to M4A (AAC) using ffmpeg.
 * Returns the path to the converted file (caller must clean it up).
 */
export async function convertToM4a(inputPath: string): Promise<string> {
  mkdirSync(TMP_DIR, { recursive: true });
  const outputPath = path.join(TMP_DIR, `voice_${Date.now()}.m4a`);
  await new Promise<void>((resolve, reject) => {
    const ff = spawn(FFMPEG, [
      '-y', '-i', inputPath,
      '-c:a', 'aac', '-b:a', '64k', '-ar', '44100',
      '-vn', outputPath,
    ]);
    ff.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`)));
    ff.on('error', reject);
  });
  return outputPath;
}

/**
 * Extract the first frame of a video as a JPEG thumbnail.
 * Returns the path to the thumbnail file (caller must clean it up).
 */
export async function extractVideoThumbnail(videoPath: string): Promise<string> {
  mkdirSync(TMP_DIR, { recursive: true });
  const outputPath = path.join(TMP_DIR, `thumb_${Date.now()}.jpg`);
  await new Promise<void>((resolve, reject) => {
    const ff = spawn(FFMPEG, [
      '-y', '-i', videoPath,
      '-vframes', '1',
      '-q:v', '5',    // quality 1-31, lower=better; 5 is ~90% JPEG
      '-vf', 'scale=\'min(720,iw)\':-2',  // max 720px wide, keep aspect
      outputPath,
    ]);
    ff.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg thumb exit ${code}`)));
    ff.on('error', reject);
  });
  return outputPath;
}

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm', '.flv']);

/** Guess media type from filename or URL. */
export function detectMediaType(fileNameOrUrl: string): 'image' | 'video' | 'document' {
  const lower = fileNameOrUrl.toLowerCase();
  const ext   = path.extname(lower.split('?')[0] ?? '');
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (/\.(jpg|jpeg|png|gif|webp)(\?|$)/.test(lower)) return 'image';
  if (/\.(mp4|mov|avi|mkv|webm)(\?|$)/.test(lower))  return 'video';
  return 'document';
}
