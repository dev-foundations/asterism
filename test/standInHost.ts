import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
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
  close(): Promise<void>;
}

export interface StandInOptions {
  /** What it says it is, in `GET /host/v1/info` and in its hello. Start from a real daemon's. */
  info: unknown;
  /** The sessions its hello lists. */
  sessions?: unknown[];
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

export async function startStandInHost(opts: StandInOptions): Promise<StandInHost> {
  const requests: string[] = [];
  const sockets = new Set<Duplex>();
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, autoPong: opts.pongs ?? true });

  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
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
    requests.push(`UPGRADE ${req.url}`);
    if (opts.onUpgrade?.(req, socket)) return;
    const url = new URL(req.url ?? '/', 'http://stand-in');
    if (url.pathname === '/host/v1/events') {
      wss.handleUpgrade(req, socket, head, (ws) => ws.send(JSON.stringify({ type: 'hello', info: opts.info, sessions: opts.sessions ?? [] })));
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
    close: () =>
      new Promise<void>((resolve) => {
        for (const ws of wss.clients) ws.terminate();
        for (const socket of sockets) socket.destroy();
        wss.close();
        server.close(() => resolve());
      }),
  };
}
