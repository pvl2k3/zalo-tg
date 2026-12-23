/**
 * Ngày tháng cho module nhắc việc.
 *
 * MỌI ngày trong module này là chuỗi 'YYYY-MM-DD' theo GIỜ VIỆT NAM, không dùng
 * đối tượng Date để so sánh. Lý do: Date mang theo múi giờ của máy chạy; máy đổi
 * múi giờ (hoặc test chạy trên máy chủ UTC) là "hôm nay" lệch sang hôm qua lúc
 * 0h–7h sáng, việc hạn hôm nay bị báo thành quá hạn.
 */

export const VN_TZ = 'Asia/Ho_Chi_Minh';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Ngày (YYYY-MM-DD) theo giờ Việt Nam của một mốc thời gian. */
export function vnDate(ms: number = Date.now()): string {
  // en-CA cho sẵn định dạng YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: VN_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ms));
}

/** Giờ:phút theo giờ Việt Nam, dạng số phút kể từ 0h. */
export function vnMinuteOfDay(ms: number = Date.now()): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: VN_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return h * 60 + m;
}

/** "HH:MM dd/mm" theo giờ Việt Nam — dùng để in mốc quét tin. */
export function vnStamp(ms: number): string {
  const mins = vnMinuteOfDay(ms);
  const [, m, d] = vnDate(ms).split('-');
  const hh = String(Math.floor(mins / 60)).padStart(2, '0');
  const mm = String(mins % 60).padStart(2, '0');
  return `${hh}:${mm} ${d}/${m}`;
}

export function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Cộng n ngày vào một ngày YYYY-MM-DD (tính theo lịch, không dính múi giờ). */
export function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Số ngày từ a tới b (b - a). */
export function diffDays(a: string, b: string): number {
  const [y1, m1, d1] = a.split('-').map(Number);
  const [y2, m2, d2] = b.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / DAY_MS);
}

/** 0 = Chủ nhật … 6 = Thứ 7 */
export function weekday(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

const WD_SHORT = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
const WD_LONG  = ['Chủ nhật', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7'];

/** "T6 02/10" */
export function shortLabel(iso: string): string {
  const [, m, d] = iso.split('-');
  return `${WD_SHORT[weekday(iso)]} ${d}/${m}`;
}

/** "Thứ 6, 02/10/2026" */
export function longLabel(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${WD_LONG[weekday(iso)]}, ${d}/${m}/${y}`;
}

function stripAccents(s: string): string {
  return s.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '').replace(/đ/g, 'd').trim();
}

/**
 * Hiểu hạn chót gõ tay, ví dụ trong lệnh `/todo gửi báo giá @thứ 6`.
 *
 * Hiểu được: hôm nay, mai, mốt/kia, thứ 2…thứ 7 (t2…t7, thứ hai…thứ bảy),
 * chủ nhật/cn, dd/mm, dd/mm/yy, dd/mm/yyyy (dấu / . hoặc -).
 * Không hiểu thì trả null — nơi gọi phải báo cho người dùng, KHÔNG được đoán.
 *
 * "thứ 6" = thứ 6 GẦN NHẤT tính từ hôm nay (nếu hôm nay là thứ 6 thì là hôm nay).
 * "dd/mm" không có năm: lấy năm nay; nếu ngày đó đã qua hơn 30 ngày thì hiểu là
 * năm sau (gõ "05/01" vào cuối tháng 12 là ý nói tháng 1 năm sau).
 */
export function parseDue(raw: string, today: string): string | null {
  const s = stripAccents(raw).replace(/\s+/g, ' ');
  if (!s) return null;

  if (/^(hom nay|nay|today)$/.test(s)) return today;
  if (/^(ngay mai|mai|sang mai|chieu mai|toi mai)$/.test(s)) return addDays(today, 1);
  if (/^(ngay mot|mot|ngay kia|kia)$/.test(s)) return addDays(today, 2);

  const words: Record<string, number> = {
    hai: 1, ba: 2, tu: 3, nam: 4, sau: 5, bay: 6,
    '2': 1, '3': 2, '4': 3, '5': 4, '6': 5, '7': 6,
  };
  let target: number | undefined;
  let m = /^(?:thu|t)\s?(hai|ba|tu|nam|sau|bay|[2-7])$/.exec(s);
  if (m) target = words[m[1]];
  if (/^(chu nhat|cn)$/.test(s)) target = 0;
  if (target !== undefined) {
    const delta = (target - weekday(today) + 7) % 7;
    return addDays(today, delta);
  }

  m = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2}|\d{4}))?$/.exec(s);
  if (m) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    const pad = (n: number) => String(n).padStart(2, '0');
    if (m[3]) {
      const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
      const iso = `${y}-${pad(mo)}-${pad(d)}`;
      return isIsoDate(iso) ? iso : null;
    }
    const y0 = Number(today.slice(0, 4));
    const iso = `${y0}-${pad(mo)}-${pad(d)}`;
    if (!isIsoDate(iso)) return null;
    if (diffDays(today, iso) < -30) {
      const next = `${y0 + 1}-${pad(mo)}-${pad(d)}`;
      return isIsoDate(next) ? next : null;
    }
    return iso;
  }
  return null;
}
