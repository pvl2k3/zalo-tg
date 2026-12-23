/**
 * ZALO-TG · BẢNG VIỆC TRÊN GOOGLE SHEETS
 *
 * Dán toàn bộ file này vào Tiện ích mở rộng → Apps Script của Google Sheet,
 * đổi SECRET bên dưới cho khớp TODO_SHEET_SECRET trong file .env của bot,
 * rồi Triển khai → Tùy chọn triển khai mới → Ứng dụng web
 * (Thực thi với tư cách: Tôi · Người có quyền truy cập: Bất kỳ ai).
 *
 * Bot gọi web app này:
 *   action "push" → ghi lại toàn bộ bảng việc (sheet "Việc cần làm" + "Đã đóng")
 *   action "pull" → lấy các ô Xong/Bỏ bạn vừa tick trên Sheet (hàng đợi _queue)
 * Bạn chỉ sửa các cột checkbox (Xong/Bỏ ở "Việc cần làm", Mở lại ở "Đã đóng").
 * Sửa ô khác thì lần đẩy kế tiếp của bot sẽ ghi đè.
 */
const SECRET = 'DOI-MA-NAY';

const SHEET_OPEN = 'Việc cần làm';
const SHEET_CLOSED = 'Đã đóng';
const SHEET_QUEUE = '_queue';
const HEADER_ROW = 3;   // hàng tiêu đề cột trên sheet "Việc cần làm"
const CLOSED_HEADER_ROW = 2;   // hàng tiêu đề cột trên sheet "Đã đóng"

const COLORS = {
  vip: '#d9eaf7', overdue: '#fde2e1', today: '#ffe8cc', week: '#fff6d5', none: '#ffffff', far: '#f1f3f4', snoozed: '#eceff1',
};

function doGet() {
  return out_({ ok: true, app: 'zalo-tg todo sheet' });
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return out_({ ok: false, error: 'JSON hỏng' }); }
  if (!req || req.secret !== SECRET) return out_({ ok: false, error: 'sai secret' });
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    if (req.action === 'pull') return out_({ ok: true, events: pull_() });
    if (req.action === 'push') { push_(req); return out_({ ok: true }); }
    return out_({ ok: false, error: 'action không hợp lệ' });
  } finally {
    lock.releaseLock();
  }
}

/** Người dùng tick ô Xong (cột A) hoặc Bỏ (cột B) → ghi vào hàng đợi cho bot lấy. */
function onEdit(e) {
  const sh = e.range.getSheet();
  if (sh.getName() === SHEET_CLOSED) { onEditClosed_(e, sh); return; }
  if (sh.getName() !== SHEET_OPEN) return;
  const c1 = e.range.getColumn(), c2 = e.range.getLastColumn();
  if (c1 > 2) return;
  const r1 = Math.max(e.range.getRow(), HEADER_ROW + 1), r2 = e.range.getLastRow();
  if (r2 < r1) return;
  const vals = sh.getRange(r1, 1, r2 - r1 + 1, 3).getValues();
  const q = queue_();
  const now = Date.now();
  const rows = [];
  vals.forEach(function (v) {
    const id = Number(v[2]);
    if (!id) return;
    if (c1 <= 1 && c2 >= 1) rows.push([now, id, 'done', v[0] === true]);
    if (c1 <= 2 && c2 >= 2) rows.push([now, id, 'drop', v[1] === true]);
  });
  if (rows.length) q.getRange(q.getLastRow() + 1, 1, rows.length, 4).setValues(rows);
}

/**
 * Tick ô "Mở lại" (cột A) ở sheet "Đã đóng" → mở lại việc.
 * Thêm 07/10/2026: trước đây việc đóng nhầm (tick nhầm, hoặc Claude đoán sai là xong)
 * chuyển sang "Đã đóng" là hết đường mở lại trên Sheet.
 * Không cần sửa bot: gửi đúng sự kiện "bỏ tick Xong/Bỏ" (value=false) mà bot vốn đã hiểu
 * là mở lại — bot chỉ mở khi việc đang đóng đúng kiểu đó, nên lặp lại cũng không sao.
 */
function reopenEvent_(now, id, result) {
  return [now, id, String(result).indexOf('Xong') >= 0 ? 'done' : 'drop', false];
}

function onEditClosed_(e, sh) {
  if (e.range.getColumn() !== 1) return;
  const r1 = Math.max(e.range.getRow(), CLOSED_HEADER_ROW + 1), r2 = e.range.getLastRow();
  if (r2 < r1) return;
  const vals = sh.getRange(r1, 1, r2 - r1 + 1, 4).getValues();   // Mở lại · # · Việc · Kết quả
  const now = Date.now();
  const rows = [];
  vals.forEach(function (v) {
    const id = Number(v[1]);
    if (id && v[0] === true) rows.push(reopenEvent_(now, id, v[3]));
  });
  if (rows.length) { const q = queue_(); q.getRange(q.getLastRow() + 1, 1, rows.length, 4).setValues(rows); }
}

function queue_() {
  const ss = SpreadsheetApp.getActive();
  let q = ss.getSheetByName(SHEET_QUEUE);
  if (!q) { q = ss.insertSheet(SHEET_QUEUE); q.hideSheet(); }
  return q;
}

/**
 * Bot hỏi: có ô nào vừa được tick không?
 * (1) hàng đợi _queue do onEdit ghi, (2) QUÉT THẲNG cột Xong/Bỏ trên sheet.
 * Cách (2) là lưới an toàn: onEdit chỉ thấy 1 vùng khi tick nhiều ô cùng lúc
 * (Ctrl+click nhiều hàng rồi Space, kéo, dán...) nên có thể bỏ sót; ô đang tick
 * thì vẫn còn nằm trên sheet cho tới lần bot đẩy bảng mới (đẩy bảng là bỏ tick hết).
 * Bot chỉ đóng việc đang mở nên lặp lại lệnh cũng không sao.
 */
function pull_() {
  const q = queue_();
  const n = q.getLastRow();
  let events = [];
  if (n >= 1) {
    const vals = q.getRange(1, 1, n, 4).getValues();
    q.clearContents();
    events = vals.filter(function (v) { return v[1]; })
      .map(function (v) { return { ts: Number(v[0]), id: Number(v[1]), action: String(v[2]), value: v[3] === true || v[3] === 'TRUE' }; });
  }
  const sh = SpreadsheetApp.getActive().getSheetByName(SHEET_OPEN);
  if (sh) {
    const last = sh.getLastRow();
    if (last > HEADER_ROW) {
      const rows = sh.getRange(HEADER_ROW + 1, 1, last - HEADER_ROW, 3).getValues();
      const now = Date.now();
      rows.forEach(function (v) {
        const id = Number(v[2]);
        if (!id) return;
        if (v[0] === true) events.push({ ts: now, id: id, action: 'done', value: true });
        else if (v[1] === true) events.push({ ts: now, id: id, action: 'drop', value: true });
      });
    }
  }
  // Lưới an toàn cho ô "Mở lại" (onEdit có thể sót khi tick nhiều ô một lúc)
  const sc = SpreadsheetApp.getActive().getSheetByName(SHEET_CLOSED);
  if (sc) {
    const last2 = sc.getLastRow();
    if (last2 > CLOSED_HEADER_ROW) {
      const rows2 = sc.getRange(CLOSED_HEADER_ROW + 1, 1, last2 - CLOSED_HEADER_ROW, 4).getValues();
      const now2 = Date.now();
      rows2.forEach(function (v) {
        const id = Number(v[1]);
        if (!id || v[0] !== true) return;
        const ev = reopenEvent_(now2, id, v[3]);
        events.push({ ts: ev[0], id: ev[1], action: ev[2], value: false });
      });
    }
  }
  return events;
}

function sheet_(name, index) {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name, index);
  return sh;
}

function reset_(sh) {
  if (sh.getFilter()) sh.getFilter().remove();
  sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).clearDataValidations();
  sh.clear();
}

/**
 * req.open:   [{id, group, groupKey, title, due, late, dueNote, from, conv, quote, source, created}]
 * req.closed: [{id, title, result, by, closed, note, from, conv}]
 * req.title, req.summary: chữ đầu trang
 */
function push_(req) {
  const open = req.open || [], closed = req.closed || [];

  // ── Việc cần làm ──
  const sh = sheet_(SHEET_OPEN, 0);
  reset_(sh);
  const head = ['Xong', 'Bỏ', '#', 'Nhóm', 'Việc cần làm', 'Hạn', 'Trễ', 'Ghi chú hạn', 'Người giao', 'Hội thoại Zalo', 'Câu gốc', 'Nguồn', 'Ngày thêm'];
  const W = head.length;
  sh.getRange(1, 1).setValue(req.title || 'VIỆC CẦN LÀM').setFontSize(15).setFontWeight('bold').setFontColor('#1f4e78');
  sh.getRange(2, 1).setValue(req.summary || '').setFontStyle('italic').setFontColor('#5f6368');
  sh.getRange(HEADER_ROW, 1, 1, W).setValues([head])
    .setBackground('#1f4e78').setFontColor('#ffffff').setFontWeight('bold')
    .setHorizontalAlignment('center').setVerticalAlignment('middle');
  sh.setRowHeight(HEADER_ROW, 28);
  if (open.length) {
    const rows = open.map(function (it) {
      return [false, false, it.id, it.group, it.title, it.due || '', it.late === null || it.late === undefined ? '' : it.late,
        it.dueNote || '', it.from || '', it.conv || '', it.quote || '', it.source || '', it.created || ''];
    });
    const rng = sh.getRange(HEADER_ROW + 1, 1, rows.length, W);
    rng.setValues(rows).setVerticalAlignment('top').setWrap(true)
      .setBorder(true, true, true, true, true, true, '#dadce0', SpreadsheetApp.BorderStyle.SOLID);
    rng.setBackgrounds(open.map(function (it) {
      const c = COLORS[it.groupKey] || '#ffffff';
      return head.map(function () { return c; });
    }));
    sh.getRange(HEADER_ROW + 1, 1, rows.length, 2).insertCheckboxes().setHorizontalAlignment('center');
    sh.getRange(HEADER_ROW + 1, 3, rows.length, 1).setHorizontalAlignment('center').setFontWeight('bold');
    sh.getRange(HEADER_ROW + 1, 7, rows.length, 1).setHorizontalAlignment('center').setFontColor('#c5221f').setFontWeight('bold');
    sh.getRange(HEADER_ROW + 1, 11, rows.length, 1).setFontStyle('italic').setFontColor('#5f6368');
  }
  sh.getRange(HEADER_ROW, 1, Math.max(open.length, 1) + 1, W).createFilter();
  sh.setFrozenRows(HEADER_ROW);
  [52, 40, 40, 110, 360, 110, 50, 120, 140, 180, 320, 70, 90].forEach(function (w, i) { sh.setColumnWidth(i + 1, w); });

  // ── Đã đóng ──
  const sc = sheet_(SHEET_CLOSED, 1);
  reset_(sc);
  const h2 = ['Mở lại', '#', 'Việc', 'Kết quả', 'Đóng bằng', 'Ngày đóng', 'Ghi chú', 'Người giao', 'Hội thoại Zalo'];
  sc.getRange(1, 1).setValue('VIỆC ĐÃ ĐÓNG (60 ngày gần nhất)').setFontSize(15).setFontWeight('bold').setFontColor('#1f4e78');
  sc.getRange(2, 1, 1, h2.length).setValues([h2])
    .setBackground('#5f6368').setFontColor('#ffffff').setFontWeight('bold').setHorizontalAlignment('center');
  if (closed.length) {
    const rows2 = closed.map(function (it) {
      return [false, it.id, it.title, it.result, it.by || '', it.closed || '', it.note || '', it.from || '', it.conv || ''];
    });
    sc.getRange(3, 1, rows2.length, h2.length).setValues(rows2).setVerticalAlignment('top').setWrap(true)
      .setBorder(true, true, true, true, true, true, '#dadce0', SpreadsheetApp.BorderStyle.SOLID);
    sc.getRange(3, 1, rows2.length, 1).insertCheckboxes().setHorizontalAlignment('center').setVerticalAlignment('middle');
    sc.getRange(3, 2, rows2.length, 1).setHorizontalAlignment('center').setFontWeight('bold');
  }
  sc.setFrozenRows(2);
  [60, 40, 360, 70, 100, 90, 300, 140, 180].forEach(function (w, i) { sc.setColumnWidth(i + 1, w); });
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
