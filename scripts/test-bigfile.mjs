/**
 * TEST tính năng file lớn — gửi 1 file thử rồi XOÁ ngay.
 *
 *   node scripts/test-bigfile.mjs <đích> [cỡ_MB]
 *
 * `<đích>` BẮT BUỘC phải ghi rõ:
 *   me            → gửi vào "Saved Messages" của chính mình (AN TOÀN NHẤT,
 *                   không ai khác thấy) — nên dùng cái này
 *   <chat_id>     → một cuộc trò chuyện cụ thể
 *
 * VÌ SAO BẮT BUỘC:
 * Không có đích mặc định, để không lỡ tay gửi file thử vào nhóm đang dùng.
 * Muốn gửi vào nhóm thì phải tự gõ id.
 */
import { writeFileSync, unlinkSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import 'dotenv/config';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dist = (f) => pathToFileURL(path.resolve(HERE, '..', 'dist', f)).href;

const target = (process.argv[2] ?? '').trim();
const sizeMb = Number(process.argv[3] ?? 60);

console.log('');
console.log('═'.repeat(60));
console.log(`  TEST GỬI FILE LỚN — ${sizeMb} MB`);
console.log('═'.repeat(60));

if (!target) {
  console.log('');
  console.log('  ✗ THIẾU ĐÍCH GỬI. Phải ghi rõ gửi đi đâu.');
  console.log('');
  console.log('    node scripts/test-bigfile.mjs me 60      ← gửi vào Saved Messages');
  console.log('                                                (chỉ mình thấy — NÊN DÙNG)');
  console.log('    node scripts/test-bigfile.mjs -100123456 60');
  console.log('');
  console.log('  Không có mặc định, để không bao giờ lỡ tay gửi vào nhóm làm việc.');
  console.log('');
  process.exit(1);
}

// "me" = Saved Messages của chính tài khoản — không ai khác nhìn thấy
const chatId = target === 'me' ? 'me' : Number(target);
if (chatId !== 'me' && !Number.isFinite(chatId)) {
  console.log(`  ✗ Đích "${target}" không hợp lệ (phải là "me" hoặc một dãy số).`);
  process.exit(1);
}
if (chatId !== 'me' && String(chatId) === String(process.env.TG_GROUP_ID)) {
  console.log('');
  console.log('  ⚠️  CẢNH BÁO: đích này CHÍNH LÀ nhóm cầu nối đang dùng thật.');
  console.log('     Mọi người trong nhóm sẽ thấy file thử hiện ra.');
  console.log('     Nếu chỉ muốn kiểm tra chức năng, dùng "me" thay vào.');
  console.log('');
}
console.log(`  Đích: ${chatId === 'me' ? 'Saved Messages (chỉ mình thấy)' : chatId}`);

const { isBigFileConfigured, getBigFileClient, uploadBigFile, closeBigFileClient } =
  await import(dist('telegram/mtproto.js'));

if (!isBigFileConfigured()) {
  console.log('  ✗ Chưa bật tài khoản lớn. Chạy: npm run login-tg');
  process.exit(1);
}

const client = await getBigFileClient();
if (!client) {
  console.log('  ✗ Không kết nối được tài khoản lớn.');
  process.exit(1);
}

// Tạo file thử
const tmp = path.join(os.tmpdir(), `zalotg-test-${Date.now()}.bin`);
console.log(`  Đang tạo file thử ${sizeMb} MB...`);
const chunk = randomBytes(1024 * 1024);
const parts = [];
for (let i = 0; i < sizeMb; i++) parts.push(chunk);
writeFileSync(tmp, Buffer.concat(parts));
console.log(`  Đã tạo: ${tmp} (${(statSync(tmp).size / 1024 / 1024).toFixed(1)} MB)`);
console.log('');

let ok = false;
let msgId = null;
try {
  const started = Date.now();
  msgId = await uploadBigFile(chatId, undefined, tmp, '🧪 File thử của bot — sẽ tự xoá', {
    fileName: `THU-NGHIEM-${sizeMb}MB.bin`,
  });
  const secs = Math.round((Date.now() - started) / 1000);

  if (msgId) {
    ok = true;
    console.log('');
    console.log(`  ✓ GỬI ĐƯỢC — msgId=${msgId}, mất ${secs}s (~${(sizeMb / Math.max(secs, 1)).toFixed(1)} MB/s)`);
  } else {
    console.log('');
    console.log('  ✗ GỬI KHÔNG ĐƯỢC — xem dòng [BigFile] ở trên để biết lý do');
  }
} catch (e) {
  console.log('  ✗ LỖI:', e?.message ?? e);
} finally {
  // Dọn: xoá tin thử trên Telegram + file tạm
  if (msgId) {
    try {
      await client.deleteMessages(chatId, [msgId], { revoke: true });
      console.log('  ✓ Đã xoá tin thử khỏi nhóm Telegram');
    } catch (e) {
      console.log(`  ! Không xoá được tin thử (msgId=${msgId}), xoá tay giúp:`, e?.message ?? e);
    }
  }
  try { unlinkSync(tmp); console.log('  ✓ Đã xoá file tạm'); } catch { /* ignore */ }
  await closeBigFileClient();
}

console.log('═'.repeat(60));
console.log('');
process.exit(ok ? 0 : 1);
