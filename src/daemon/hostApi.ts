import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  APP_ID,
  PROTOCOL_VERSION,
  type ArchiveSessionRequest,
  type AttachClientMessage,
  type CreateSessionRequest,
  type FsEntry,
  type FsListResponse,
  type HostEvent,
  type HostFeature,
  type HostInfo,
  type OsInfo,
  type ResolveFileRequest,
  type RestartSessionRequest,
  type SessionInfo,
  type SessionScreen,
  type UpdateSessionRequest,
} from '../shared/protocol.ts';
import type { AgentRegistry } from './agents.ts';
import type { DaemonConfig } from './config.ts';
import type { EnvProvider } from './env.ts';
import { resolveFile, serveFile } from './files.ts';
import { linuxOsName } from './linux.ts';
import { HttpError, Router, readJsonBody, rejectUpgrade } from './http.ts';
import type { Logger } from './logger.ts';
import { screenLines, tailText } from './screen.ts';
import type { Session, SessionClient } from './session.ts';
import type { SessionManager } from './sessionManager.ts';
import { cachedTailscaleSelf, tailscaleStatus } from './tailscale.ts';

export interface HostApiDeps {
  config: DaemonConfig;
  sessions: SessionManager;
  agents: AgentRegistry;
  env: EnvProvider;
  log: Logger;
  appVersion: string;
  startedAt: number;
  /** Tests only: the features this host says it has, as an older version would. */
  features?: HostFeature[];
}

const MAX_INPUT_CHARS = 1024 * 1024;
const HEARTBEAT_MS = 20_000;
const FEATURES: HostFeature[] = ['archive', 'files', 'resume', 'screen', 'prompt'];

/** The Windows build (10.0.<build>); 0 elsewhere, where the third number is a kernel patch level. */
export function windowsBuild(platform: NodeJS.Platform = process.platform, release = os.release()): number {
  if (platform !== 'win32') return 0;
  const m = /^\d+\.\d+\.(\d+)/.exec(release);
  return m ? Number(m[1]) : 0;
}

let osNameCache: string | undefined;

/**
 * Friendly OS name ("Windows 11 Pro", "macOS 26.1", "Ubuntu 24.04.1 LTS"). ProductName still says "Windows 10"
 * on 11, so fix it by build.
 */
export function osName(): Promise<string> {
  if (osNameCache) return Promise.resolve(osNameCache);
  if (process.platform === 'darwin') {
    return new Promise((resolve) => {
      execFile('/usr/bin/sw_vers', ['-productVersion'], { timeout: 5_000, encoding: 'utf8' }, (err, stdout) => {
        const version = !err ? (stdout ?? '').trim() : '';
        osNameCache = /^\d+(\.\d+)*$/.test(version) ? `macOS ${version}` : 'macOS';
        resolve(osNameCache);
      });
    });
  }
  if (process.platform === 'linux') return Promise.resolve((osNameCache = linuxOsName()));
  if (process.platform !== 'win32') return Promise.resolve((osNameCache = `${os.type()} ${os.release()}`));
  return new Promise((resolve) => {
    execFile(
      `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\reg.exe`,
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', '/v', 'ProductName'],
      { windowsHide: true, timeout: 5_000, encoding: 'utf8' },
      (err, stdout) => {
        const m = /ProductName\s+REG_SZ\s+(.+)/.exec(stdout ?? '');
        let name = !err && m ? m[1]!.trim() : 'Windows';
        if (windowsBuild() >= 22000) name = name.replace('Windows 10', 'Windows 11');
        osNameCache = name;
        resolve(name);
      },
    );
  });
}

export function createHostApi(deps: HostApiDeps) {
  const { sessions, log } = deps;
  const infoEvents = new EventEmitter<{ info: [HostInfo] }>();
  let currentInfo: HostInfo | undefined;

  async function buildInfo(waitForVersions: boolean): Promise<HostInfo> {
    const env = waitForVersions ? await deps.env.get() : deps.env.getCached();
    const [agents, name] = await Promise.all([deps.agents.describe(env, waitForVersions), osName()]);
    const osInfo: OsInfo = { platform: process.platform, arch: process.arch, release: os.release(), build: windowsBuild(), name };
    let user = 'unknown';
    try {
      user = os.userInfo().username;
    } catch {
      // ignore
    }
    return {
      app: APP_ID,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: deps.appVersion,
      machineId: deps.config.machineId,
      hostname: os.hostname(),
      user,
      homeDir: os.homedir(),
      os: osInfo,
      agents,
      tailscale: cachedTailscaleSelf(),
      startedAt: deps.startedAt,
      features: deps.features ?? FEATURES,
    };
  }

  async function refreshInfo(waitForVersions: boolean): Promise<HostInfo> {
    await tailscaleStatus().catch(() => null);
    const info = await buildInfo(waitForVersions);
    const changed = JSON.stringify(info) !== JSON.stringify(currentInfo);
    currentInfo = info;
    if (changed) infoEvents.emit('info', info);
    return info;
  }

  const ready = refreshInfo(false).then(() => refreshInfo(true));
  const infoTimer = setInterval(() => void refreshInfo(true).catch(() => undefined), 30_000);
  infoTimer.unref();

  async function getInfo(): Promise<HostInfo> {
    if (!currentInfo) await ready.catch(() => undefined);
    return currentInfo ?? buildInfo(false);
  }

  const router = new Router()
    .add('GET', '/host/v1/info', () => getInfo())
    .add('GET', '/host/v1/sessions', () => sessions.list())
    .add('POST', '/host/v1/sessions', async ({ req }) => sessions.create(await readJsonBody<CreateSessionRequest>(req)))
    .add('GET', '/host/v1/sessions/:id', ({ params }) => sessions.get(params.id!).info)
    .add('PATCH', '/host/v1/sessions/:id', async ({ req, params }) => sessions.update(params.id!, await readJsonBody<UpdateSessionRequest>(req)))
    .add('POST', '/host/v1/sessions/:id/restart', async ({ req, params }) => {
      // Hubs before 0.7.0 send no body: the program is launched again as before.
      const body = req.headers['content-type'] ? await readJsonBody<RestartSessionRequest>(req) : {};
      return sessions.restart(params.id!, body.mode === 'resume' || body.mode === 'new' ? body.mode : 'restart');
    })
    .add('POST', '/host/v1/sessions/:id/terminate', ({ params }) => sessions.terminate(params.id!))
    .add('POST', '/host/v1/sessions/:id/archive', async ({ req, params }) =>
      sessions.archive(params.id!, (await readJsonBody<ArchiveSessionRequest>(req)).force === true),
    )
    .add('POST', '/host/v1/sessions/:id/restore', ({ params }) => sessions.restore(params.id!))
    .add('DELETE', '/host/v1/sessions/:id', async ({ params }) => {
      await sessions.remove(params.id!);
    })
    .add('GET', '/host/v1/sessions/:id/transcript', ({ params, res }) => {
      const body = sessions.get(params.id!).transcript();
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    })
    // The last lines only (the transcript has no limit): what a hub's orchestrator reads.
    .add('GET', '/host/v1/sessions/:id/screen', async ({ params, url }): Promise<SessionScreen> => {
      const { text, alternate } = await sessions.get(params.id!).screenText();
      return { ...tailText(text, screenLines(url.searchParams.get('lines'))), alternate };
    })
    .add('GET', '/host/v1/fs', ({ url }) => listDirectory(url.searchParams.get('path')))
    // Previews: which file a terminal link means, then that file and its folder, read-only.
    .add('POST', '/host/v1/files/resolve', async ({ req }) => resolveFile((await readJsonBody<ResolveFileRequest>(req)).candidates))
    .add('GET', '/host/v1/files', ({ req, res, url }) => serveFile(req, res, url))
    .add('HEAD', '/host/v1/files', ({ req, res, url }) => serveFile(req, res, url));

  // ------------------------------------------------------------------ websockets

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4 * 1024 * 1024 });
  const alive = new WeakMap<WebSocket, boolean>();
  wss.on('connection', (ws) => {
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
  });
  // Half-open connections (sleeping laptops, dropped Wi-Fi) must not keep viewers attached forever.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  function handleEvents(ws: WebSocket): void {
    const send = (e: HostEvent) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(e));
    };
    void getInfo().then((info) => send({ type: 'hello', info, sessions: sessions.list() }));
    const onSession = (session: SessionInfo) => send({ type: 'session', session });
    const onRemoved = (id: string) => send({ type: 'session-removed', id });
    const onInfo = (info: HostInfo) => send({ type: 'info', info });
    sessions.on('session', onSession);
    sessions.on('removed', onRemoved);
    infoEvents.on('info', onInfo);
    ws.on('close', () => {
      sessions.off('session', onSession);
      sessions.off('removed', onRemoved);
      infoEvents.off('info', onInfo);
    });
    ws.on('error', () => undefined);
  }

  function handleAttach(ws: WebSocket, session: Session, url: URL): void {
    const client: SessionClient = {
      id: randomUUID(),
      sendControl: (msg) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
      },
      sendOutput: (data) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.from(data, 'utf8'), { binary: true });
      },
      bufferedAmount: () => ws.bufferedAmount,
      close: (code, reason) => ws.close(code, reason),
    };
    const cols = Number(url.searchParams.get('cols'));
    const rows = Number(url.searchParams.get('rows'));
    session.attach(client, cols > 0 && rows > 0 ? { cols, rows } : undefined);
    ws.on('message', (raw, isBinary) => {
      // CLOSING after disconnectAll(): a revoked viewer must not type during the close handshake.
      if (isBinary || ws.readyState !== WebSocket.OPEN) return;
      let msg: AttachClientMessage;
      try {
        msg = JSON.parse(raw.toString()) as AttachClientMessage;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'input') {
        if (typeof msg.data === 'string' && msg.data.length <= MAX_INPUT_CHARS) session.input(client.id, msg.data);
      } else if (msg.type === 'resize') {
        if (Number.isFinite(msg.cols) && Number.isFinite(msg.rows)) session.resize(client.id, { cols: msg.cols, rows: msg.rows });
      } else if (msg.type === 'focus') {
        session.focus(client.id);
      }
    });
    ws.on('close', () => session.detach(client.id));
    ws.on('error', () => undefined);
  }

  /** Returns true when the upgrade belonged to the host API (handled or rejected). */
  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean {
    if (url.pathname === '/host/v1/events') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
        handleEvents(ws);
      });
      return true;
    }
    const m = /^\/host\/v1\/sessions\/([^/]+)\/attach$/.exec(url.pathname);
    if (!m) return false;
    const session = sessions.find(decodeURIComponent(m[1]!));
    if (!session) {
      rejectUpgrade(socket, 404, 'Session not found');
      return true;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
      handleAttach(ws, session, url);
    });
    return true;
  }

  /** Ends every host-API socket, e.g. after the host token is rotated: none may outlive the token it was opened with. */
  function disconnectAll(code: number, reason: string): void {
    for (const ws of wss.clients) ws.close(code, reason);
  }

  function close(): void {
    clearInterval(heartbeat);
    clearInterval(infoTimer);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  }

  log.debug('host api ready');
  return { router, handleUpgrade, getInfo, disconnectAll, close };
}

// ------------------------------------------------------------------ folder browser

let drivesCache: { at: number; roots: string[] } | undefined;

async function listRoots(): Promise<string[]> {
  if (process.platform !== 'win32') return ['/'];
  if (drivesCache && Date.now() - drivesCache.at < 30_000) return drivesCache.roots;
  const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  // Offline network drives can block for seconds; give each probe a short budget.
  const probes = letters.map(
    (l) =>
      new Promise<string | null>((resolve) => {
        const root = `${l}:\\`;
        const timer = setTimeout(() => resolve(null), 700);
        fs.promises.stat(root).then(
          () => {
            clearTimeout(timer);
            resolve(root);
          },
          () => {
            clearTimeout(timer);
            resolve(null);
          },
        );
      }),
  );
  const roots = (await Promise.all(probes)).filter((r): r is string => !!r);
  drivesCache = { at: Date.now(), roots };
  return roots;
}

async function listDirectory(requested: string | null): Promise<FsListResponse> {
  const home = os.homedir();
  const target = requested && requested.trim() ? path.resolve(requested.trim()) : home;
  let dirents: fs.Dirent[];
  try {
    dirents = await fs.promises.readdir(target, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new HttpError(code === 'ENOENT' ? 404 : 400, `Cannot open ${target}${code ? ` (${code})` : ''}`, 'fs-error');
  }
  const entries: FsEntry[] = [];
  for (const d of dirents) {
    if (d.name.startsWith('$') || d.name === 'System Volume Information') continue;
    let isDir = d.isDirectory();
    if (!isDir && d.isSymbolicLink()) {
      try {
        isDir = (await fs.promises.stat(path.join(target, d.name))).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (isDir) entries.push({ name: d.name, path: path.join(target, d.name) });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
  const parent = path.dirname(target);
  return { path: target, parent: parent === target ? null : parent, entries: entries.slice(0, 5_000), roots: await listRoots(), home };
}
