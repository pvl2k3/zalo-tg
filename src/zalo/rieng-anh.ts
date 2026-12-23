/**
 * Gửi ảnh gốc, không giảm chất lượng, cho nick có gói zCloud.
 *
 * Thư viện zca-js chỉ biết cổng ảnh HD nên ảnh nào gửi bằng nó cũng mang nhãn HD. Zalo máy tính và Zalo Web:
 * nick có zCloud thì tải ảnh lên máy chủ ảnh gốc (zcloud_up_file) rồi gửi tin kèm is_original.
 * Ảnh gốc không đi được thì gửi lại theo cách cũ để tin luôn tới nơi, và báo lý do cho nơi gọi.
 *
 * Bản TypeScript của lib/rieng-anh.mjs trong app "Một mối": sửa bên này thì sửa cả bên kia.
 * Đường gọi và tham số lấy từ mã Zalo Web ngày 22/12/2026.
 */
import { createDecipheriv, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { docTra, NGU } from './rieng-tep.js';

const MB = 1048576;
const LAN = 3;
const SONG_SONG = 3;
/** Mã gói không được gửi ảnh gốc: miễn phí, đã hết hạn, đang chờ gia hạn. Gói zCloud đang dùng là 0. */
const GOI_KHONG = new Set<number | null>([-1, 69, 100]);
/**
 * link: các mốc hỏi lại khi máy chủ nhận đủ ảnh mà chưa trả link.
 * hoi: bao lâu mới hỏi lại gói của nick một lần (xem hoiGoi). nghi: nghỉ thử ảnh gốc sau 3 lần liền bị từ chối.
 * xem: các mốc hỏi máy chủ ảnh đã cho xem ảnh vừa tải lên chưa.
 */
export const CHO_ANH = { link: [1500, 2500, 4000, 7000], khuc: 120_000, lai: 800, hoi: 36e5, nghi: 36e5, xem: [0, 400, 800, 1500, 2500, 3000] };

interface TinhTrang { hoi: number; truot: number; nghi: number; goi?: number; loi?: string; dang?: Promise<void> | null }
interface LinkAnh { thuong: string; hd: string; nho: string }
interface AnhLen extends LinkAnh { photoId: string; w: number; h: number; cach: string }
interface NgheLink { link: Map<string, LinkAnh>; doi: Map<string, () => void>; thoi: () => void }
export interface MucAnh { goc: boolean; goi: number | null; bat: number | null; may: boolean; mb: number; loi?: string }
/** tin: y như tham số đầu của api.sendMessage. sapGui, daGui: được gọi ngay trước và sau mỗi tin, vì tải ảnh lên có thể lâu */
export interface YeuCauAnh { tin: any; id: string; nhom?: boolean; sapGui?: () => void; daGui?: (msgId: string | number) => void }
/** Y như api.sendMessage trả về, thêm goc (đã gửi ảnh gốc chưa), ly (vì sao phải gửi HD), cach (lấy link ảnh bằng cách nào), doi (đợi bao nhiêu mili giây cho ảnh xem được, -1 là quá mốc) */
export interface KetQuaAnh { message?: any; attachment?: any[]; goc?: boolean; ly?: string; cach?: string; doi?: number }

const nho = new WeakMap<object, TinhTrang>();
const noiBo = (ten: string): Promise<any> => import(new URL(ten, import.meta.resolve('zca-js')).href);

/** Trí nhớ riêng của từng lần đăng nhập */
export function batDauAnh(api: any): TinhTrang {
  const s: TinhTrang = { hoi: 0, truot: 0, nghi: 0 };
  nho.set(api, s);
  return s;
}

/**
 * Nick này gửi được ảnh gốc không: { goc, goi: mã gói zCloud, bat: Zalo có bật cờ không, may: có máy chủ ảnh gốc không,
 * mb: ảnh to nhất, loi: vì sao chưa biết gói }. Chưa biết chắc là có gói thì không gửi ảnh gốc.
 */
export function mucAnh(api: any, ctx: any): MucAnh {
  const c = ctx.settings?.features?.file_photo_limit || {};
  const s = nho.get(api) || batDauAnh(api);
  const goi = s.goi ?? null;
  const may = Boolean(api.zpwServiceMap?.zcloud_up_file?.[0]);
  const bat = c.enable_upload_original ?? null;
  return {
    goc: may && bat !== 0 && goi !== null && !GOI_KHONG.has(goi), goi, bat, may,
    mb: Math.floor((Number(c.resolutionLimit?.original?.size) || 100 * MB) / MB),
    ...(goi === null && s.loi ? { loi: s.loi } : {}),
  };
}

/**
 * Hỏi Zalo gói zCloud của nick, y như Zalo Web làm lúc mở: lấy chìa của zCloud rồi xem mức dùng. Chỉ đọc.
 * Có gói thì 6 giờ hỏi lại một lần, không có gói thì 1 giờ (để mua xong là dùng được), hỏi hỏng thì 5 phút.
 */
export function hoiGoi(api: any, ctx: any, utils: any): Promise<void> {
  const s = nho.get(api) || batDauAnh(api);
  const nghi = CHO_ANH.hoi * (s.goi === undefined ? 1 / 12 : GOI_KHONG.has(s.goi) ? 1 : 6);
  if (s.dang) return s.dang;
  if (Date.now() - s.hoi < nghi) return Promise.resolve();
  s.hoi = Date.now();
  const lay = (u: string, headers: Record<string, string> = {}): Promise<Response> =>
    utils.request(utils.makeURL(u), { method: 'GET', headers, signal: AbortSignal.timeout(10_000) });
  s.dang = (async () => {
    try {
      let k: any = await utils.resolve(await lay('https://wpa.chat.zalo.me/api/getCloudViewerKey'));
      if (typeof k === 'string') k = JSON.parse(k);
      if (!k?.viewer_key || !k.enk) throw new Error('Zalo không cấp chìa zCloud');
      const r = await lay(`${api.zpwServiceMap?.zcloud?.[0] || 'https://zcld.chat.zalo.me'}/cloudmedia/info/pc/v1/usage-mycloud`, { 'cloud-viewer-key': k.viewer_key });
      const o: any = r.ok ? await r.json() : { error_code: r.status };
      if (typeof o.data !== 'string' || !o.data) throw new Error(`Zalo không cho xem gói (mã ${o.error_code})`);
      const chia = Buffer.from(k.enk, 'base64');
      const b = Buffer.from(o.data, 'base64');
      const d = createDecipheriv(`aes-${chia.length * 8}-cbc`, chia, b.subarray(0, 16)); // 16 byte đầu là vector khởi đầu
      const v = JSON.parse(Buffer.concat([d.update(b.subarray(16)), d.final()]).toString('utf8'));
      const g = Number(v?.plan ?? NaN);
      if (Number.isNaN(g)) throw new Error('câu trả lời của Zalo không có mã gói');
      s.goi = g;
      s.loi = '';
    } catch (e: any) {
      s.loi = String(e?.message ?? e).slice(0, 150);
    } finally { s.dang = null; }
  })();
  return s.dang;
}

/** Chiều xoay của ảnh ghi trong Exif, từ 1 tới 8 */
function chieuXoay(t: Buffer): number {
  try {
    const le = t.toString('latin1', 0, 2) === 'II';
    const u16 = (o: number): number => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
    const d = le ? t.readUInt32LE(4) : t.readUInt32BE(4);
    for (let k = 0, n = u16(d); k < n; k++) {
      const o = d + 2 + k * 12;
      if (u16(o) !== 0x112) continue;
      const v = u16(o + 8);
      return v >= 1 && v <= 8 ? v : 1;
    }
  } catch { /* Exif hỏng thì coi như không xoay */ }
  return 1;
}
const exifXoay = (n: number): Buffer => Buffer.from(`ffe100224578696600004d4d002a0000000800010112000300000001000${n}000000000000`, 'hex');

/**
 * Đọc cỡ ảnh và bỏ phần thông tin riêng (nơi chụp, máy chụp) như Zalo máy tính vẫn làm.
 * Điểm ảnh giữ nguyên từng byte, chiều xoay được giữ lại. Trả { b, w, h } hoặc null.
 */
export function xemAnh(b: Buffer): { b: Buffer; w: number; h: number } | null {
  if (b.length < 30) return null;
  if (b.readUInt32BE(0) === 0x89504e47) { // PNG
    const giu = [b.subarray(0, 8)];
    const w = b.readUInt32BE(16);
    const h = b.readUInt32BE(20);
    let i = 8;
    while (i + 12 <= b.length) {
      const e = i + 12 + b.readUInt32BE(i);
      const k = b.toString('latin1', i + 4, i + 8);
      if (e > b.length) return { b, w, h };
      if (!['eXIf', 'tEXt', 'iTXt', 'zTXt'].includes(k)) giu.push(b.subarray(i, e));
      i = e;
      if (k === 'IEND') break;
    }
    return { b: Buffer.concat(giu), w, h };
  }
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const k = b.toString('latin1', 12, 16);
    if (k === 'VP8X') return { b, w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27, 3) + 1 };
    if (k === 'VP8L') { const n = b.readUInt32LE(21); return { b, w: (n & 0x3fff) + 1, h: ((n >>> 14) & 0x3fff) + 1 }; }
    return { b, w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
  }
  if (b.readUInt16BE(0) !== 0xffd8) return null;
  const giu = [b.subarray(0, 2)];
  let i = 2, xoay = 1, w = 0, h = 0;
  for (;;) {
    if (i + 4 > b.length || b[i] !== 0xff) return null;
    const m = b[i + 1]!;
    if (m === 0xff) { i++; continue; }
    if (m === 0xda) break; // từ đây trở đi là điểm ảnh
    const e = i + 2 + b.readUInt16BE(i + 2);
    if (e > b.length) return null;
    if (m === 0xe1 && b.toString('latin1', i + 4, i + 10) === 'Exif\0\0') xoay = chieuXoay(b.subarray(i + 10, e));
    else giu.push(b.subarray(i, e));
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) { h = b.readUInt16BE(i + 5); w = b.readUInt16BE(i + 7); }
    i = e;
  }
  if (!w || !h) return null;
  giu.push(b.subarray(i));
  if (xoay > 1) giu.splice(giu[1]![1] === 0xe0 ? 2 : 1, 0, exifXoay(xoay));
  return { b: Buffer.concat(giu), ...(xoay >= 5 ? { w: h, h: w } : { w, h }) };
}

/** Zalo có thể báo link ảnh qua đường nhận tin (photo_success) thay vì trong câu trả lời. zca-js bỏ qua tin báo này nên phải tự nghe. */
async function ngheLink(api: any): Promise<NgheLink> {
  const ws = api.listener?.ws;
  const link = new Map<string, LinkAnh>();
  const doi = new Map<string, () => void>();
  if (typeof ws?.addEventListener !== 'function') return { link, doi, thoi: () => undefined };
  const { decodeEventData } = await noiBo('./utils.js');
  const nghe = async (ev: any): Promise<void> => {
    try {
      const d = ev.data;
      if (!Buffer.isBuffer(d) || d[0] !== 1 || d.readUInt16LE(1) !== 601 || d[3] !== 0) return;
      const v = (await decodeEventData(JSON.parse(d.toString('utf8', 4)), api.listener.cipherKey))?.data;
      for (const c of v?.controls || []) {
        const x = c.content;
        if (x?.act_type !== 'photo_success' || !x.fileId) continue;
        const u = typeof x.data === 'string' ? JSON.parse(x.data) : x.data || {};
        const k = String(x.fileId);
        if (!u.org && !u.hd) continue;
        link.set(k, { thuong: u.org || u.hd, hd: u.hd || u.org, nho: u.thumb || u.hd || u.org });
        doi.get(k)?.();
      }
    } catch { /* tin báo khác */ }
  };
  ws.addEventListener('message', nghe);
  return { link, doi, thoi: () => ws.removeEventListener('message', nghe) };
}

/** Zalo trả mã lỗi, khác với rớt mạng hay quá giờ (DOMException cũng có code là số) */
const tuZalo = (e: any): boolean => typeof e?.code === 'number' && !(e instanceof DOMException);
const laAnh = (t: unknown): t is string => typeof t === 'string' && /\.(jpe?g|png|webp)$/i.test(t);

/** Tải một ảnh lên máy chủ ảnh gốc */
async function taiAnh(api: any, ctx: any, utils: any, duong: string, ma: number, { id, nhom, mb }: { id: string; nhom?: boolean; mb: number }, N: NgheLink): Promise<AnhLen> {
  const ten = path.basename(duong);
  const a = xemAnh(await readFile(duong));
  if (!a) throw new Error(`không đọc được cỡ của ${path.extname(ten)}`);
  if (a.b.length > mb * MB) throw new Error(`ảnh lớn hơn ${mb} MB`);
  const s = Number(ctx.settings.features.sharefile.chunk_size_file);
  const khuc = s >= 64_000 ? s : 256_000;
  const tong = Math.ceil(a.b.length / khuc);
  const url = `${api.zpwServiceMap.zcloud_up_file[0]}/api/${nhom ? 'group' : 'message'}/zcloud-upload/photo`;
  let kq = '';
  let cach = 'ngay';
  const mot = async (k: number): Promise<void> => {
    const params = utils.encodeAES(JSON.stringify({
      totalChunk: tong, fileName: ten, clientId: ma, totalSize: a.b.length, imei: ctx.imei, chunkId: k + 1,
      ...(nhom ? { grid: id } : { toid: id }),
    }));
    if (!params) throw new Error('không mã hoá được yêu cầu');
    const B = `----mm${randomBytes(12).toString('hex')}`;
    const body = Buffer.concat([
      Buffer.from(`--${B}\r\nContent-Disposition: form-data; name="chunkContent"; filename="${ten.replace(/["\r\n]/g, '_')}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      a.b.subarray(k * khuc, (k + 1) * khuc),
      Buffer.from(`\r\n--${B}--\r\n`),
    ]);
    const r = await docTra(ctx, await utils.request(utils.makeURL(url, { type: nhom ? '11' : '2', params }), {
      method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${B}` }, body, signal: AbortSignal.timeout(CHO_ANH.khuc),
    }));
    if (r.ma && r.ma !== 1) throw Object.assign(new Error(r.loi || 'Zalo không nhận'), { code: r.ma });
    const v = r.v;
    const g = String(v.photoId ?? '-1');
    if (!g || g === '-1' || g === '0') return;
    kq = g;
    if (v.normalUrl || v.hdUrl) N.link.set(g, { thuong: v.normalUrl || v.hdUrl, hd: v.hdUrl || v.normalUrl, nho: v.thumbUrl || v.hdUrl || v.normalUrl });
  };
  // Zalo trả mã lỗi là từ chối, thử lại cũng vậy. Chỉ thử lại khi rớt mạng.
  const gui = async (k: number): Promise<void> => {
    for (let lan = 1; ; lan++) {
      try { return await mot(k); } catch (e) {
        if (tuZalo(e) || lan >= LAN) throw e;
        await NGU(CHO_ANH.lai * lan);
      }
    }
  };
  let ke = 0;
  let hong = false;
  await Promise.all(Array.from({ length: Math.min(SONG_SONG, tong) }, async () => {
    while (!hong && ke < tong) {
      try { await gui(ke++); } catch (e) { hong = true; throw e; }
    }
  }));
  if (!kq) await gui(tong - 1);
  if (!kq) throw new Error('Zalo nhận đủ ảnh nhưng không trả mã ảnh');
  for (const ms of CHO_ANH.link) {
    if (N.link.has(kq)) break;
    await Promise.race([new Promise<void>((ok) => { N.doi.set(kq, ok); }), NGU(ms)]);
    if (N.link.has(kq)) { cach = 'báo sau'; break; }
    await mot(tong - 1).catch(() => undefined); // hỏi hỏng thì đợi mốc sau
    cach = 'hỏi lại';
  }
  const l = N.link.get(kq);
  if (!l) throw new Error('Zalo nhận đủ ảnh nhưng không trả link ảnh');
  return { photoId: kq, w: a.w, h: a.h, ...l, cach };
}

/**
 * Tải lên xong, máy chủ ảnh cần một lúc mới cho xem (đo thật 23/12/2026: hỏi ngay thì bị báo 409, nửa phút sau thì được).
 * Đợi xem được rồi mới gửi tin, để người nhận và bot mở ra là có ảnh.
 * Trả số mili giây đã đợi, hoặc -1 nếu quá mốc cuối (khi đó tin vẫn đi).
 */
async function choXem(utils: any, u: string): Promise<number> {
  const dau = Date.now();
  const het = dau + 10_000;
  for (const ms of CHO_ANH.xem) {
    if (ms) await NGU(ms);
    if (Date.now() > het) break;
    try {
      const r: Response = await utils.request(u, { headers: { range: 'bytes=0-0' }, signal: AbortSignal.timeout(6000) }, true);
      await r.body?.cancel();
      if (r.ok) return Date.now() - dau;
    } catch { /* hỏi lại ở mốc sau */ }
  }
  return -1;
}

/** Zalo không nhận ảnh gốc: biết đâu gói vừa hết hạn nên lần sau hỏi lại gói; 3 lần liền thì nghỉ một lúc */
function biTuChoi(s: TinhTrang): void {
  s.goi = undefined;
  s.hoi = 0;
  if (++s.truot >= 3) { s.truot = 0; s.nghi = Date.now() + CHO_ANH.nghi; }
}

/** Thay cho api.sendMessage khi tin có ảnh */
export async function guiAnh(api: any, ctx: any, utils: any, { tin, id, nhom, sapGui, daGui }: YeuCauAnh): Promise<KetQuaAnh> {
  const kieu = nhom ? 1 : 0;
  const L: unknown[] = [].concat(tin?.attachments || []);
  const anh = L.filter(laAnh);
  const khac = L.filter((t) => !laAnh(t));
  const s = nho.get(api) || batDauAnh(api);
  const cu = async (ly?: string, t: any = tin): Promise<KetQuaAnh> => {
    sapGui?.();
    return { ...await api.sendMessage(t, id, kieu), goc: false, ...(ly ? { ly } : {}) };
  };
  if (!anh.length || L.length > (Number(ctx.settings.features.sharefile.max_file) || L.length)) return api.sendMessage(tin, id, kieu);
  if (mucAnh(api, ctx).may) await hoiGoi(api, ctx, utils);
  const m = mucAnh(api, ctx);
  if (!m.goc) return cu(m.may && m.goi === null ? `chưa biết nick có gói zCloud không: ${m.loi || 'chưa hỏi được'}` : '');
  if (Date.now() < s.nghi) return cu('Zalo vừa từ chối ảnh gốc 3 lần liền nên tạm gửi HD');

  // Tải hết ảnh lên trước rồi mới gửi tin đầu tiên: hỏng ở bước này thì chưa có gì đi, gửi lại theo cách cũ không bị lặp.
  const T: AnhLen[] = [];
  const N = await ngheLink(api);
  const dau = Date.now();
  let ke = 0;
  try {
    await Promise.all(Array.from({ length: Math.min(SONG_SONG, anh.length) }, async () => {
      while (ke < anh.length) { const i = ke++; T[i] = await taiAnh(api, ctx, utils, anh[i]!, dau + i, { id: String(id), nhom, mb: m.mb }, N); }
    }));
  } catch (e: any) {
    ke = anh.length;
    const tu = tuZalo(e);
    if (tu) biTuChoi(s);
    return await cu(tu ? `Zalo từ chối ảnh gốc: ${e.message} (mã ${e.code})` : `ảnh gốc không tải lên được: ${e.message}`);
  } finally { N.thoi(); }

  const D = await Promise.all(T.map((a) => choXem(utils, a.hd)));
  const doi = D.includes(-1) ? -1 : Math.max(...D);

  const don = L.length === 1;
  const chu = String(tin.msg || '');
  const them = { ...(tin.ttl ? { ttl: tin.ttl } : {}), ...(tin.urgency ? { urgency: tin.urgency } : {}) };
  const mucTag = nhom && Array.isArray(tin.mentions)
    ? tin.mentions.filter((x: any) => x.pos >= 0 && x.uid && x.len > 0).map((x: any) => ({ pos: x.pos, uid: x.uid, len: x.len, type: x.uid === '-1' ? 1 : 0 }))
    : [];
  // Giống zca-js: nhiều tệp hoặc đang trả lời một tin thì chữ đi riêng trước, một ảnh thì chữ đi kèm ảnh
  const tach = Boolean(chu && (!don || tin.quote));
  let message: any = null;
  if (tach) {
    const t = { ...tin };
    delete t.attachments;
    sapGui?.();
    message = (await api.sendMessage(t, id, kieu))?.message ?? null;
    if (message?.msgId) daGui?.(message.msgId);
  }
  const lo = String(Date.now());
  const mot = async (a: AnhLen, i: number): Promise<any> => {
    const params = utils.encodeAES(JSON.stringify({
      photoId: a.photoId, clientId: String(Date.now() + i), desc: tach ? '' : chu, width: a.w, height: a.h,
      ...(nhom ? { grid: String(id), oriUrl: a.thuong } : { toid: String(id), normalUrl: a.thuong }),
      rawUrl: a.thuong, hdUrl: a.hd, thumbUrl: a.nho, zsource: -1, ttl: tin.ttl ?? 0, jcp: '{"is_original":1}',
      ...(T.length > 1 ? { groupLayoutId: lo, isGroupLayout: 1, idInGroup: i, totalItemInGroup: T.length, extMsgProp: JSON.stringify({ groupMediaMsg: { groupLayoutId: lo } }) } : {}),
      ...(!tach && mucTag.length ? { mentionInfo: JSON.stringify(mucTag) } : {}),
      ...(tin.urgency ? { metaData: { urgency: tin.urgency } } : {}),
    }));
    if (!params) throw new Error('Không mã hoá được yêu cầu');
    const url = utils.makeURL(`${api.zpwServiceMap.file[0]}/api/${nhom ? 'group' : 'message'}/photo_original/send`, { nretry: '0' });
    sapGui?.();
    const kq: any = await utils.resolve(await utils.request(url, { method: 'POST', body: new URLSearchParams({ params }) }));
    if (kq?.msgId) daGui?.(kq.msgId);
    return kq;
  };
  const A: any[] = [];
  try { A.push(await mot(T[0]!, 0)); s.truot = 0; } catch (e: any) {
    if (!tuZalo(e)) throw e;
    biTuChoi(s);
    const k = await cu(`Zalo từ chối tin ảnh gốc: ${e.message} (mã ${e.code})`, tach ? { ...them, msg: '', attachments: L } : tin);
    return { ...k, message: message ?? k.message };
  }
  A.push(...await Promise.all(T.slice(1).map((a, i) => mot(a, i + 1))));
  const K: any[] = khac.length ? (await api.sendMessage({ ...them, msg: '', attachments: khac }, id, kieu))?.attachment || [] : [];
  return { message, attachment: L.map((t) => (laAnh(t) ? A : K).shift()), goc: true, cach: T[0]!.cach, doi };
}
