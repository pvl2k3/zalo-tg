/**
 * Giờ quét việc + trả lời /hoi: phút 50 của các giờ trong khoảng HOI_QUET_GIO (mặc định "7-18" = 07:50…18:50,
 * khớp cron trên VPS `50 7-18 * * *`). Ngoài khoảng đó KHÔNG có lượt quét → câu /hoi chờ tới 07:50 hôm sau.
 * Đổi cron thì đổi HOI_QUET_GIO trong .env để câu báo khỏi sai.
 */
export function scanHours(range: string | undefined = process.env.HOI_QUET_GIO): { first: number; last: number } {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(range ?? '');
  const first = m ? Number(m[1]) : 7;
  const last = m ? Number(m[2]) : 18;
  return first <= last && last <= 23 ? { first, last } : { first: 7, last: 18 };
}

/** Lượt quét kế tiếp theo giờ VN: "18:50", "07:50 sáng nay", "07:50 sáng mai". `now` = epoch ms. */
export function nextRunLabel(now: number, range?: string): string {
  const { first, last } = scanHours(range);
  const d = new Date(now + 7 * 3600_000);
  const h = d.getUTCHours() + (d.getUTCMinutes() >= 48 ? 1 : 0);   // sát phút 50 quá thì tính lượt sau
  const hh = (n: number) => String(n).padStart(2, '0');
  if (h < first) return `${hh(first)}:50 sáng nay`;
  if (h > last) return `${hh(first)}:50 sáng mai`;
  return `${hh(h)}:50`;
}
