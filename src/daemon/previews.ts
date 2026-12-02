// The hub side of previews. Each previewed folder gets its own web address,
// http://p<label>.localhost:<port>/: another site than the UI (127.0.0.1), so the browser
// never sends the UI's sign-in cookie with a page's requests, while the page keeps a real
// origin (storage, modules, fonts work). Files stream from the machine through this hub.
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream';
import type { ResolvedFile } from '../shared/protocol.ts';
import { HttpError } from './http.ts';
import type { Logger } from './logger.ts';

const LABEL_HEX = 48;
/** A preview stays reachable this long after the UI last opened it. */
const ACTIVE_MS = 12 * 3_600_000;
/** Only the machine's answer is timed; a long video keeps streaming as long as it is watched. */
const HEADER_TIMEOUT_MS = 10_000;
const RETRY_MS = 30_000;

export interface PreviewGrant {
  machineId: string;
  folder: string;
  /** Set for 'file' scope: the only file that may be read. */
  only?: string;
  activeUntil: number;
}

/**
 * Labels are stable: one per machine and folder (per file for broad folders), derived from
 * a secret kept in the data folder. So a page keeps its saved settings across reloads,
 * tab switches and restarts, and "Open in browser" keeps working while the preview is open.
 * Whether a label answers is separate: only while active (renewed each time it is opened).
 */
export class PreviewGrants {
  private readonly secret: Buffer;
  private readonly active = new Map<string, PreviewGrant>();

  constructor(dir: string) {
    this.secret = loadSecret(path.join(dir, 'preview.key'));
  }

  label(machineId: string, folder: string, only?: string): string {
    return createHmac('sha256', this.secret).update(`${machineId}\n${folder}\n${only ?? ''}`).digest('hex').slice(0, LABEL_HEX);
  }

  activate(machineId: string, file: Pick<ResolvedFile, 'folder' | 'name' | 'scope'>, now = Date.now()): string {
    const only = file.scope === 'file' ? file.name : undefined;
    const label = this.label(machineId, file.folder, only);
    this.active.set(label, { machineId, folder: file.folder, only, activeUntil: now + ACTIVE_MS });
    return label;
  }

  get(label: string, now = Date.now()): PreviewGrant | undefined {
    const g = this.active.get(label);
    if (g && g.activeUntil < now) {
      this.active.delete(label);
      return undefined;
    }
    return g;
  }
}

function loadSecret(file: string): Buffer {
  try {
    const b = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
    if (b.length >= 32) return b;
  } catch {
    // first run
  }
  const b = randomBytes(32);
  fs.writeFileSync(file, `${b.toString('hex')}\n`, { mode: 0o600 });
  return b;
}

export interface PreviewUpstream {
  baseUrl: string;
  token: string;
  name: string;
}

export interface PreviewServerDeps {
  grants: PreviewGrants;
  /** The machine's host API (throws an HttpError for an unknown machine). */
  upstream(machineId: string): PreviewUpstream;
  /** Pages may only be framed by the UI. */
  uiOrigins(): string[];
  log: Logger;
}

/** Loopback-only listener for p<label>.localhost; a busy port never stops the service. */
export class PreviewServer {
  private readonly deps: PreviewServerDeps;
  private readonly servers: http.Server[] = [];
  private readonly agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
  private wanted = 0;
  private bound = 0;
  private retryTimer?: NodeJS.Timeout;
  private closed = false;
  private streams = 0;

  constructor(deps: PreviewServerDeps) {
    this.deps = deps;
  }

  /** 0 while previews are unavailable. */
  get port(): number {
    return this.bound;
  }

  /** Responses still streaming (tests: a viewer that leaves must stop the read). */
  get activeStreams(): number {
    return this.streams;
  }

  url(label: string, name: string): string {
    return `http://p${label}.localhost:${this.bound}/${encodeURIComponent(name)}`;
  }

  async start(port: number): Promise<void> {
    this.wanted = port;
    await this.tryListen();
  }

  private async tryListen(): Promise<void> {
    if (this.closed || this.bound) return;
    const v4 = this.createServer();
    try {
      this.bound = await listenOn(v4, this.wanted, '127.0.0.1');
      this.servers.push(v4);
    } catch (err) {
      this.deps.log.warn('previews unavailable: could not listen; will retry', { port: this.wanted, error: (err as Error).message });
      this.retryTimer = setTimeout(() => void this.tryListen(), RETRY_MS);
      this.retryTimer.unref();
      return;
    }
    // Some browsers resolve *.localhost to ::1 first; serve there too when the system has it.
    const v6 = this.createServer();
    try {
      await listenOn(v6, this.bound, '::1');
      this.servers.push(v6);
    } catch {
      // no IPv6 loopback: 127.0.0.1 is enough
    }
    this.deps.log.info('previews listening', { port: this.bound });
  }

  private createServer(): http.Server {
    const server = http.createServer((req, res) => {
      try {
        this.handle(req, res);
      } catch (err) {
        sendText(res, err instanceof HttpError ? err.status : 500, err instanceof HttpError ? err.message : 'Internal error', this.securityHeaders());
      }
    });
    server.on('clientError', (_err, socket) => socket.destroy());
    return server;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.agent.destroy();
    await Promise.all(
      this.servers.map(
        (s) =>
          new Promise<void>((resolve) => {
            s.close(() => resolve());
            s.closeAllConnections();
          }),
      ),
    );
  }

  securityHeaders(): Record<string, string> {
    return {
      'content-security-policy': `frame-ancestors ${this.deps.uiOrigins().join(' ')}`,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    };
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    // The label is the host name; anything else (DNS rebinding, a bare IP) is refused.
    const m = /^p([0-9a-f]{48})\.localhost:(\d+)$/.exec((req.headers.host ?? '').toLowerCase());
    if (!m || Number(m[2]) !== this.bound) throw new HttpError(421, 'Unexpected Host header');
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const grant = this.deps.grants.get(m[1]!);
    if (!grant) throw new HttpError(404, 'This preview has expired. Open it again from Asterism.');
    let rel: string;
    try {
      rel = new URL(req.url ?? '/', 'http://preview').pathname.split('/').filter(Boolean).map(decodeURIComponent).join('/');
    } catch {
      throw new HttpError(400, 'Bad path');
    }
    if (!rel || (grant.only !== undefined && rel !== grant.only)) throw new HttpError(404, 'Not found');
    this.proxy(req, res, grant, rel, this.deps.upstream(grant.machineId));
  }

  private proxy(req: IncomingMessage, res: ServerResponse, grant: PreviewGrant, rel: string, up: PreviewUpstream): void {
    const target = new URL(`${up.baseUrl}/host/v1/files`);
    target.searchParams.set('root', grant.folder);
    target.searchParams.set('path', rel);
    if (grant.only !== undefined) target.searchParams.set('only', grant.only);
    const headers: Record<string, string> = { authorization: `Bearer ${up.token}` };
    for (const h of ['range', 'if-none-match', 'if-modified-since', 'if-range']) {
      const v = req.headers[h];
      if (typeof v === 'string') headers[h] = v;
    }
    this.streams++;
    let counted = true;
    const done = () => {
      if (counted) {
        counted = false;
        this.streams--;
      }
    };
    const upReq = http.request(target, { method: req.method, headers, agent: this.agent }, (upRes) => {
      clearTimeout(timer);
      const status = upRes.statusCode ?? 502;
      if (status >= 400) {
        // The machine's error, as text; its token problems are this hub's (502).
        const chunks: Buffer[] = [];
        upRes.on('data', (c: Buffer) => chunks.push(c));
        upRes.on('end', () => {
          let message = `${up.name} answered HTTP ${status}`;
          try {
            message = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: string }).error ?? message;
          } catch {
            // not JSON
          }
          done();
          sendText(res, status === 401 ? 502 : status, message, this.securityHeaders());
        });
        upRes.on('error', () => done());
        return;
      }
      const out: Record<string, string> = {};
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag', 'cache-control', 'content-disposition']) {
        const v = upRes.headers[h];
        if (typeof v === 'string') out[h] = v;
      }
      res.writeHead(status, { ...out, ...this.securityHeaders() });
      pipeline(upRes, res, () => done());
    });
    const timer = setTimeout(() => upReq.destroy(new Error(`${up.name} did not answer`)), HEADER_TIMEOUT_MS);
    upReq.on('error', (err) => {
      clearTimeout(timer);
      done();
      if (!res.headersSent) sendText(res, 502, `${up.name} is unreachable: ${err.message}`, this.securityHeaders());
      else res.destroy();
    });
    // The viewer left (closed preview, a video seek): stop reading on the machine too.
    res.on('close', () => {
      if (!res.writableFinished) upReq.destroy();
      done();
    });
    upReq.end();
  }
}

function sendText(res: ServerResponse, status: number, text: string, headers: Record<string, string>): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { ...headers, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function listenOn(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}
