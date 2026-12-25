// Gắn ghi-log-ra-file TRƯỚC mọi thứ khác để không sót dòng log nào lúc khởi động.
import { installFileLogger, closeLogger } from './utils/logger.js';
installFileLogger();
// Nới thời gian chờ kết nối (VPS tới Telegram chậm hơn 250 ms) — xem utils/net-fix.ts
import './utils/net-fix.js';

import { getZaloApi } from './zalo/client.js';
import { noteTopicSendError, setupZaloHandler } from './zalo/handler.js';
import { batGuiBu } from './zalo/gui-bu.js';
import { tg, tgBot, syncTelegramCommands } from './telegram/bot.js';
import { setupTelegramHandler } from './telegram/handler.js';
import { setupTodo, startTodoTimers, stopTodoTimers } from './todo/index.js';
import { attachBackfill, stopBackfill } from './todo/backfill.js';
import { config } from './config.js';
import { selfInfo, flushStoreNow, msgStore, pollStore, initMsgDb } from './store.js';
import { stopCurrentZaloApi } from './zalo/client.js';
import { sweepTempDir } from './utils/media.js';
import { startZaloHealthCheck, stopZaloHealthCheck, resetHealthState } from './zalo/health.js';
import { keepZaloListenerAlive } from './zalo/keepalive.js';
import { moCongApp, ganApi, dongCongApp } from './zalo/cong-app.js';
import { isRestartRequested, requestRestart, RESTART_EXIT_CODE } from './utils/restart.js';
import { baoDaLenLai } from './todo/dieu-khien.js';
import { writeFileSync } from 'fs';
import path from 'path';
import {
  isBigFileConfigured, isBigFileDownloadEnabled, isBigFileUploadEnabled, isStorageRelayEnabled,
  getBigFileClient, closeBigFileClient,
} from './telegram/mtproto.js';

/** API Zalo hiện tại — watchdog dùng để thăm dò phiên. */
let currentZaloApi: Awaited<ReturnType<typeof getZaloApi>> | null = null;

// ── Global safety net — prevent unhandled rejections from crashing ────────────
process.on('unhandledRejection', (reason) => {
  console.error('[Boot] Unhandled rejection (ignored):', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Boot] Uncaught exception (ignored):', err);
});

// ── Boot Zalo (also used when /login swaps in a fresh API) ───────────────────

async function startZalo(api: Awaited<ReturnType<typeof getZaloApi>>): Promise<void> {
  // Fetch logged-in account profile so we can label "my" DM messages by name.
  // Fire-and-forget: failure here is non-fatal (we fall back to whatever
  // msg.data.dName provides).

  (api as any).fetchAccountInfo?.()

    .then((info: any) => {
      const p = info?.profile;
      const name = (p?.displayName ?? p?.zaloName ?? '').trim() || undefined;
      const uid  = p?.userId ?? p?.uid;
      selfInfo.set(uid, name);
      if (name) console.log(`[Boot] Logged-in Zalo account: ${name}`);
    })
    .catch((err: unknown) => console.warn('[Boot] fetchAccountInfo failed:', err));

  setupZaloHandler(api);
  // Tin chữ nhận rồi mà chưa lên được Telegram thì vài phút sau tự gửi bù (zalo/gui-bu.ts)
  batGuiBu((c, t, x) => tg.sendMessage(c, t, x), noteTopicSendError);
  // Lấy bù tin Zalo gửi tới lúc bot tắt / mất kết nối (xem todo/backfill.ts).
  // Gắn TRƯỚC listener.start() để bắt được sự kiện 'connected' đầu tiên.
  try { attachBackfill(api); } catch (err) { console.warn('[Boot] attachBackfill lỗi:', err); }
  // Kết nối nghe tin bị đóng thì tự nối lại, quá 10 phút thì tự khởi động lại bot (zalo/keepalive.ts)
  try {
    keepZaloListenerAlive(api, {
      notify: (html) => tgBot.telegram.sendMessage(config.telegram.groupId, html, { parse_mode: 'HTML' }).then(() => undefined),
      // Rớt dưới 30 giây thì backfill không tự chạy (MIN_GAP_MS) → nhờ nó lấy bù đúng khoảng vừa đứt qua lay-bu-ngay.txt
      onReconnected: (downMs) => {
        if (downMs >= 30_000) return;
        try { writeFileSync(path.resolve(config.dataDir, 'lay-bu-ngay.txt'), '3', 'utf8'); }
        catch (err) { console.warn('[Boot] Không ghi được yêu cầu lấy bù:', err); }
      },
      giveUp: (reason) => requestRestart(reason),
    });
    // Lần khởi động này do chủ gửi /khoidonglai → Zalo nối xong thì báo lại (todo/dieu-khien.ts)
    (api.listener as any).once('connected', () => baoDaLenLai());
  } catch (err) { console.warn('[Boot] keepZaloListenerAlive lỗi:', err); }
  // Cổng cho app Một mối nhờ bot thao tác trên nick này (zalo/cong-app.ts). Lỗi ở đây không được ảnh hưởng tới việc chuyển tin.
  try { ganApi(api); void moCongApp(path.resolve(config.dataDir, 'cong-app.sock')); } catch (err) { console.warn('[Boot] cổng app lỗi:', err); }
  api.listener.start();
  currentZaloApi = api;
  resetHealthState();          // đăng nhập lại thành công → xoá trạng thái "hỏng"
  console.log('[Boot] Zalo listener started ✓');
}

async function main(): Promise<void> {
  console.log('╔══════════════════════════════════════╗');
  console.log('║   Zalo ↔ Telegram Bridge  v1.0.0    ║');
  console.log('╚══════════════════════════════════════╝');

  // Mở kho lưu tin nhắn TRƯỚC khi bot bắt đầu nhận tin, nếu không những tin
  // đến sớm sẽ rơi vào bản JSON rồi lại chuyển sang SQLite giữa chừng.
  await initMsgDb();
  console.log(`[Boot] Kho tin nhắn: ${msgStore.backend() === 'sqlite' ? 'SQLite (giữ ~200.000 tin)' : 'JSON (giữ 3.000 tin)'}`);

  // ── Module nhắc việc — PHẢI đăng ký TRƯỚC setupTelegramHandler ────────────
  // Telegraf chạy middleware theo thứ tự đăng ký. Lệnh /todo gõ trong topic mà
  // không được bắt trước thì handler 'message' chuyển nguyên câu sang nhóm Zalo.
  setupTodo();

  // ── Wire up Telegram handler BEFORE launching the bot ─────────────────────
  // setupTelegramHandler returns a setter to inject the Zalo API after auto-login.
  const setZaloApi = setupTelegramHandler(null, async (newApi) => {
    await startZalo(newApi);
  });

  // ── Dọn file tạm còn sót từ lần chạy trước ─────────────────────────────────
  // Mỗi ảnh/video/file đi qua bridge đều tải xuống %TEMP%\zalo-tg. Nếu process
  // bị kill giữa chừng, file ở lại vĩnh viễn.
  sweepTempDir().catch((err: unknown) => console.warn('[Boot] sweepTempDir failed:', err));

  // ── Register bot commands for Telegram menu ───────────────────────────────
  // Danh sách lệnh nằm ở telegram/bot.ts (nguồn duy nhất) và được đồng bộ
  // trong callback của tgBot.launch() bên dưới.

  // ── Start Telegram bot so /login can be received immediately ───────────────
  // NOTE: tgBot.launch() runs the polling loop forever, so we must NOT await it.
  // The second argument callback fires once getMe() + deleteWebhook() succeed.
  // Promise của launch() chỉ kết thúc khi bot dừng — hoặc khi KHỞI ĐỘNG THẤT BẠI
  // (token sai, chặn mạng…). Trước đây không ai bắt lỗi này nên bot cứ nằm im
  // như đang chạy mà thật ra chưa bao giờ kết nối được.
  tgBot.launch({ allowedUpdates: ['message', 'callback_query', 'message_reaction', 'poll_answer', 'poll'] }, () => {
    console.log('[Boot] Telegram bot started ✓');
    startTodoTimers();

    syncTelegramCommands()
      .then(() => console.log('[Boot] Telegram command menu synced ✓'))
      .catch((err: unknown) => console.warn('[Boot] Failed to sync Telegram commands:', err));

    // ── Attempt Zalo login in background ────────────────────────────────────
    // If credentials.json exists → connects automatically and updates currentApi.
    // If not → notifies the user to run /login.
    getZaloApi()
      .then(async (api) => {
        setZaloApi(api);   // ← inject into Telegram handler so TG→Zalo works
        await startZalo(api);
      })
      .catch((err: unknown) => {
        console.warn('[Boot] Zalo auto-login failed:', err);
        tgBot.telegram
          .sendMessage(
            config.telegram.groupId,
            '⚠️ Chưa đăng nhập Zalo. Gửi <b>/login</b> để đăng nhập.',
            { parse_mode: 'HTML' },
          )
          .catch(() => undefined);
      });
  }).catch((err: unknown) => {
    // Token sai / bị chặn mạng / bot bị xoá → không có cách nào chạy tiếp.
    // Thoát với mã lỗi để run-bot.bat ghi log và thử lại sau 10 giây.
    console.error('\n[Boot] ❌ KHÔNG KHỞI ĐỘNG ĐƯỢC BOT TELEGRAM:', err);
    console.error('[Boot] Kiểm tra TG_TOKEN trong file .env và kết nối mạng.\n');
    flushStoreNow();
    process.exit(1);
  });

  // ── Tài khoản lớn: hai chiều BẬT/TẮT độc lập ──────────────────────────────
  if (isBigFileConfigured()) {
    const dl = isBigFileDownloadEnabled();
    const ul = isBigFileUploadEnabled();
    console.log(`[Boot] File lớn — Telegram→Zalo (tới 2 GB): ${dl ? 'BẬT' : 'TẮT'}`);
    console.log(
      `[Boot] File lớn — Zalo→Telegram bằng tài khoản cá nhân: ${ul ? 'BẬT' : 'TẮT'}` +
      (ul ? '' : ' (file Zalo >50 MB sẽ hiện thông báo + link Zalo)'),
    );
    // Kết nối sẵn để lần truyền file lớn đầu tiên không phải chờ bắt tay
    const kho = isStorageRelayEnabled();
    console.log(`[Boot] File lớn — Zalo→Telegram qua kênh kho (bot đăng, tới 2 GB): ${kho ? 'BẬT' : 'TẮT (chưa có TG_STORAGE_CHAT_ID)'}`);
    if (dl || ul || kho) void getBigFileClient();
  } else {
    console.log('[Boot] File lớn: CHƯA bật (bot giới hạn 20 MB tải xuống / 50 MB tải lên).');
    console.log('[Boot]           Bật bằng cách chạy một lần:  npm run login-tg');
  }

  console.log('[Boot] Bridge is running 🚀  (Ctrl+C to stop)');

  // ── Watchdog phiên Zalo ────────────────────────────────────────────────────
  // Cookie Zalo hết hạn thì bot vẫn chạy nhưng không nhận được tin nào và
  // KHÔNG báo gì — có thể im lặng cả tuần. Giờ 5 phút thăm dò một lần.
  startZaloHealthCheck({
    getApi: () => currentZaloApi,
    onDown: async (detail) => {
      console.error(`[Health] ⚠️ ${detail}`);
      await tgBot.telegram.sendMessage(
        config.telegram.groupId,
        `🔴 <b>Bot mất kết nối Zalo</b>\n${detail}.\n\n` +
        `Tin nhắn Zalo sẽ KHÔNG được chuyển sang Telegram cho tới khi đăng nhập lại.\n` +
        `Gửi <b>/login</b> rồi quét mã QR bằng app Zalo để khắc phục.`,
        { parse_mode: 'HTML' },
      ).catch(() => undefined);
    },
    onRecovered: async () => {
      await tgBot.telegram.sendMessage(
        config.telegram.groupId,
        '🟢 <b>Đã kết nối lại Zalo</b> — bot hoạt động bình thường.',
        { parse_mode: 'HTML' },
      ).catch(() => undefined);
    },
  });

  // ── Auto update checker ────────────────────────────────────────────────────
  // DISABLED: Auto-update would overwrite local patches (topic name, reaction loop fix,
  // recall, throttle). Re-enable only if you intentionally want to pull upstream changes.
  // startUpdateChecker(tgBot);

  // ── Graceful shutdown ──────────────────────────────────────────────────────
  // Đây là NƠI DUY NHẤT xử lý SIGINT/SIGTERM. store.ts không còn tự đăng ký
  // signal handler + process.exit(0) nữa (handler của nó chạy trước main() nên
  // đoạn dưới đây trước đây không bao giờ được thực thi).
  let _shuttingDown = false;
  const shutdown = (signal: string) => {
    if (_shuttingDown) return;
    _shuttingDown = true;
    console.log(`\n[Boot] Received ${signal}, shutting down...`);

    // 1. Ghi dữ liệu xuống đĩa TRƯỚC (quan trọng nhất — tránh mất mapping)
    try {
      flushStoreNow();
      const s = msgStore.stats();
      const p = pollStore.stats();
      console.log(`[Boot] Đã lưu ${s.keys} msg keys + ${s.quotes} quotes + ${p.polls} bình chọn ✓`);
    } catch (err) { console.error('[Boot] flushStoreNow failed:', err); }

    // 2. Dừng watchdog + listener Zalo (không tạo phiên mới nếu chưa đăng nhập)
    try { stopZaloHealthCheck(); } catch { /* ignore */ }
    try { stopTodoTimers(); } catch { /* ignore */ }
    try { stopBackfill(); } catch { /* ignore */ }
    try { dongCongApp(); } catch { /* ignore */ }
    try { stopCurrentZaloApi(); } catch { /* ignore */ }
    currentZaloApi = null;

    // 3. Dừng bot Telegram
    try { tgBot.stop(signal); } catch { /* ignore */ }

    // 4. Ngắt tài khoản lớn + đóng file log
    void closeBigFileClient();
    try { closeLogger(); } catch { /* ignore */ }

    // Cho I/O kịp xả rồi mới thoát
    // Bot tự xin khởi động lại (utils/restart.ts) → thoát mã ≠ 0 để run-bot.bat trên PC cũng chạy lại
    setTimeout(() => process.exit(isRestartRequested() ? RESTART_EXIT_CODE : 0), 300).unref?.();
  };

  process.once('SIGINT',  () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  console.error('[Boot] Fatal error:', err);
  process.exit(1);
});

