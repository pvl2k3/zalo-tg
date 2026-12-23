/**
 * Xuất sổ việc ra file Excel (.xlsx) để gửi kèm bảng nhắc trên Telegram.
 *
 * Tự viết file xlsx (zip + XML) — KHÔNG thêm thư viện npm, để khỏi phải
 * `npm install` lại trên máy chạy bot. Hàm thuần: nhận dữ liệu, trả Buffer.
 */
import { deflateRawSync } from 'zlib';
import { addDays, diffDays, shortLabel } from './dates.js';
import { bucketize, LOOKAHEAD_DAYS } from './render.js';
import type { TodoFile, TodoItem } from './store.js';

// ── ZIP tối giản ─────────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(files: { name: string; data: string }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const raw = Buffer.from(f.data, 'utf8');
    const comp = deflateRawSync(raw);
    const crc = crc32(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);          // version needed
    lh.writeUInt16LE(0x0800, 6);      // cờ UTF-8
    lh.writeUInt16LE(8, 8);           // deflate
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12);   // giờ/ngày DOS (1980-01-01)
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, name, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(name.length, 28);
    // extra, comment, disk, int attr = 0
    ch.writeUInt32LE(0, 38);          // ext attr
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);

    offset += lh.length + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// ── XML bảng tính ────────────────────────────────────────────────────────────

/** Bỏ ký tự điều khiển XML không cho phép + escape. */
function x(s: string): string {
  return s
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function colName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

type Cell = string | number | null | undefined;

/** Kiểu ô — số thứ tự trong cellXfs của styles.xml bên dưới. */
const ST = { plain: 0, header: 1, body: 2, overdue: 3, today: 4, week: 5, title: 6, muted: 7, bodyCenter: 8, vip: 9 } as const;

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="4">
<font><sz val="11"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
<font><b/><sz val="14"/><color rgb="FF1F4E78"/><name val="Calibri"/></font>
<font><i/><sz val="10"/><color rgb="FF595959"/><name val="Calibri"/></font>
</fonts>
<fills count="7">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FF1F4E78"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFFFC7CE"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFFFE0B2"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFFFF6D5"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFD9EAF7"/><bgColor indexed="64"/></patternFill></fill>
</fills>
<borders count="2">
<border><left/><right/><top/><bottom/><diagonal/></border>
<border><left style="thin"><color rgb="FFBFBFBF"/></left><right style="thin"><color rgb="FFBFBFBF"/></right><top style="thin"><color rgb="FFBFBFBF"/></top><bottom style="thin"><color rgb="FFBFBFBF"/></bottom><diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="10">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="5" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top"/></xf>
<xf numFmtId="0" fontId="0" fillId="6" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

interface Row { cells: Cell[]; style: number; styles?: number[] }

function sheetXml(opts: {
  widths: number[];
  top: Row[];            // dòng tiêu đề/tóm tắt phía trên bảng
  header: string[];
  rows: Row[];
}): string {
  const all: Row[] = [...opts.top, { cells: [], style: 0 }, { cells: opts.header, style: ST.header }, ...opts.rows];
  const headerRow = opts.top.length + 2;           // số dòng (1-based) của hàng tiêu đề cột
  const lastCol = colName(opts.header.length - 1);
  const lastRow = headerRow + Math.max(opts.rows.length, 1);

  const rowsXml = all.map((r, ri) => {
    const rn = ri + 1;
    const cells = r.cells.map((v, ci) => {
      const ref = `${colName(ci)}${rn}`;
      const s = r.styles?.[ci] ?? r.style;
      if (v === null || v === undefined || v === '') return s ? `<c r="${ref}" s="${s}"/>` : '';
      if (typeof v === 'number') return `<c r="${ref}" s="${s}"><v>${v}</v></c>`;
      return `<c r="${ref}" s="${s}" t="inlineStr"><is><t xml:space="preserve">${x(v)}</t></is></c>`;
    }).join('');
    const ht = rn === headerRow ? ' ht="22" customHeight="1"' : '';
    return `<row r="${rn}"${ht}>${cells}</row>`;
  }).join('');

  const cols = opts.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="${headerRow}" topLeftCell="A${headerRow + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="15"/>
<cols>${cols}</cols>
<sheetData>${rowsXml}</sheetData>
<autoFilter ref="A${headerRow}:${lastCol}${lastRow}"/>
<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>
</worksheet>`;
}

// ── Nội dung ─────────────────────────────────────────────────────────────────

const dmy = (iso: string) => { const [y, m, d] = iso.split('-'); return `${d}/${m}/${y}`; };
const dateOfMs = (ms: number) => {
  // Ngày theo giờ VN (UTC+7, không có giờ mùa hè)
  const d = new Date(ms + 7 * 3600_000);
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
};

export interface XlsxOptions {
  /** Dòng tóm tắt dạng chữ thường (không HTML) đặt dưới tiêu đề */
  summary?: string;
}

/** Tạo file Excel từ sổ việc. `today` là YYYY-MM-DD giờ VN. */
export function buildTodoXlsx(file: Readonly<TodoFile>, today: string, opts: XlsxOptions = {}): Buffer {
  const b = bucketize(file.items, today);
  const groups: [string, TodoItem[], number][] = [
    ['💰 Thanh toán NCC', b.pay, ST.vip],
    ['🛒 Mua hàng', b.buy, ST.vip],
    ['⭐ Ưu tiên', b.vip, ST.vip],
    ['🔴 Quá hạn', b.overdue, ST.overdue],
    ['🟠 Hôm nay', b.today, ST.today],
    [`🟡 ${LOOKAHEAD_DAYS} ngày tới`, b.week, ST.week],
    ['⚪ Chưa rõ hạn', b.noDue, ST.body],
    [`📅 Sau ${shortLabel(addDays(today, LOOKAHEAD_DAYS))}`, b.far, ST.body],
    ['😴 Đang hoãn', b.snoozed, ST.body],
  ];

  const header = ['#', 'Nhóm', 'Việc cần làm', 'Hạn', 'Ghi chú hạn', 'Trễ (ngày)', 'Người giao', 'Hội thoại Zalo', 'Câu gốc', 'Nguồn', 'Ngày thêm'];
  const rows: Row[] = [];
  for (const [label, list, style] of groups) {
    for (const it of list) {
      const late = it.due && it.due < today ? diffDays(it.due, today) : null;
      const cells: Cell[] = [
        it.id, label, it.title,
        it.due ? `${dmy(it.due)} (${shortLabel(it.due).split(' ')[0]})` : '',
        it.dueNote ?? '', late, it.from ?? '', it.conv ?? '',
        it.quote ? it.quote.replace(/\s+/g, ' ') : '',
        it.source === 'tay' ? 'Tự thêm' : 'Claude',
        dateOfMs(it.createdAt),
      ];
      const styles = cells.map((_, i) => (i === 0 || i === 5 ? ST.bodyCenter : style));
      if (style !== ST.body) { styles[0] = style; styles[5] = style; }
      rows.push({ cells, style, styles });
    }
  }

  const openCount = rows.length;
  const top: Row[] = [
    { cells: [`VIỆC CẦN LÀM — ${dmy(today)}`], style: ST.title },
    { cells: [`${openCount} việc đang mở · thanh toán NCC ${b.pay.length} · mua hàng ${b.buy.length} · ưu tiên ${b.vip.length} · quá hạn ${b.overdue.length} · hôm nay ${b.today.length} · ${LOOKAHEAD_DAYS} ngày tới ${b.week.length} · chưa rõ hạn ${b.noDue.length}`], style: ST.muted },
  ];
  if (opts.summary) top.push({ cells: [opts.summary], style: ST.muted });

  const sheet1 = sheetXml({
    widths: [5, 14, 55, 16, 16, 9, 20, 26, 55, 9, 11],
    top, header, rows,
  });

  // Trang 2: việc đã đóng (bot tự dọn việc đóng quá 60 ngày)
  const closed = file.items
    .filter((it) => it.status !== 'open')
    .sort((p, q) => (q.closedAt ?? q.updatedAt) - (p.closedAt ?? p.updatedAt));
  const byLabel: Record<string, string> = { nut: 'Bấm nút', lenh: 'Gõ lệnh', ai: 'Claude đoán', sheet: 'Tick trên Sheet' };
  const closedRows: Row[] = closed.map((it) => ({
    cells: [
      it.id, it.title, it.status === 'done' ? 'Xong' : 'Bỏ',
      it.closedBy ? byLabel[it.closedBy] ?? it.closedBy : '',
      dateOfMs(it.closedAt ?? it.updatedAt), it.closeNote ?? '', it.from ?? '', it.conv ?? '',
    ],
    style: ST.body,
    styles: [ST.bodyCenter, ST.body, ST.bodyCenter, ST.body, ST.bodyCenter, ST.body, ST.body, ST.body],
  }));
  const sheet2 = sheetXml({
    widths: [5, 55, 8, 12, 11, 45, 20, 26],
    top: [{ cells: ['VIỆC ĐÃ ĐÓNG (60 ngày gần nhất)'], style: ST.title }],
    header: ['#', 'Việc', 'Kết quả', 'Đóng bằng', 'Ngày đóng', 'Ghi chú', 'Người giao', 'Hội thoại Zalo'],
    rows: closedRows,
  });

  const S = 'http://schemas.openxmlformats.org';
  return zip([
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${S}/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${S}/package/2006/relationships">
<Relationship Id="rId1" Type="${S}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>` },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="${S}/spreadsheetml/2006/main" xmlns:r="${S}/officeDocument/2006/relationships">
<sheets>
<sheet name="Việc cần làm" sheetId="1" r:id="rId1"/>
<sheet name="Đã đóng" sheetId="2" r:id="rId2"/>
</sheets>
</workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${S}/package/2006/relationships">
<Relationship Id="rId1" Type="${S}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="${S}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="${S}/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>` },
    { name: 'xl/styles.xml', data: STYLES },
    { name: 'xl/worksheets/sheet1.xml', data: sheet1 },
    { name: 'xl/worksheets/sheet2.xml', data: sheet2 },
  ]);
}
