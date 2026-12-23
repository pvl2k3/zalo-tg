// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * Cấu hình ESLint cho zalo-tg.
 *
 * Chủ trương: chỉ bật những luật bắt được LỖI THẬT (bug), không bật luật thẩm mỹ
 * (dấu cách, thứ tự import…) — dự án đang chạy thật, không nên tạo hàng trăm
 * cảnh báo vô nghĩa che mất lỗi quan trọng.
 *
 * Chạy:  npm run lint        (xem lỗi)
 *        npm run lint:fix    (tự sửa những gì sửa được)
 */
export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'logs/**', 'data/**', 'scripts/**', '*.bat'],
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
      globals: {
        console: 'readonly', process: 'readonly', fetch: 'readonly',
        setTimeout: 'readonly', clearTimeout: 'readonly',
        setInterval: 'readonly', clearInterval: 'readonly',
        setImmediate: 'readonly', URL: 'readonly', Buffer: 'readonly',
      },
    },

    rules: {
      // ── Bắt lỗi thật ───────────────────────────────────────────────────────
      'no-console': 'off',                        // bot dùng console làm log chính
      'eqeqeq': ['error', 'always', { null: 'ignore' }],
      'no-await-in-loop': 'off',                  // cố ý dùng để giãn nhịp rate-limit
      // Đã bật thử và cho 6/6 cảnh báo sai. Tất cả đều là mẫu "khoá" hợp lệ:
      //   if (dangChay) return;  dangChay = true;  try { await … } finally { dangChay = false; }
      // Cờ được đặt ĐỒNG BỘ trước mọi await nên không có race. Luật này không
      // phân biệt được, mà thêm 6 dòng bỏ qua thì rối hơn là tắt hẳn.
      'require-atomic-updates': 'off',
      '@typescript-eslint/no-floating-promises': 'error',   // promise quên await → lỗi im lặng
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: false }],
      '@typescript-eslint/no-unnecessary-condition': 'off', // quá nhiều false positive với API ngoài

      // ── Nới những luật gây nhiễu trong dự án này ───────────────────────────
      // zca-js không công bố schema ổn định nên `any` là bắt buộc ở ranh giới API.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      // Biến bỏ đi đặt tên bắt đầu bằng _ thì không cảnh báo
      '@typescript-eslint/no-unused-vars': ['warn', {
        argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_',
      }],
      '@typescript-eslint/no-empty-function': 'off',
    },
  },

  // Test viết bằng .mjs thuần — tắt hẳn phần phân tích theo tsconfig, vì file
  // .mjs không nằm trong tsconfig nên projectService sẽ báo "parsing error".
  {
    files: ['test/**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      parserOptions: { projectService: false, project: false },
      globals: { console: 'readonly', process: 'readonly' },
    },
  },
);
