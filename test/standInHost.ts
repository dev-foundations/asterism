import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { HostInfo } from '../src/shared/protocol.ts';

/**
 * A machine that is not Asterism: a plain HTTP and WebSocket server that answers a hub the way
 * a test tells it to. For what a real daemon never does: going silent, sending what it should
 * not, answering with a redirect or with an answer that never ends.
 */
export interface StandInHost {
  port: number;
  /** What it was asked, as "GET /host/v1/info" (an upgrade is "UPGRADE /host/v1/events"). */
  requests: string[];
  /** The Authorization header of each of those requests ('' when there was none). */
  authorizations: string[];
  /** Sends an event to every hub listening to its events. */
  push(event: unknown): void;
  close(): Promise<void>;
}

export interface StandInOptions {
  /** What it says it is, in `GET /host/v1/info` and in its hello. Start from a real daemon's. */
  info: unknown;
  /** The sessions its hello lists. */
  sessions?: unknown[];
  /** Its hello, when that is not `{ type: 'hello', info, sessions }`. */
  hello?: unknown;
  /** false: it never answers a ping, like a machine that went to sleep or dropped off the network. */
  pongs?: boolean;
  /** Answers a plain request itself (returns true), or leaves it to the stand-in. */
  onRequest?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** Answers an upgrade itself (returns true), or leaves it to the stand-in. */
  onUpgrade?: (req: IncomingMessage, socket: Duplex) => boolean;
}

/** `info` of a real daemon under another identity, for a stand-in that should pass for a machine. */
export function standInInfo(from: HostInfo, machineId: string): HostInfo {
  return { ...from, machineId, hostname: machineId };
}

/**
 * Writes `chunk` to a socket again and again until the other side goes away, at about 12 MiB a
 * second (a reader with no limit is then slow to fill up, and a test of it fails long before).
 * Resolves with how much was written when the socket closed.
 */
export function writeWithoutEnd(socket: Duplex, chunk: Buffer): Promise<number> {
  return new Promise((resolve) => {
    let written = 0;
    const timer = setInterval(() => {
      if (socket.destroyed) return;
      socket.write(chunk);
      written += chunk.length;
    }, 5);
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearInterval(timer);
      resolve(written);
    });
  });
}

export async function startStandInHost(opts: StandInOptions): Promise<StandInHost> {
  const requests: string[] = [];
  const authorizations: string[] = [];
  const sockets = new Set<Duplex>();
  const listeners = new Set<WebSocket>();
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, autoPong: opts.pongs ?? true });
  const note = (what: string, req: IncomingMessage) => {
    requests.push(what);
    authorizations.push(req.headers.authorization ?? '');
  };

  const server = createServer((req, res) => {
    note(`${req.method} ${req.url}`, req);
    if (opts.onRequest?.(req, res)) return;
    if (req.method === 'GET' && req.url === '/host/v1/info') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(opts.info));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Not found' }));
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (req, socket, head) => {
    note(`UPGRADE ${req.url}`, req);
    if (opts.onUpgrade?.(req, socket)) return;
    const url = new URL(req.url ?? '/', 'http://stand-in');
    if (url.pathname === '/host/v1/events') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        listeners.add(ws);
        ws.on('close', () => listeners.delete(ws));
        ws.send(JSON.stringify(opts.hello ?? { type: 'hello', info: opts.info, sessions: opts.sessions ?? [] }));
      });
      return;
    }
    const attach = /^\/host\/v1\/sessions\/([^/]+)\/attach$/.exec(url.pathname);
    if (attach) {
      // A terminal that shows nothing: attached, and then not a word.
      const session = (opts.sessions ?? []).find((s) => (s as { id?: unknown }).id === decodeURIComponent(attach[1]!));
      wss.handleUpgrade(req, socket, head, (ws) => ws.send(JSON.stringify({ type: 'attached', session, cols: 80, rows: 24 })));
      return;
    }
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    port: (server.address() as AddressInfo).port,
    requests,
    authorizations,
    push: (event) => {
      for (const ws of listeners) ws.send(JSON.stringify(event));
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const ws of wss.clients) ws.terminate();
        for (const socket of sockets) socket.destroy();
        wss.close();
        server.close(() => resolve());
      }),
  };
}
