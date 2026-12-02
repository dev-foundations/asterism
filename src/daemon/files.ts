// The host side of previews: find the file a terminal link points to, and serve the files
// of its folder read-only to the hub (GET /host/v1/files), with byte ranges for video.
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream';
import type { ResolvedFile } from '../shared/protocol.ts';
import { HttpError } from './http.ts';

const MAX_CANDIDATES = 8;
const MAX_PATH = 4096;

export const FILE_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.vtt': 'text/vtt; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.markdown': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8',
  '.jsonl': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.xml': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8',
  '.cs': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
};

/** A file:/// URL or a path as printed in a terminal, as an absolute native path (or null). */
export function toNativePath(candidate: string, platform = process.platform, home?: string): string | null {
  let s = candidate.trim();
  if (!s || s.length > MAX_PATH || s.includes('\0')) return null;
  if (home && /^~[\\/]/.test(s)) s = (platform === 'win32' ? path.win32 : path.posix).join(home, s.slice(2));
  if (/^file:/i.test(s)) {
    try {
      // fileURLToPath refuses URLs of another platform's form, so convert by hand.
      const url = new URL(s);
      if (url.host && url.host !== 'localhost') return null;
      let p = decodeURIComponent(url.pathname);
      if (platform === 'win32') {
        if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
        s = p.replace(/\//g, '\\');
      } else {
        s = p;
      }
    } catch {
      return null;
    }
  }
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(s)) return null;
    return path.win32.normalize(s.replace(/\//g, '\\'));
  }
  if (!s.startsWith('/')) return null;
  return path.posix.normalize(s);
}

/**
 * Folders whose other files a page must not read: the home folder and what holds it, a
 * drive or the file system's root, Desktop, Documents and Downloads themselves, and any
 * folder inside a hidden one (~/.ssh, ~/.config…). The file itself is still shown.
 */
export function previewScope(folder: string, home: string, platform = process.platform): 'folder' | 'file' {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const norm = (x: string) => {
    const n = p.normalize(x).replace(/[\\/]+$/, '');
    return platform === 'win32' || platform === 'darwin' ? n.toLowerCase() : n;
  };
  const f = norm(folder);
  const h = norm(home);
  if (!f || f === h || p.dirname(folder) === folder || /^[a-z]:$/i.test(f)) return 'file';
  if (h.startsWith(f + p.sep) || h.startsWith(f + '/')) return 'file';
  for (const name of ['Desktop', 'Documents', 'Downloads']) if (f === norm(p.join(home, name))) return 'file';
  const rest = folder.split(/[\\/]+/).filter(Boolean);
  if (rest.some((seg) => seg.startsWith('.'))) return 'file';
  return 'folder';
}

/** A file system error as an HTTP error the UI can explain. */
export function fileError(err: unknown, platform = process.platform): HttpError {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'EACCES' || code === 'EPERM') {
    return new HttpError(
      403,
      platform === 'darwin'
        ? 'macOS did not let Asterism read this folder. On the Mac, allow "node" in System Settings → Privacy & Security → Files and Folders (or Full Disk Access).'
        : 'Asterism is not allowed to read this file',
      'file-permission',
    );
  }
  return new HttpError(404, 'Not found', 'file-not-found');
}

/** The longest candidate that exists as a file, with its canonical folder. */
export async function resolveFile(candidates: unknown, home = os.homedir(), platform = process.platform): Promise<ResolvedFile> {
  if (!Array.isArray(candidates) || candidates.length === 0) throw new HttpError(400, 'candidates must be a list of paths');
  const natives = [...new Set(candidates.slice(0, MAX_CANDIDATES).filter((c): c is string => typeof c === 'string').map((c) => toNativePath(c, platform, home)))]
    .filter((c): c is string => !!c)
    .sort((a, b) => b.length - a.length);
  let lastError: unknown;
  for (const candidate of natives) {
    try {
      const real = await fs.promises.realpath(candidate);
      const stat = await fs.promises.stat(real);
      if (!stat.isFile()) continue;
      const folder = path.dirname(real);
      return { path: real, folder, name: path.basename(real), size: stat.size, modified: Math.floor(stat.mtimeMs), scope: previewScope(folder, home, platform) };
    } catch (err) {
      lastError = err;
    }
  }
  const code = (lastError as NodeJS.ErrnoException)?.code;
  if (code === 'EACCES' || code === 'EPERM') throw fileError(lastError, platform);
  throw new HttpError(404, 'No such file on this machine', 'file-not-found');
}

/** Single byte range. null = none, or one we ignore (several ranges): the whole file is sent. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'unsatisfiable';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

const isHidden = (segments: string[]) => segments.some((s) => s.startsWith('.'));

/**
 * GET/HEAD /host/v1/files?root=<folder>&path=<relative>[&only=<name>]: one file of a folder,
 * read-only. Never a hidden file or folder (checked on the request and on where it really
 * leads), never outside the folder (links and junctions included).
 */
export async function serveFile(req: IncomingMessage, res: ServerResponse, url: URL, platform = process.platform): Promise<void> {
  const root = url.searchParams.get('root') ?? '';
  const rel = url.searchParams.get('path') ?? '';
  const only = url.searchParams.get('only');
  if (!root || !path.isAbsolute(root)) throw new HttpError(400, 'root must be an absolute folder');
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0 || isHidden(segments) || segments.some((s) => /[:*?"<>|\0]/.test(s))) throw new HttpError(404, 'Not found');
  if (only !== null && (segments.length !== 1 || segments[0] !== only)) throw new HttpError(404, 'Not found');
  let realRoot: string;
  let real: string;
  let stat: fs.Stats;
  try {
    realRoot = await fs.promises.realpath(root);
    real = await fs.promises.realpath(path.join(realRoot, ...segments));
    stat = await fs.promises.stat(real);
  } catch (err) {
    throw fileError(err, platform);
  }
  // Where the request really leads: inside the folder, and not through a hidden name
  // (a link or junction to .git, or a short 8.3 name such as GIT~1).
  const inside = path.relative(realRoot, real);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside) || isHidden(inside.split(/[\\/]+/))) throw new HttpError(404, 'Not found');
  if (!stat.isFile()) throw new HttpError(404, 'Not found');
  const type = FILE_TYPES[path.extname(real).toLowerCase()];
  const headers: Record<string, string | number> = {
    'content-type': type ?? 'application/octet-stream',
    'accept-ranges': 'bytes',
    'last-modified': stat.mtime.toUTCString(),
    etag: `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  };
  // Unknown types download instead of being shown.
  if (!type) headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(real))}`;
  if (req.headers['if-none-match'] === headers.etag) {
    res.writeHead(304, headers);
    return void res.end();
  }
  const range = parseRange(req.headers.range, stat.size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...headers, 'content-range': `bytes */${stat.size}` });
    return void res.end();
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? stat.size - 1;
  const length = stat.size === 0 ? 0 : end - start + 1;
  // Open before answering: macOS may refuse to read a file it let us stat (privacy
  // settings), and that has to reach the viewer as an error, not as a cut-off 200.
  let file: fs.promises.FileHandle;
  try {
    file = await fs.promises.open(real, 'r');
  } catch (err) {
    throw fileError(err, platform);
  }
  res.writeHead(range ? 206 : 200, { ...headers, 'content-length': length, ...(range ? { 'content-range': `bytes ${start}-${end}/${stat.size}` } : {}) });
  if (req.method === 'HEAD' || length === 0) {
    await file.close();
    return void res.end();
  }
  // pipeline closes the file when the hub (and so the viewer) goes away mid-transfer.
  pipeline(file.createReadStream({ start, end, autoClose: true }), res, () => undefined);
}

