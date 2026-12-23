/**
 * Test cho utils/format.ts — giới hạn độ dài Telegram và escape HTML.
 *
 * Chạy: npm test   (dùng bộ test có sẵn của Node, KHÔNG cần cài thêm gì)
 * Yêu cầu: đã chạy `npm run build` trước (test chạy trên dist/).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const F = await import('../dist/utils/format.js');

test('escapeHtml: & nở gấp 5 lần — đây là lý do phải đo độ dài SAU khi escape', () => {
  assert.equal(F.escapeHtml('&'.repeat(2000)).length, 10000);
});

test('formatGroupMsgHtml: không bao giờ vượt 4096 ký tự', () => {
  const body = F.escapeHtml('&'.repeat(2000));
  const out = F.formatGroupMsgHtml('Ai Đó', body);
  assert.ok(out.length <= F.TG_TEXT_MAX, `dài ${out.length}`);
});

test('mediaCaptionHtml: không bao giờ vượt 1024 ký tự', () => {
  const body = '<b>' + F.escapeHtml('X'.repeat(1200)) + '</b>';
  const out = F.mediaCaptionHtml('Người Gửi', body);
  assert.ok(out.length <= F.TG_CAPTION_MAX, `dài ${out.length}`);
});

test('clampHtml: tự đóng thẻ <b> còn hở sau khi cắt', () => {
  const body = '<b>' + F.escapeHtml('X'.repeat(1200)) + '</b>';
  const out = F.mediaCaptionHtml('Người Gửi', body);
  const opens = (out.match(/<b>/g) ?? []).length;
  const closes = (out.match(/<\/b>/g) ?? []).length;
  assert.equal(opens, closes);
});

test('clampHtml: không cắt giữa một entity hay một thẻ', () => {
  for (let max = 20; max < 200; max++) {
    const out = F.clampHtml('<b>' + F.escapeHtml('a&b<c>'.repeat(50)) + '</b>', max);
    const core = out.replace(/…$/, '');
    assert.ok(!/&[a-z]{0,6}$/.test(core), `entity dở dang ở max=${max}: ${JSON.stringify(core.slice(-12))}`);
    assert.ok(!/<[a-z/]*$/.test(core), `thẻ dở dang ở max=${max}: ${JSON.stringify(core.slice(-12))}`);
    assert.ok(out.length <= max, `vượt giới hạn ở max=${max}: ${out.length}`);
  }
});

test('linkHtml: escape & " < > trong URL và trong nhãn', () => {
  const out = F.linkHtml('https://a.vn/?x=1&y="2"', 'Nhãn <script>');
  assert.ok(out.includes('&amp;'), out);
  assert.ok(out.includes('&quot;'), out);
  assert.ok(out.includes('&lt;script&gt;'), out);
});

test('linkHtml: chặn scheme lạ, trả về text thuần thay vì HTML hỏng', () => {
  assert.equal(F.linkHtml('javascript:alert(1)', 'bấm đi'), 'bấm đi');
  assert.equal(F.linkHtml('data:text/html,x', 'x'), 'x');
  assert.equal(F.linkHtml(undefined, 'Vị trí'), 'Vị trí');
});

test('linkHtml: http/https hợp lệ thì giữ nguyên', () => {
  assert.equal(F.linkHtml('https://zalo.me/a', 'A'), '<a href="https://zalo.me/a">A</a>');
});

test('chunk: chia lô đúng cho sendMediaGroup (tối đa 10 ảnh/lô)', () => {
  const len = n => F.chunk([...Array(n).keys()], F.TG_MEDIA_GROUP_MAX).map(c => c.length);
  assert.deepEqual(len(20), [10, 10]);
  assert.deepEqual(len(11), [10, 1]);
  assert.deepEqual(len(3), [3]);
  assert.deepEqual(len(0), []);
});

test('fuzz: 2000 chuỗi ngẫu nhiên đều cho ra HTML hợp lệ, đúng giới hạn', () => {
  const pieces = ['a', '&', '<', '>', '"', ' ', 'ă', '😀', '\n'];
  for (let n = 0; n < 2000; n++) {
    let raw = '';
    const len = 1 + Math.floor(Math.random() * 2000);
    for (let i = 0; i < len; i++) raw += pieces[Math.floor(Math.random() * pieces.length)];
    const mentions = Math.random() < 0.5 ? [{ pos: 0, len: Math.min(10, raw.length), type: 0 }] : [];
    const body = mentions.length ? F.applyMentionsHtml(raw, mentions) : F.escapeHtml(raw);

    for (const [fn, max] of [[F.formatGroupMsgHtml, F.TG_TEXT_MAX], [F.mediaCaptionHtml, F.TG_CAPTION_MAX]]) {
      const out = fn('Tên Người Gửi', body);
      const core = out.replace(/…$/, '');
      assert.ok(out.length <= max, `vượt ${max}: ${out.length}`);
      assert.equal((out.match(/<b>/g) ?? []).length, (out.match(/<\/b>/g) ?? []).length, 'thẻ <b> hở');
      assert.ok(!/<[a-z/]*$/.test(core), 'thẻ dở dang');
      assert.ok(!/&[a-z]{0,6}$/.test(core), 'entity dở dang');
    }
  }
});
