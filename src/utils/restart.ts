/**
 * Tự khởi động lại bot: chạy đúng đường tắt-êm của SIGTERM trong index.ts (lưu dữ liệu, dừng listener) rồi thoát
 * với mã 75. systemd trên VPS (Restart=always) và vòng lặp run-bot.bat trên PC (chạy lại khi mã thoát ≠ 0) sẽ
 * chạy lại bot sau ~10 giây.
 * Dùng process.emit chứ không process.kill: trên Windows kill(SIGTERM) giết ngay, không chạy handler lưu dữ liệu.
 */
let asked = false;

/** Mã thoát khi bot tự xin khởi động lại (≠ 0 để run-bot.bat không coi là "người dùng chủ động tắt"). */
export const RESTART_EXIT_CODE = 75;

export function isRestartRequested(): boolean { return asked; }

export function requestRestart(reason: string): void {
  if (asked) return;
  asked = true;
  console.warn(`[Boot] Tự khởi động lại bot: ${reason}`);
  setTimeout(() => {
    if (!process.emit('SIGTERM', 'SIGTERM')) process.exit(RESTART_EXIT_CODE);
  }, 200);
}
