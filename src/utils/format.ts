// ── Giới hạn cứng của Telegram Bot API ───────────────────────────────────────
// https://core.telegram.org/bots/api#sendmessage  → text 1-4096 ký tự
// https://core.telegram.org/bots/api#sendphoto    → caption 0-1024 ký tự
// https://core.telegram.org/bots/api#sendmediagroup → 2-10 phần tử
// Đếm theo ký tự SAU KHI escape HTML (&→&amp; nở gấp 5 lần), nếu không sẽ bị
// "Bad Request: message is too long" và tin nhắn biến mất không dấu vết.
export const TG_TEXT_MAX       = 4096;
export const TG_CAPTION_MAX    = 1024;
export const TG_MEDIA_GROUP_MAX = 10;

// ── Giới hạn KÍCH THƯỚC FILE của Bot API đám mây ─────────────────────────────
// Hai chiều có hạn mức KHÁC NHAU, code cũ nhầm cả hai thành 20 MB:
//
//   Zalo → Telegram (bot TẢI LÊN, multipart/form-data):
//       ảnh   tối đa 10 MB
//       khác  tối đa 50 MB      ← code cũ chặn nhầm ở 20 MB, mất oan 30 MB
//
//   Telegram → Zalo (bot TẢI XUỐNG qua getFile):
//       tối đa 20 MB — đây là hạn mức cứng, không lách được bằng code
//
// Muốn vượt các mức này thì phải đi đường MTProto (xem telegram/mtproto.ts).
/** Bot tải LÊN Telegram: ảnh tối đa 10 MB. Quá thì gửi dạng file. */
export const TG_UPLOAD_PHOTO_MAX = 10 * 1024 * 1024;
/** Bot tải LÊN Telegram: file/video tối đa 50 MB. */
export const TG_UPLOAD_MAX       = 50 * 1024 * 1024;
/** Bot tải XUỐNG từ Telegram: tối đa 20 MB. Hạn mức cứng. */
export const TG_DOWNLOAD_MAX     = 20 * 1024 * 1024;

/** Đổi số byte sang chuỗi dễ đọc, ví dụ "46.1 MB". */
export function humanSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '?';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** Truncate a string to `max` characters, appending ellipsis if cut. */
export function truncate(text: string, max = TG_TEXT_MAX): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Escape characters special to Telegram HTML parse mode. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Escape cho giá trị nằm trong thuộc tính HTML (thêm dấu nháy kép). */
export function escapeHtmlAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

/**
 * Cắt chuỗi ĐÃ LÀ HTML về đúng `max` ký tự mà không làm vỡ markup:
 * không cắt giữa một entity (`&amp;`), không cắt giữa một thẻ (`<b>`),
 * và tự đóng thẻ `<b>` nếu đang mở dở.
 */
export function clampHtml(html: string, max: number): string {
  if (html.length <= max) return html;

  /** Cắt tới `limit` ký tự, lùi lại để không bỏ dở entity hay thẻ. */
  const trim = (limit: number): string => {
    let cut = html.slice(0, Math.max(0, limit));
    // Không để lại entity dở dang: "...&am"
    const amp = cut.lastIndexOf('&');
    if (amp !== -1 && !cut.slice(amp).includes(';')) cut = cut.slice(0, amp);
    // Không để lại thẻ dở dang: "...<b"
    const lt = cut.lastIndexOf('<');
    if (lt !== -1 && !cut.slice(lt).includes('>')) cut = cut.slice(0, lt);
    return cut;
  };
  const unclosed = (s: string): number =>
    (s.match(/<b>/g) ?? []).length - (s.match(/<\/b>/g) ?? []).length;

  const CLOSE = '</b>';
  let limit = max - 1;              // chừa 1 ký tự cho '…'
  let cut   = trim(limit);
  let need  = unclosed(cut);

  // Phải chừa chỗ cho các thẻ đóng, nếu không kết quả sẽ VƯỢT `max`
  // (đúng lỗi mà test bắt được: caption ra 1028/1024).
  if (need > 0) {
    limit -= need * CLOSE.length;
    cut    = trim(limit);
    need   = unclosed(cut);         // cắt ngắn hơn chỉ có thể giảm số thẻ mở
  }

  return `${cut}${need > 0 ? CLOSE.repeat(need) : ''}…`;
}

/**
 * Chỉ chấp nhận http/https. URL scheme lạ (javascript:, data:…) bị loại bỏ —
 * vừa tránh Telegram trả 400, vừa không biến bot thành công cụ phát tán link rác.
 * Trả về chuỗi đã escape sẵn để nhét thẳng vào `href="…"`.
 */
export function safeHref(url: string | undefined | null): string | undefined {
  if (!url) return undefined;
  const u = String(url).trim();
  if (!/^https?:\/\//i.test(u)) return undefined;
  return escapeHtmlAttr(u);
}

/**
 * Dựng thẻ `<a>` an toàn. Nếu URL không hợp lệ thì trả về nhãn dạng text thuần
 * (vẫn escape) thay vì tạo HTML hỏng làm rớt cả tin nhắn.
 */
export function linkHtml(url: string | undefined | null, label?: string): string {
  const href = safeHref(url);
  const text = escapeHtml((label ?? url ?? 'Link').toString().trim() || 'Link');
  return href ? `<a href="${href}">${text}</a>` : text;
}

/**
 * Apply Zalo mention metadata to a plain-text message body, returning an
 * HTML-escaped string with each mention span wrapped in `<b>` tags.
 *
 * @param text     Raw (unescaped) message content.
 * @param mentions Array of {pos, len, type} from TGroupMessage.mentions.
 */
export function applyMentionsHtml(
  text: string,
  mentions: ReadonlyArray<{ pos: number; len: number; type: number }>,
): string {
  if (!mentions.length) return escapeHtml(text);

  const sorted = [...mentions].sort((a, b) => a.pos - b.pos);
  let result = '';
  let cursor = 0;

  for (const m of sorted) {
    // Guard against out-of-range or overlapping mentions
    if (m.pos < cursor || m.pos >= text.length) continue;
    if (m.pos > cursor) result += escapeHtml(text.slice(cursor, m.pos));
    const span = text.slice(m.pos, m.pos + m.len);
    result += `<b>${escapeHtml(span)}</b>`;
    cursor = m.pos + m.len;
  }

  if (cursor < text.length) result += escapeHtml(text.slice(cursor));
  return result;
}

/**
 * Format a group message as:
 *   <b>SenderName:</b>
 *   content…
 */
export function formatGroupMsg(senderName: string, content: string): string {
  return clampHtml(
    `<b>${escapeHtml(truncate(senderName, 64))}:</b>\n${escapeHtml(content)}`,
    TG_TEXT_MAX,
  );
}

/**
 * Format a group message with pre-escaped HTML body (e.g. when mention spans
 * have already been wrapped in <b> tags).
 */
export function formatGroupMsgHtml(senderName: string, bodyHtml: string): string {
  return clampHtml(
    `<b>${escapeHtml(truncate(senderName, 64))}:</b>\n${bodyHtml}`,
    TG_TEXT_MAX,
  );
}

/**
 * Gỡ dòng TÊN NGƯỜI GỬI mà bot tự gắn ở đầu mỗi tin Zalo → Telegram.
 *
 * Chuyển tiếp (forward) một file do bot đăng sang topic khác thì chú thích của tin bot là
 * "<b>Nguyễn Văn An</b>" (tên người gửi gốc) → bot gửi nguyên chữ đó sang Zalo
 * thành một tin nhắn "Nguyễn Văn An" đứng trước file.
 *
 * Dòng đầu do bot gắn có đúng hai dạng (xem groupCaption / formatGroupMsgHtml):
 *   - chú thích ảnh/file:  <b>Tên</b>          rồi (tuỳ chọn) xuống dòng + nội dung
 *   - tin chữ:             <b>Tên:</b>         rồi xuống dòng + nội dung
 * Chỉ gỡ khi phần IN ĐẬM bắt đầu từ ký tự 0 và chiếm trọn dòng đầu — chữ người
 * dùng tự gõ đậm giữa câu không bị đụng tới. Vị trí các định dạng còn lại được
 * dời theo để @mention phía sau vẫn đúng chỗ.
 */
export function stripBridgeHeader<E extends { type: string; offset: number; length: number }>(
  text: string | undefined,
  entities: ReadonlyArray<E> | undefined,
): { text: string; entities: E[] } {
  const src = text ?? '';
  const ents = [...(entities ?? [])];
  const bold = ents.find(e => e.type === 'bold' && e.offset === 0);
  if (!bold) return { text: src, entities: ents };
  const end = bold.length;
  const wholeLine = end >= src.length || src[end] === '\n';
  if (!wholeLine || src.slice(0, end).includes('\n')) return { text: src, entities: ents };
  const cut = Math.min(src.length, end + (src[end] === '\n' ? 1 : 0));
  return {
    text: src.slice(cut),
    entities: ents.filter(e => e.offset >= cut).map(e => ({ ...e, offset: e.offset - cut })),
  };
}

/** Caption for group media (just bold sender name). */
export function groupCaption(senderName: string): string {
  return `<b>${escapeHtml(truncate(senderName, 64))}</b>`;
}

/**
 * Caption cho ảnh/video/file: tên người gửi + (tuỳ chọn) nội dung HTML,
 * cắt về đúng giới hạn 1024 ký tự của Telegram.
 */
export function mediaCaptionHtml(senderName: string, bodyHtml?: string): string {
  const head = groupCaption(senderName);
  const full = bodyHtml ? `${head}\n${bodyHtml}` : head;
  return clampHtml(full, TG_CAPTION_MAX);
}

/** Chia mảng thành từng lô tối đa `size` phần tử (dùng cho sendMediaGroup). */
export function chunk<T>(arr: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * Format a Telegram Topic name:
 *   👤 Name  (DM)
 *   👥 Name  (Group)
 * Telegram's max topic name length is 128 chars.
 */
export function topicName(name: string, type: 0 | 1): string {
  return `${type === 1 ? '👥' : '👤'} ${name}`.slice(0, 128);
}
