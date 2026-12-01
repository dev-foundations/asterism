// A small .tar.gz writer (and reader, for tests) with explicit Unix permissions, so a
// macOS release built on Windows still has its executables marked executable. POSIX ustar
// headers; paths that do not fit get a PAX extended header.
import zlib from 'node:zlib';

export interface TarEntry {
  /** Relative path with forward slashes; directories without a trailing slash. */
  path: string;
  type: 'file' | 'dir';
  mode: number;
  data?: Buffer;
  mtime?: number;
}

const BLOCK = 512;

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0';
}

function splitUstarPath(p: string): { name: string; prefix: string } | null {
  if (Buffer.byteLength(p) <= 100) return { name: p, prefix: '' };
  for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) {
    const prefix = p.slice(0, i);
    const name = p.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100 && name.length > 0) return { name, prefix };
  }
  return null;
}

function header(name: string, prefix: string, size: number, mode: number, typeflag: string, mtime: number): Buffer {
  const h = Buffer.alloc(BLOCK, 0);
  h.write(name, 0, 100, 'utf8');
  h.write(octal(mode & 0o7777, 8), 100, 'ascii');
  h.write(octal(0, 8), 108, 'ascii');
  h.write(octal(0, 8), 116, 'ascii');
  h.write(octal(size, 12), 124, 'ascii');
  h.write(octal(Math.floor(mtime), 12), 136, 'ascii');
  h.write('        ', 148, 'ascii');
  h.write(typeflag, 156, 'ascii');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return h;
}

function padded(data: Buffer): Buffer[] {
  const rest = data.length % BLOCK;
  return rest === 0 ? [data] : [data, Buffer.alloc(BLOCK - rest, 0)];
}

/** One PAX record: "<length> path=<value>\n", where length counts the whole record. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return `${len}${body}`;
}

export function createTar(entries: TarEntry[]): Buffer {
  const out: Buffer[] = [];
  const now = Math.floor(Date.now() / 1000);
  for (const e of entries) {
    const full = e.type === 'dir' ? `${e.path}/` : e.path;
    const data = e.type === 'file' ? (e.data ?? Buffer.alloc(0)) : Buffer.alloc(0);
    const mtime = e.mtime ?? now;
    let split = splitUstarPath(full);
    if (!split) {
      const pax = Buffer.from(paxRecord('path', full), 'utf8');
      out.push(header('PaxHeader', '', pax.length, 0o644, 'x', mtime), ...padded(pax));
      split = { name: Buffer.from(full).subarray(0, 100).toString('utf8'), prefix: '' };
    }
    out.push(header(split.name, split.prefix, data.length, e.mode, e.type === 'dir' ? '5' : '0', mtime));
    if (data.length) out.push(...padded(data));
  }
  out.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(out);
}

export function createTarGz(entries: TarEntry[]): Buffer {
  return zlib.gzipSync(createTar(entries), { level: 9 });
}

/** Lists a tar (or .tar.gz) archive: path, type, mode and size of each entry. */
export function listTar(archive: Buffer): { path: string; type: 'file' | 'dir'; mode: number; size: number }[] {
  const buf = archive[0] === 0x1f && archive[1] === 0x8b ? zlib.gunzipSync(archive) : archive;
  const out: { path: string; type: 'file' | 'dir'; mode: number; size: number }[] = [];
  let paxPath: string | undefined;
  for (let off = 0; off + BLOCK <= buf.length; ) {
    const h = buf.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) break;
    const field = (start: number, len: number) => h.subarray(start, start + len).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const type = field(156, 1);
    const data = buf.subarray(off + BLOCK, off + BLOCK + size);
    off += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x') {
      const m = /\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
      paxPath = m?.[1];
      continue;
    }
    const prefix = field(345, 155);
    const name = paxPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    paxPath = undefined;
    out.push({ path: name.replace(/\/$/, ''), type: type === '5' ? 'dir' : 'file', mode: parseInt(field(100, 8).trim(), 8), size });
  }
  return out;
}
