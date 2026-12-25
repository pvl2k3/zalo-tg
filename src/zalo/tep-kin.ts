/**
 * Tệp trong cuộc trò chuyện mã hoá đầu cuối: trên máy chủ Zalo là bản mã, khoá nằm ngay trong địa chỉ (?e2esession=…).
 * Bản TypeScript của moTepDong trong lib/ma-kin.mjs bên app "Một mối": sửa bên này thì sửa cả bên kia.
 */
import { createDecipheriv } from 'node:crypto';
import { Transform } from 'node:stream';

const KHOA = /[?&]e2esession=([^#]+)/;
const KHOI = 4096;

/** Địa chỉ thường thì trả null. Kiểu 1 là AES-GCM cả tệp, kiểu 2 là AES-CTR từng khối 4 KB, khối lẻ cuối để trần. */
export function moTepKin(url: string): Transform | null {
  const khoa = KHOA.exec(url)?.[1];
  if (!khoa) return null;
  const kieu2 = /&version=2\b/.test(khoa);
  const k = Buffer.from(decodeURIComponent(khoa.split('&')[0]!), 'base64');
  if (!kieu2) {
    if (k.length !== 60) throw new Error('khoá tệp mã hoá sai cỡ');
    const d = createDecipheriv('aes-256-gcm', k.subarray(0, 32), k.subarray(32, 44));
    d.setAuthTag(k.subarray(44));
    return d;
  }
  if (k.length < 48) throw new Error('khoá tệp mã hoá sai cỡ');
  const mo = (b: Buffer): Buffer => createDecipheriv('aes-256-ctr', k.subarray(0, 32), k.subarray(32, 48)).update(b);
  let du: Buffer = Buffer.alloc(0);
  return new Transform({
    transform(c: Buffer, _ma, xong) {
      const b = du.length ? Buffer.concat([du, c]) : c;
      const n = b.length - (b.length % KHOI);
      for (let i = 0; i < n; i += KHOI) this.push(mo(b.subarray(i, i + KHOI)));
      du = Buffer.from(b.subarray(n));
      xong();
    },
    flush(xong) { if (du.length) this.push(du); xong(); },
  });
}
