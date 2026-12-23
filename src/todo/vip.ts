/**
 * NGƯỜI QUAN TRỌNG — việc trong hội thoại với họ (hoặc do họ giao) luôn đứng đầu bảng.
 *
 * Danh sách nằm trong data/todo-config.json:
 *   { "nguoiQuanTrong": ["Trần Văn Bình", "Công ty B - Lan"] }
 * So khớp không dấu, không phân biệt hoa thường, theo kiểu "chứa": "Trần Văn Bình"
 * khớp cả hội thoại "Trần Văn Bình Công ty A". Tên càng đầy đủ càng ít khớp nhầm.
 *
 * Module thuần: index.ts đọc file rồi gọi setVipNames(); test không cần file.
 */
import type { TodoItem } from './store.js';

export const vipKey = (s: string): string =>
  s.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '').replace(/đ/g, 'd')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

let keys: string[] = [];

export function setVipNames(names: readonly unknown[]): void {
  keys = names.filter((n): n is string => typeof n === 'string').map(vipKey).filter((k) => k.length >= 3);
}

export function vipNames(): readonly string[] { return keys; }

// ── VIỆC BILL / THANH TOÁN NCC ──
// Khớp theo TIÊU ĐỀ việc (không dấu, nguyên chữ). Sửa danh sách ở todo-config.json → "tuKhoaThanhToan".
export const PAY_KEYWORDS_DEFAULT: readonly string[] = [
  'thanh toán', 'bill', 'HSTT', 'ĐNTT', 'DNTT', 'đề nghị thanh toán', 'hồ sơ thanh toán', 'công nợ',
  'tạm ứng', 'hoá đơn', 'hóa đơn', 'chứng từ', 'lệnh chi', 'giải chi', 'quyết toán', 'đối chiếu',
];

let payKeys: string[] = PAY_KEYWORDS_DEFAULT.map(vipKey);

/** null/không phải mảng = dùng danh sách mặc định; [] = tắt nhóm thanh toán. */
export function setPayKeywords(list: readonly unknown[] | null | undefined): void {
  const src = Array.isArray(list) ? list : PAY_KEYWORDS_DEFAULT;
  payKeys = [...new Set(src.filter((n): n is string => typeof n === 'string').map(vipKey).filter((k) => k.length >= 2))];
}

export function payKeywords(): readonly string[] { return payKeys; }

export function isPay(it: Pick<TodoItem, 'title'>): boolean {
  if (!payKeys.length || !it.title) return false;
  const t = ` ${vipKey(String(it.title))} `;
  return payKeys.some((k) => t.includes(` ${k} `));
}

// ── VIỆC MUA HÀNG ──
// Khớp theo TIÊU ĐỀ, CÓ PHÂN BIỆT DẤU (để "đặt" ≠ "đạt"/"đất", "mua" ≠ "mưa"). Sửa ở todo-config.json → "tuKhoaMuaHang".
export const BUY_KEYWORDS_DEFAULT: readonly string[] = [
  'mua', 'đặt', 'đơn hàng', 'ĐĐH', 'DDH', 'PO', 'hỏi giá', 'báo giá', 'chốt giá', 'NCC', 'nhà cung cấp',
  'giao', 'nhận hàng', 'lấy hàng', 'thuê', 'vận đơn', 'dat hang', 'mua hang', 'hoi gia', 'bao gia',
];

/** Giữ dấu tiếng Việt, chỉ hạ chữ thường + gộp dấu câu thành khoảng trắng. */
export const accentKey = (s: string): string =>
  s.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

let buyKeys: string[] = BUY_KEYWORDS_DEFAULT.map(accentKey);

/** null/không phải mảng = dùng danh sách mặc định; [] = tắt nhóm mua hàng. */
export function setBuyKeywords(list: readonly unknown[] | null | undefined): void {
  const src = Array.isArray(list) ? list : BUY_KEYWORDS_DEFAULT;
  buyKeys = [...new Set(src.filter((n): n is string => typeof n === 'string').map(accentKey).filter((k) => k.length >= 2))];
}

export function buyKeywords(): readonly string[] { return buyKeys; }

export function isBuy(it: Pick<TodoItem, 'title'>): boolean {
  if (!buyKeys.length || !it.title) return false;
  const t = ` ${accentKey(String(it.title))} `;
  return buyKeys.some((k) => t.includes(` ${k} `));
}

export function isVip(it: Pick<TodoItem, 'from' | 'conv'>): boolean {
  if (!keys.length) return false;
  const hay = [it.from, it.conv].filter(Boolean).map((s) => ` ${vipKey(String(s))} `);
  return keys.some((k) => hay.some((h) => h.includes(` ${k} `)));
}
