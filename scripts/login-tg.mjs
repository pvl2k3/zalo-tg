/**
 * ĐĂNG NHẬP TÀI KHOẢN TELEGRAM ĐỂ GỬI/NHẬN FILE LỚN — CHẠY MỘT LẦN DUY NHẤT
 *
 *   npm run login-tg
 *
 * Script sẽ hỏi số điện thoại + mã Telegram gửi tới, rồi tự ghi mã phiên vào
 * file .env. Xong là quên nó đi, không phải chạy lại (trừ khi đăng xuất).
 *
 * KHÔNG gửi mã phiên này cho ai — nó tương đương chìa khoá tài khoản Telegram.
 */
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = path.join(ROOT, '.env');

const rl = createInterface({ input: stdin, output: stdout });
const ask = (q) => rl.question(q);

function line(ch = '─') { console.log(ch.repeat(64)); }

console.log('');
line('═');
console.log('  ĐĂNG NHẬP TELEGRAM ĐỂ GỬI/NHẬN FILE LỚN (tối đa 2 GB)');
line('═');
console.log('');
console.log('  Bước 1 — lấy 2 mã (chỉ làm 1 lần, miễn phí):');
console.log('     1. Mở trình duyệt vào:  https://my.telegram.org');
console.log('     2. Đăng nhập bằng SỐ ĐIỆN THOẠI đang dùng Telegram');
console.log('        (Telegram sẽ gửi mã vào chính app Telegram, không phải SMS)');
console.log('     3. Bấm "API development tools"');
console.log('     4. Nếu chưa có app thì tạo mới:');
console.log('          App title    : zalo-tg');
console.log('          Short name   : zalotg');
console.log('          Platform     : Other');
console.log('        (các ô khác để trống cũng được)');
console.log('     5. Trang sẽ hiện ra "App api_id" và "App api_hash" — copy 2 cái đó');
console.log('');
line();

try {
  // ── Lấy api_id / api_hash ──────────────────────────────────────────────────
  let apiId = (process.env.TG_API_ID ?? '').trim();
  let apiHash = (process.env.TG_API_HASH ?? '').trim();

  if (apiId && apiHash) {
    console.log(`  Đã thấy sẵn trong .env: api_id = ${apiId}`);
    const again = (await ask('  Dùng luôn cái này? (Enter = có, gõ "n" = nhập lại): ')).trim().toLowerCase();
    if (again === 'n') { apiId = ''; apiHash = ''; }
  }

  while (!apiId || !/^\d+$/.test(apiId)) {
    apiId = (await ask('  Dán App api_id (chỉ gồm chữ số): ')).trim();
    if (!/^\d+$/.test(apiId)) console.log('  ✗ api_id phải là dãy số. Thử lại.');
  }
  while (!apiHash || apiHash.length < 20) {
    apiHash = (await ask('  Dán App api_hash (chuỗi chữ+số dài): ')).trim();
    if (apiHash.length < 20) console.log('  ✗ api_hash trông chưa đúng (phải dài ~32 ký tự). Thử lại.');
  }

  console.log('');
  line();
  console.log('  Bước 2 — đăng nhập tài khoản Telegram của bạn');
  console.log('  Số điện thoại phải kèm mã nước, ví dụ Việt Nam: +84912345678');
  console.log('');

  const { TelegramClient, sessions } = await import('teleproto');
  const client = new TelegramClient(new sessions.StringSession(''), Number(apiId), apiHash, {
    connectionRetries: 3,
  });

  await client.start({
    phoneNumber: async () => (await ask('  Số điện thoại: ')).trim(),
    password:    async () => (await ask('  Mật khẩu 2 lớp (bỏ trống nếu không bật): ')).trim(),
    phoneCode:   async () => (await ask('  Mã Telegram vừa gửi: ')).trim(),
    onError:     (err) => console.log('  ✗ Lỗi:', err?.message ?? err),
  });

  const me = await client.getMe();
  const who = [me?.firstName, me?.lastName].filter(Boolean).join(' ') || me?.username || '?';
  const session = client.session.save();
  await client.disconnect();

  // ── Ghi vào .env (có sao lưu bản cũ) ──────────────────────────────────────
  let env = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf8') : '';
  if (existsSync(ENV_FILE)) copyFileSync(ENV_FILE, ENV_FILE + '.bak');

  const setVar = (text, key, value) => {
    const re = new RegExp(`^${key}=.*$`, 'm');
    return re.test(text) ? text.replace(re, `${key}=${value}`) : `${text.replace(/\s*$/, '')}\n${key}=${value}`;
  };
  env = setVar(env, 'TG_API_ID', apiId);
  env = setVar(env, 'TG_API_HASH', apiHash);
  env = setVar(env, 'TG_SESSION', session);
  if (!env.endsWith('\n')) env += '\n';
  writeFileSync(ENV_FILE, env, 'utf8');

  console.log('');
  line('═');
  console.log(`  ✓ XONG — đã đăng nhập: ${who}`);
  console.log('');
  console.log('  Đã lưu vào file .env (bản cũ giữ ở .env.bak).');
  console.log('  Giờ khởi động lại bot là gửi/nhận được file tới 2 GB.');
  console.log('');
  console.log('  Khởi động lại: đóng cửa sổ "Zalo-TG Bridge" rồi bấm đúp');
  console.log('                 run-bot.bat (Windows), hoặc: systemctl restart zalo-tg (Linux)');
  line('═');
  console.log('');
} catch (err) {
  console.log('');
  console.log('  ✗ THẤT BẠI:', err?.message ?? err);
  console.log('  Không có gì bị thay đổi. Chạy lại "npm run login-tg" để thử lại.');
  console.log('');
  process.exitCode = 1;
} finally {
  rl.close();
}
