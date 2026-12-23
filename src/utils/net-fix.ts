/**
 * NỚI THỜI GIAN CHỜ KẾT NỐI — phải import TRƯỚC mọi module có gọi mạng.
 *
 * Trên máy chủ xa Telegram và không có IPv6, ảnh/file gửi từ Telegram KHÔNG sang được Zalo, log chỉ ghi
 * "AggregateError" trống. Lý do:
 *   - api.telegram.org trả về 1 địa chỉ IPv4 + 1 địa chỉ IPv6; máy không có IPv6 thì địa chỉ sau báo ENETUNREACH;
 *   - bắt tay TCP tới IPv4 của Telegram có thể mất hơn 250 ms;
 *   - Node (từ bản 20) thử lần lượt từng địa chỉ và chỉ cho MỖI địa chỉ 250 ms ("happy eyeballs")
 *     → IPv4 bị bỏ ở 250 ms, IPv6 không tới được → hỏng cả hai (ETIMEDOUT + ENETUNREACH).
 * Chiều Zalo → Telegram không dính vì máy chủ ảnh Zalo ở gần (bắt tay nhanh) và telegraf giữ sẵn kết nối.
 *
 * 5 giây: thừa cho đường truyền chậm, vẫn đủ ngắn để nhảy sang địa chỉ khác khi một địa chỉ chết hẳn.
 */
import net from 'node:net';

export const CONNECT_ATTEMPT_TIMEOUT_MS = 5000;
net.setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);
