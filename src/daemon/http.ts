import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { UI_SOCKET_TOKEN_PREFIX } from '../shared/protocol.ts';

export class HttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
}

type Handler = (ctx: RouteContext) => unknown | Promise<unknown>;

interface Route {
  method: string;
  regex: RegExp;
  keys: string[];
  handler: Handler;
}

/** Minimal path router: `/sessions/:id` style patterns, exact method match. */
export class Router {
  private readonly routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler): this {
    const keys: string[] = [];
    const source = pattern
      .split('/')
      .map((part) => {
        if (part.startsWith(':')) {
          keys.push(part.slice(1));
          return '([^/]+)';
        }
        return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      })
      .join('/');
    this.routes.push({ method, regex: new RegExp(`^${source}$`), keys, handler });
    return this;
  }

  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | undefined {
    let pathMatched = false;
    for (const route of this.routes) {
      const m = route.regex.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (route.method !== method) continue;
      const params: Record<string, string> = {};
      try {
        route.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]!)));
      } catch {
        throw new HttpError(400, 'Malformed URL');
      }
      return { handler: route.handler, params };
    }
    if (pathMatched) throw new HttpError(405, 'Method not allowed');
    return undefined;
  }

  /** Runs the matching handler; returns false when no route matched. */
  async dispatch(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    let found;
    try {
      found = this.match(req.method ?? 'GET', url.pathname);
    } catch (err) {
      sendError(res, err);
      return true;
    }
    if (!found) return false;
    try {
      const result = await found.handler({ req, res, url, params: found.params });
      if (!res.headersSent) {
        if (result === undefined) {
          res.writeHead(204);
          res.end();
        } else sendJson(res, 200, result);
      }
    } catch (err) {
      sendError(res, err);
    }
    return true;
  }
}

export function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function sendError(res: ServerResponse, err: unknown): void {
  const status = err instanceof HttpError ? err.status : 500;
  const message = err instanceof Error ? err.message : 'Internal error';
  if (res.headersSent) {
    res.end();
    return;
  }
  sendJson(res, status, { error: status === 500 ? `Internal error: ${message}` : message, code: err instanceof HttpError ? err.code : undefined });
}

/**
 * What another program's error answer says: the `error` of its JSON, or `fallback`. It is one
 * line; at most 64 KiB of it is read. `then` is called once, when the answer ends, breaks off
 * or passes that length (and is then cut off: an answer that never ends holds nothing open).
 */
export function errorMessageOf(res: IncomingMessage, fallback: string, then: (message: string) => void): void {
  let text = '';
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    let message: unknown;
    try {
      message = (JSON.parse(text) as { error?: unknown } | null)?.error;
    } catch {
      // not JSON: the fallback
    }
    then(typeof message === 'string' && message ? message : fallback);
  };
  res.setEncoding('utf8');
  res.on('data', (chunk: string) => {
    text += chunk;
    if (text.length > 64 * 1024) {
      text = '';
      res.destroy();
      finish();
    }
  });
  res.on('end', finish);
  res.on('error', finish);
  res.on('close', finish);
}

export async function readJsonBody<T>(req: IncomingMessage, limit = 1024 * 1024): Promise<T> {
  const type = req.headers['content-type'] ?? '';
  if (!type.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'Expected application/json');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {} as T;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Malformed JSON body');
  }
  // Every route takes an object; `null` or `[]` would otherwise surface as a 500 from the handler.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'Expected a JSON object');
  return parsed as T;
}

/** Constant-time comparison that does not leak the expected length. */
export function safeEqual(given: string | undefined, expected: string): boolean {
  if (typeof given !== 'string' || !expected) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

export function bearerToken(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  if (!h) return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1]!.trim() : undefined;
}

/** The token a page's WebSocket offers as a subprotocol (`uiSocketCredential`), if it offers one. */
export function socketToken(req: IncomingMessage): string | undefined {
  for (const offered of (req.headers['sec-websocket-protocol'] ?? '').split(',')) {
    const p = offered.trim();
    if (!p.startsWith(UI_SOCKET_TOKEN_PREFIX)) continue;
    const hex = p.slice(UI_SOCKET_TOKEN_PREFIX.length);
    if (!hex || !/^(?:[0-9a-f]{2})+$/.test(hex)) return undefined;
    return Buffer.from(hex, 'hex').toString('utf8');
  }
  return undefined;
}

/** Rejects a WebSocket upgrade with a plain HTTP response. */
export function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  const body = JSON.stringify({ error: message });
  const reason = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict' }[status] ?? 'Error';
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  } finally {
    socket.destroy();
  }
}
