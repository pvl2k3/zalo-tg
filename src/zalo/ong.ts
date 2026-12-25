/**
 * Đường ống cho những khung mà zca-js không đọc: tin của cuộc trò chuyện mã hoá đầu cuối, và việc lấy tin cũ từ điện thoại.
 *
 * Vì sao cần: Zalo đẩy tin mã hoá đầu cuối bằng lệnh 551, không phải 501. zca-js bỏ qua lệnh này mà không báo gì, nên các cuộc đó
 * mất tin lặng lẽ. Khoá và phép giải mã nằm ở app "Một mối"; bot chỉ chuyển khung qua lại:
 *   - khung tới: ghi một dòng vào data/ong.jsonl rồi báo app. App đọc từ tệp nên app đang tắt cũng không mất tin.
 *   - khung đi: app nhờ gửi, chỉ nhận các lệnh trong danh sách dưới đây.
 *   - tin app đã mở: đưa vào bot như tin thường, để chuyển sang Telegram, cất vào kho và quét việc như mọi tin khác.
 * Trong tệp chỉ có bản mã như Zalo gửi, không có nội dung đọc được.
 */
import { appendFileSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

/** Tin riêng (551, 552, hàng đợi 515, 715), phiên và khoá (517, 535 tới 564, 580, 581), lấy tin cũ từ điện thoại (590 tới 592) */
const LENH_VE: ReadonlySet<number> = new Set([515, 517, 535, 540, 541, 542, 543, 544, 545, 547, 548, 549, 550, 551, 552, 563, 564, 580, 581, 590, 591, 592, 715]);
/** App chỉ được gửi: hỏi danh sách và khoá, đăng ký, trả lời phiên, xin hàng đợi, lấy tin cũ, và tắt mã hoá một cuộc (580). Không có lệnh bật. */
const LENH_DI: ReadonlySet<number> = new Set([515, 517, 540, 541, 542, 543, 544, 545, 563, 564, 580, 590, 591, 592]);
const DAY = 16 * 1024 * 1024;

let tep = '';
const daDua = new Set<string>();
const noiBo = (ten: string): Promise<any> => import(new URL(ten, import.meta.resolve('zca-js')).href);

export function datOng(thuMuc: string): void { tep = path.join(thuMuc, 'ong.jsonl'); }

function ghi(cmd: number, d: unknown): void {
  try { if (statSync(tep).size > DAY) renameSync(tep, `${tep.slice(0, -6)}.1.jsonl`); } catch { /* chưa có tệp */ }
  appendFileSync(tep, `${JSON.stringify({ t: Date.now(), cmd, d })}\n`, { mode: 0o600 });
}

/** Nghe thêm trên đường nối sẵn có. Lỗi ở đây chỉ ghi log, không được ảnh hưởng tới việc chuyển tin. */
export function ngheOng(api: any, bao: () => void): void {
  const L = api.listener;
  const da = new WeakSet<object>();
  let giaiMa: ((o: any, khoa: unknown) => Promise<any>) | null = null;
  let hang: Promise<void> = Promise.resolve();
  const nhan = (ev: any): void => {
    const b = ev?.data;
    if (!tep || !Buffer.isBuffer(b) || b.length < 5 || b[0] !== 1) return;
    const cmd = b.readUInt16LE(1);
    if (cmd !== 601 && !LENH_VE.has(cmd)) return;
    const khoa = L.cipherKey;
    hang = hang.then(async () => {
      const o = JSON.parse(b.toString('utf8', 4));
      giaiMa ??= (await noiBo('./utils.js')).decodeEventData;
      let v = typeof o.data === 'string' && typeof o.encrypt === 'number' ? await giaiMa!(o, khoa) : o;
      if (cmd === 601) {
        const controls = (v?.data?.controls || []).filter((c: any) => c?.content?.act_type === 'transfer_sync2');
        if (!controls.length) return;
        v = { data: { controls } };
      }
      ghi(cmd, v);
      bao();
    }).catch((err: any) => console.warn(`[App] đường ống, lệnh ${cmd}: ${String(err?.message ?? err).slice(0, 200)}`));
  };
  const gan = (): void => { const w = L.ws; if (typeof w?.addEventListener === 'function' && !da.has(w)) { da.add(w); w.addEventListener('message', nhan); } };
  L.on('connected', gan);
  gan();
}

/** Các việc app gọi qua cổng */
export function themOng(api: any): void {
  const L = api.listener;
  if (typeof api.mmOngGui !== 'function') api.custom('mmOngGui', async ({ props }: any) => {
    const cmd = Number(props?.cmd);
    if (!LENH_DI.has(cmd) || !props.data || typeof props.data !== 'object') throw new Error('Bot không gửi lệnh này');
    if (L.ws?.readyState !== 1) throw new Error('Bot chưa nối với Zalo');
    L.sendWs({ version: 1, cmd, subCmd: 0, data: props.data }, false);
    return 1;
  });
  if (typeof api.mmOngTin !== 'function') api.custom('mmOngTin', async ({ props }: any) => {
    const tin = props?.tin;
    const id = String(tin?.msgId ?? '');
    if (!/^\d+$/.test(id) || !/^\d+$/.test(String(tin.uidFrom ?? '')) || !/^\d+$/.test(String(tin.idTo ?? ''))) throw new Error('Tin thiếu mã');
    if (daDua.has(id)) return 0;
    const uid = String(api.getOwnId());
    // Bot chỉ nghe tin riêng ở đây; nhóm có mã hoá đầu cuối thì app chưa mở được
    const d = { ...tin, uidFrom: String(tin.uidFrom) === uid ? '0' : String(tin.uidFrom), idTo: String(tin.idTo) === uid ? '0' : String(tin.idTo) };
    const m = await noiBo('./models/index.js');
    daDua.add(id);
    if (daDua.size > 1000) daDua.delete(daDua.values().next().value as string);
    if (d.content && typeof d.content === 'object' && 'deleteMsg' in d.content) L.emit('undo', new m.Undo(uid, d, false));
    else L.emit('message', new m.UserMessage(uid, d));
    return 1;
  });
}
