/**
 * KÊNH KHO cho file lớn Zalo → Telegram (trên 50 MB).
 *
 *   node scripts/tao-kenh-kho.mjs            tạo kênh (nếu chưa có) + ghi TG_STORAGE_CHAT_ID vào .env
 *   node scripts/tao-kenh-kho.mjs test 60    thử: đẩy file 60 MB lên kênh kho → bot chép sang
 *                                            CHAT RIÊNG chủ ↔ bot → xoá sạch cả hai nơi
 *
 * Kênh kho = một kênh Telegram RIÊNG TƯ chỉ có chính chủ + bot. Tài khoản cá
 * nhân đẩy file lên đó, bot chép sang topic. File trong topic do BOT đăng nên
 * không mang tên chính chủ và không dội ngược về Zalo.
 *
 * AN TOÀN: lệnh thử KHÔNG đụng tới nhóm cầu nối — chỉ gửi vào chat riêng với
 * bot (nơi nhận bảng nhắc việc), xong tự xoá.
 *
 * Biến DIST=<thư mục> để thử bản biên dịch khác (mặc định: dist).
 */
import { readFileSync, writeFileSync, unlinkSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import https from 'node:https';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import 'dotenv/config';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ENV_FILE = path.join(ROOT, '.env');
const distDir = path.resolve(ROOT, process.env.DIST ?? 'dist');
const dist = (f) => pathToFileURL(path.join(distDir, f)).href;
const mode = (process.argv[2] ?? 'setup').trim();

const TITLE = 'zalo-tg kho file (đừng xoá)';
const ABOUT = 'Trạm trung chuyển file lớn của bot Zalo↔Telegram. Chỉ có chủ + bot. Đừng xoá, đừng thêm người.';

const need = (k) => { const v = (process.env[k] ?? '').trim(); if (!v) { console.log(`  ✗ Thiếu ${k} trong .env`); process.exit(1); } return v; };
const TOKEN = need('TG_TOKEN');

/** Gọi Bot API (ép IPv4 như bot chính, vì IPv6 hay treo ở một số máy). */
function botApi(method, body) {
  const data = JSON.stringify(body ?? {});
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: 'api.telegram.org', path: `/bot${TOKEN}/${method}`, method: 'POST', family: 4, timeout: 120_000,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
    }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(s);
          if (j.ok) resolve(j.result); else reject(new Error(`${method}: ${j.error_code} ${j.description}`));
        } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${method}: quá thời gian`)));
    req.on('error', reject);
    req.end(data);
  });
}

async function connectUser() {
  const { TelegramClient, sessions } = await import('teleproto');
  const client = new TelegramClient(
    new sessions.StringSession(need('TG_SESSION')), Number(need('TG_API_ID')), need('TG_API_HASH'),
    { connectionRetries: 3 },
  );
  await client.connect();
  if (!(await client.isUserAuthorized())) { console.log('  ✗ Phiên tài khoản lớn đã hết hạn — chạy: npm run login-tg'); process.exit(1); }
  return client;
}

// ── TẠO KÊNH ─────────────────────────────────────────────────────────────────
if (mode === 'setup') {
  const existing = (process.env.TG_STORAGE_CHAT_ID ?? '').trim();
  if (existing) {
    console.log(`  Đã có kênh kho trong .env: ${existing} — không tạo thêm.`);
    console.log('  Thử lại đường truyền: node scripts/tao-kenh-kho.mjs test 60');
    process.exit(0);
  }
  const me = await botApi('getMe');
  console.log(`  Bot: @${me.username}`);
  const client = await connectUser();
  try {
    const { Api } = await import('teleproto');
    const upd = await client.invoke(new Api.channels.CreateChannel({ title: TITLE, about: ABOUT, broadcast: true }));
    const chan = upd?.chats?.[0];
    if (!chan) throw new Error('Telegram không trả về kênh vừa tạo');
    const botApiId = `-100${chan.id.toString()}`;
    console.log(`  ✓ Đã tạo kênh riêng tư "${TITLE}" — id ${botApiId}`);

    await client.invoke(new Api.channels.EditAdmin({
      channel: chan,
      userId: me.username,
      adminRights: new Api.ChatAdminRights({ postMessages: true, deleteMessages: true }),
      rank: 'bot',
    }));
    console.log(`  ✓ Đã thêm @${me.username} làm quản trị kênh`);

    const info = await botApi('getChat', { chat_id: Number(botApiId) });
    console.log(`  ✓ Bot nhìn thấy kênh: "${info.title}" (${info.type})`);

    const raw = readFileSync(ENV_FILE, 'utf8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const add =
      (raw.endsWith('\n') ? '' : eol) +
      `# Kênh kho: trạm trung chuyển file Zalo > 50 MB (tài khoản cá nhân đẩy lên, bot chép sang topic)${eol}` +
      `TG_STORAGE_CHAT_ID=${botApiId}${eol}`;
    writeFileSync(ENV_FILE, raw + add, 'utf8');
    console.log('  ✓ Đã ghi TG_STORAGE_CHAT_ID vào .env');
  } finally { await client.disconnect().catch(() => undefined); }
  process.exit(0);
}

// ── THỬ ──────────────────────────────────────────────────────────────────────
if (mode === 'test') {
  const sizeMb = Number(process.argv[3] ?? 60);
  const storageId = Number(need('TG_STORAGE_CHAT_ID'));
  let owner;
  try { owner = JSON.parse(readFileSync(path.join(ROOT, 'data', 'todos.json'), 'utf8')).ownerChatId; } catch { /* dưới báo */ }
  if (typeof owner !== 'number') { console.log('  ✗ Chưa có chat riêng với bot (gõ /nhacviec trong chat riêng) — không có chỗ an toàn để thử.'); process.exit(1); }
  if (String(owner) === String(process.env.TG_GROUP_ID)) { console.log('  ✗ Đích thử trùng nhóm cầu nối — dừng.'); process.exit(1); }

  console.log(`  THỬ KÊNH KHO — ${sizeMb} MB — bản biên dịch: ${distDir}`);
  console.log(`  Đích: chat riêng chủ ↔ bot (${owner}). KHÔNG gửi gì vào nhóm cầu nối.`);
  const M = await import(dist('telegram/mtproto.js'));
  if (!M.isStorageRelayEnabled()) { console.log('  ✗ Bản biên dịch này chưa bật kênh kho.'); process.exit(1); }

  const tmp = path.join(os.tmpdir(), `zalotg-kho-${Date.now()}.bin`);
  const chunk = randomBytes(1024 * 1024);
  writeFileSync(tmp, Buffer.concat(Array.from({ length: sizeMb }, () => chunk)));
  console.log(`  Đã tạo file thử ${(statSync(tmp).size / 1048576).toFixed(1)} MB`);

  let ok = false; let storedId = null; let copiedId = null;
  try {
    const t0 = Date.now();
    storedId = await M.uploadToStorage(tmp, { fileName: `THU-KENH-KHO-${sizeMb}MB.bin` });
    if (storedId === null) throw new Error('đẩy lên kênh kho thất bại (xem dòng [BigFile] ở trên)');
    console.log(`  ✓ Tài khoản cá nhân đã đẩy lên kênh kho (msgId=${storedId}, ${Math.round((Date.now() - t0) / 1000)}s)`);

    const t1 = Date.now();
    const copied = await botApi('copyMessage', {
      chat_id: owner, from_chat_id: storageId, message_id: storedId,
      caption: `🧪 <b>Thử kênh kho</b> — file ${sizeMb} MB, tự xoá ngay`, parse_mode: 'HTML',
    });
    copiedId = copied.message_id;
    console.log(`  ✓ BOT đã chép sang chat riêng (msgId=${copiedId}, ${Date.now() - t1} ms) — file ${sizeMb} MB do bot đăng`);
    ok = true;
  } catch (e) {
    console.log('  ✗ LỖI:', e?.message ?? e);
  } finally {
    if (copiedId) await botApi('deleteMessage', { chat_id: owner, message_id: copiedId }).then(() => console.log('  ✓ Đã xoá tin thử trong chat riêng'), (e) => console.log('  ! Không xoá được tin thử trong chat riêng:', e.message));
    if (storedId) { await M.deleteFromStorage(storedId); console.log('  ✓ Đã xoá tin thử trong kênh kho'); }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    await M.closeBigFileClient();
  }
  console.log(ok ? '  KẾT QUẢ: ĐẠT' : '  KẾT QUẢ: KHÔNG ĐẠT');
  process.exit(ok ? 0 : 1);
}

console.log('  Cách dùng: node scripts/tao-kenh-kho.mjs [setup | test <MB>]');
process.exit(1);
