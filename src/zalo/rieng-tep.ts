/**
 * Gửi tệp lớn của Zalo (trên 50 MB) khi app "Một mối" nhờ qua cổng.
 *
 * Thư viện zca-js đọc trọn tệp vào bộ nhớ rồi gửi mọi khúc cùng lúc, tệp vài trăm MB là hết bộ nhớ máy chủ.
 * Ở đây đọc tới đâu gửi tới đó, ba khúc một lượt, khúc nào rớt thì gửi lại đúng khúc đó.
 *
 * Bản TypeScript của lib/rieng-tep.mjs trong app "Một mối": sửa bên này thì sửa cả bên kia.
 * Đường gọi và tham số giống zca-js và Zalo Web ngày 22/12/2026.
 */
import { createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import path from 'node:path';

const MB = 1048576;
const SONG_SONG = 3;
const LAN = 6;
/** Đợi Zalo ghép xong tệp: cứ hết một mốc mà chưa có link thì gửi lại khúc cuối để hỏi, y như Zalo Web */
export const CHO = { ghep: [45_000, 60_000, 90_000, 120_000, 180_000], khuc: 180_000, nghi: 800 };

interface YeuCau { duong: string; ten?: string; id: string; nhom?: boolean; ma?: string }
interface KetQua { ma: number; loi: string; v: Record<string, any> }

export const NGU = (ms: number, tin?: AbortSignal): Promise<void> => new Promise((ok) => {
  const h = setTimeout(ok, ms);
  tin?.addEventListener('abort', () => { clearTimeout(h); ok(); }, { once: true });
});
const HUY = (): Error => Object.assign(new Error('Đã huỷ, tệp chưa gửi.'), { code: 'huy' });
/** Các lần gửi đang chạy, để huỷ được giữa chừng */
const dangGui = new Map<string, AbortController>();

/** Mức tệp Zalo đang cho nick này: { mb, cam: đuôi tệp không nhận } */
export function mucTep(ctx: any): { mb: number; cam: string[] } {
  const s = ctx.settings?.features?.sharefile || {};
  const n = Number(s.max_size_share_file_v3);
  return { mb: n > 0 ? n : 100, cam: [].concat(s.restricted_ext_file || []).map((x) => String(x).toLowerCase()) };
}

/** Đọc câu trả lời mà vẫn giữ phần dữ liệu khi Zalo báo mã 1 (khúc này đã nhận rồi) */
export async function docTra(ctx: any, res: Response): Promise<KetQua> {
  if (!res.ok) throw new Error(`Máy chủ tệp của Zalo trả mã ${res.status}`);
  let o = await res.json() as any;
  const ma = Number(o.error_code) || 0;
  if (typeof o.data === 'string' && o.data) {
    const k = Buffer.from(ctx.secretKey, 'base64');
    const d = createDecipheriv(`aes-${k.length * 8}-cbc`, k, Buffer.alloc(16));
    const t = JSON.parse(Buffer.concat([d.update(o.data, 'base64'), d.final()]).toString('utf8'));
    o = t && 'error_code' in t ? t : { ...o, data: t };
  }
  return { ma: ma || Number(o.error_code) || 0, loi: String(o.error_message || ''), v: o.data && typeof o.data === 'object' ? o.data : {} };
}

/** ma: mã do bên gọi đặt để theo dõi và huỷ. Tiến độ báo qua sự kiện mm_tep của listener. */
export async function guiTepLon(api: any, ctx: any, utils: any, p: YeuCau): Promise<{ msgId: unknown }> {
  const muc = mucTep(ctx);
  const ten = String(p.ten || path.basename(p.duong));
  const duoi = path.extname(ten).slice(1).toLowerCase();
  const id = String(p.id);
  const L = api.listener;
  const huy = new AbortController();
  const tin = huy.signal;
  const ma = String(p.ma || '');
  if (muc.cam.includes(duoi)) throw new Error(`File extension "${duoi}" is not allowed`);
  const goc = api.zpwServiceMap?.file?.[0];
  if (!goc) throw new Error('Zalo không cho nick này gửi tệp');

  const f = await open(p.duong, 'r');
  const link = new Map<string, string>();
  const cho = new Map<string, () => void>();
  const nghe = (d: any): void => {
    const k = String(d?.fileId ?? '');
    if (!k || !d.fileUrl) return;
    link.set(k, d.fileUrl);
    cho.get(k)?.();
  };
  L?.on('upload_attachment', nghe);
  if (ma) dangGui.set(ma, huy);
  try {
    const size = (await f.stat()).size;
    if (!size) throw new Error('Tệp trống');
    if (size > muc.mb * MB) throw new Error(`File ${ten} size exceed maximum size of ${muc.mb}MB`);
    const s = Number(ctx.settings?.features?.sharefile?.chunk_size_file);
    const khuc = s >= 64_000 ? s : 256_000;
    const tong = Math.ceil(size / khuc);
    const noi = `${goc}/api/${p.nhom ? 'group' : 'message'}`;
    const toi = p.nhom ? { grid: id } : { toid: id };
    const clientId = Date.now();
    const md5 = createHash('md5');
    let ke = 0;
    let hang: Promise<unknown> = Promise.resolve();
    let xong = 0;
    let bao = 0;
    let cuoi: Buffer | null = null;
    // Để trong một hộp: TypeScript không theo được biến gán trong hàm con
    const kq: { v: Record<string, any> | null } = { v: null };

    /** Đọc khúc kế tiếp. Đọc lần lượt để mã md5 đúng thứ tự, dù gửi thì gửi song song. */
    const lay = (): Promise<{ k: number; b: Buffer }> | null => {
      const k = ke++;
      if (k >= tong) return null;
      const viec = hang.then(async () => {
        const b = Buffer.alloc(Math.min(khuc, size - k * khuc));
        let n = 0;
        while (n < b.length) {
          const r = await f.read(b, n, b.length - n, k * khuc + n);
          if (!r.bytesRead) throw new Error('Tệp bị thay đổi trong lúc gửi');
          n += r.bytesRead;
        }
        md5.update(b);
        if (k === tong - 1) cuoi = b;
        return { k, b };
      });
      hang = viec;
      return viec;
    };
    const mot = async (k: number, b: Buffer): Promise<KetQua> => {
      const params = utils.encodeAES(JSON.stringify({
        ...toi, totalChunk: tong, fileName: ten, clientId, totalSize: size, imei: ctx.imei, isE2EE: 0, jxl: 0, chunkId: k + 1,
      }));
      if (!params) throw new Error('Không mã hoá được yêu cầu');
      const B = `----mm${randomBytes(12).toString('hex')}`;
      const body = Buffer.concat([
        Buffer.from(`--${B}\r\nContent-Disposition: form-data; name="chunkContent"; filename="${ten.replace(/["\r\n]/g, '_')}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        b,
        Buffer.from(`\r\n--${B}--\r\n`),
      ]);
      return docTra(ctx, await utils.request(utils.makeURL(`${noi}/asyncfile/upload`, { type: p.nhom ? '11' : '2', params }), {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${B}` },
        body,
        signal: AbortSignal.any([tin, AbortSignal.timeout(CHO.khuc)]),
      }));
    };
    const nhan = (r: KetQua): void => {
      const g = String(r.v.fileId ?? '-1');
      if (!g || g === '-1' || (r.ma && r.ma !== 1)) return;
      kq.v = { ...r.v, fileId: g };
      const u = r.v.url || r.v.fileUrl;
      if (typeof u === 'string' && /^https?:/.test(u)) link.set(g, u);
    };
    const gui = async (k: number, b: Buffer): Promise<void> => {
      for (let lan = 1; ; lan++) {
        if (tin.aborted) throw HUY();
        let loi: unknown;
        try {
          const r = await mot(k, b);
          nhan(r);
          if (!r.ma || r.ma === 1) return;
          loi = Object.assign(new Error(r.loi || `Zalo báo lỗi ${r.ma}`), { code: r.ma });
          if (lan >= 2) lan = LAN;   // Zalo từ chối hẳn thì gửi lại nhiều lần cũng vậy
        } catch (err) { loi = err; }
        if (tin.aborted) throw HUY();
        if (lan >= LAN) throw loi;
        await NGU(Math.min(15_000, CHO.nghi * 2 ** (lan - 1)), tin);
      }
    };
    const noiTien = (het = false): void => {
      if (!ma || (!het && Date.now() - bao < 400)) return;
      bao = Date.now();
      L?.emit('mm_tep', { ma, n: Math.min(size, xong * khuc), tong: size });
    };
    const tho = async (): Promise<void> => {
      for (;;) {
        if (tin.aborted) return;
        const v = lay();
        if (!v) return;
        const { k, b } = await v;
        await gui(k, b);
        xong++;
        noiTien();
      }
    };

    noiTien(true);
    const T = Array.from({ length: Math.min(SONG_SONG, tong) }, tho);
    try { await Promise.all(T); } catch (err) { huy.abort(); await Promise.allSettled(T); throw err; }
    if (tin.aborted) throw HUY();
    const khucCuoi = cuoi as Buffer | null;
    if (!khucCuoi) throw new Error('Chưa đọc hết tệp');
    if (!kq.v) await gui(tong - 1, khucCuoi);
    if (!kq.v) throw new Error('Zalo nhận đủ tệp nhưng không trả mã tệp, tệp chưa được gửi. Thử lại sau ít phút.');
    const maTep = (): string => String(kq.v?.fileId);
    for (const ms of CHO.ghep) {
      if (link.has(maTep())) break;
      await Promise.race([new Promise<void>((ok) => { cho.set(maTep(), ok); }), NGU(ms, tin)]);
      if (tin.aborted) throw HUY();
      if (link.has(maTep())) break;
      await mot(tong - 1, khucCuoi).then(nhan).catch(() => { /* đợi mốc sau */ });
      if (tin.aborted) throw HUY();
    }
    const fileUrl = link.get(maTep());
    if (!fileUrl) throw new Error('Zalo nhận đủ tệp nhưng chưa ghép xong, tệp chưa được gửi. Thử lại sau ít phút.');
    if (tin.aborted) throw HUY();
    if (ma) dangGui.delete(ma);   // từ đây là gửi thật, không huỷ được nữa

    const params = utils.encodeAES(JSON.stringify({
      fileId: maTep(), checksum: md5.digest('hex'), checksumSha: '', extention: duoi, totalSize: size, fileName: ten,
      clientId: kq.v.clientFileId ?? clientId, fType: 1, fileCount: 0, fdata: '{}', ...toi, fileUrl, zsource: -1, ttl: 0,
    }));
    if (!params) throw new Error('Không mã hoá được yêu cầu');
    L?.emit('mm_tep', { ma, n: size, tong: size });
    let res: Response;
    try {
      res = await utils.request(utils.makeURL(`${noi}/asyncfile/msg`, { nretry: '0' }), {
        method: 'POST', body: new URLSearchParams({ params }), signal: AbortSignal.timeout(60_000),
      });
    } catch { throw new Error('Mất kết nối đúng lúc gửi, chưa chắc tệp đã đi. Xem lại trên điện thoại trước khi gửi lại.'); }
    const v = await utils.resolve(res);
    return { msgId: v?.msgId };
  } finally {
    L?.off('upload_attachment', nghe);
    if (ma && dangGui.get(ma) === huy) dangGui.delete(ma);
    await f.close();
  }
}

/** Huỷ một lần gửi đang tải khúc. Trả true nếu còn kịp. */
export function thoiTep(ma: unknown): boolean {
  const a = dangGui.get(String(ma));
  if (!a) return false;
  a.abort();
  return true;
}
