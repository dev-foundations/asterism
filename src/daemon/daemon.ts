import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline, type Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { APP_ID, type AccessGrant, type HostFeature, type JoinRequest } from '../shared/protocol.ts';
import { AgentRegistry } from './agents.ts';
import { ConfigUnreadableError, defaultDataDir, loadConfig, newToken, saveConfig, writeJsonAtomic, type DaemonConfig } from './config.ts';
import { EnvProvider } from './env.ts';
import { HttpError, bearerToken, readJsonBody, rejectUpgrade, safeEqual, sendError, sendJson, socketToken } from './http.ts';
import { createHostApi, windowsBuild } from './hostApi.ts';
import { Hub } from './hub.ts';
import { createHubApi } from './hubApi.ts';
import { Logger, type LogLevel } from './logger.ts';
import { SleepGuard } from './macos.ts';
import { serviceProof, whoIsOnPort } from './ownService.ts';
import { PreviewGrants, PreviewServer } from './previews.ts';
import { ensurePtyHelperExecutable } from './session.ts';
import { SessionManager } from './sessionManager.ts';
import { callerIdentity, localTailscaleAddresses, type CallerIdentity } from './tailscale.ts';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export const APP_VERSION: string = (() => {
  try {
    // Strip a BOM: Windows PowerShell 5.1 adds one when a script rewrites package.json.
    return (JSON.parse(fs.readFileSync(path.resolve(moduleDir, '../../package.json'), 'utf8').replace(/^\uFEFF/, '')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
})();

export interface StartOptions {
  dir?: string;
  /** Overrides config.port; 0 picks a free port (tests). */
  port?: number;
  /** Allow the Vite dev server origin. */
  dev?: boolean;
  /** Listen on the Tailscale address (default: config.bindTailscale). */
  tailscale?: boolean;
  /**
   * Tests only: also start the "remote" listener on this loopback host, with every
   * check the Tailscale listener applies (tailnet source address, identity, token).
   */
  remoteListenerOnLoopback?: boolean;
  /**
   * Tests only: stands in for the Tailscale checks (tailnet address + whois), so loopback
   * callers can play the part of tailnet peers.
   */
  testIdentity?: (address: string | undefined) => CallerIdentity;
  webDir?: string;
  console?: boolean;
  logLevel?: LogLevel;
  /** Write daemon.json so the desktop app can restart this daemon. */
  descriptor?: { entry: string; args: string[] };
  /** Tests only: sees every UI API request (did it carry a sign-in, and what was answered). */
  observeApi?: (e: ApiObservation) => void;
  /** Tests only: the home folder whose ~/.claude and ~/.codex records are read (default: the user's). */
  agentHome?: string;
  /** Tests only: the features this machine says it has, as one on an older version would. */
  hostFeatures?: HostFeature[];
}

export interface ApiObservation {
  method: string;
  path: string;
  search: string;
  origin: string | null;
  /** It carried a token, right or wrong: in the Authorization header, or as a WebSocket subprotocol. */
  credential: boolean;
  /** HTTP status, or the status a WebSocket upgrade was refused with (101 = accepted). */
  status: number;
}

export interface Daemon {
  readonly port: number;
  readonly dir: string;
  readonly config: DaemonConfig;
  readonly hub: Hub;
  readonly sessions: SessionManager;
  readonly log: Logger;
  remoteListenerPort?: number;
  /** Port of the preview listener (p<label>.localhost); 0 while unavailable. */
  readonly previewPort: number;
  /** Tests: preview responses still streaming. */
  previewStreams(): number;
  loginUrl(next?: string): string;
  close(): Promise<void>;
}

export class AlreadyRunningError extends Error {}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function findWebDir(explicit?: string): string | undefined {
  // src/daemon and dist/daemon are both two levels below the app root; the UI is
  // always the built copy in <root>/dist/web (never the sources in src/web).
  const candidates = [explicit, process.env.ASTERISM_WEB_DIR, path.resolve(moduleDir, '../../dist/web')];
  return candidates.find((c): c is string => !!c && fs.existsSync(path.join(c, 'index.html')));
}

function listen(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve((server.address() as { port: number }).port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

export async function startDaemon(opts: StartOptions = {}): Promise<Daemon> {
  const dir = path.resolve(opts.dir ?? defaultDataDir());
  // Tokens live here: owner-only on macOS and Linux (Windows ignores the mode).
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const config = loadConfig(dir);
  const log = new Logger({ file: path.join(dir, 'logs', 'daemon.log'), console: opts.console ?? false, level: opts.logLevel ?? 'info' });
  const startedAt = Date.now();
  let port = opts.port ?? config.port;

  const env = new EnvProvider(log.child('env'));
  // macOS / Linux: read the login shell's environment now, so the first agent list (which
  // depends on its PATH) is already right. Windows reads the registry on first use, as before.
  if (process.platform !== 'win32') void env.get();
  ensurePtyHelperExecutable(log.child('sessions'));
  const agents = new AgentRegistry(config.agents, log.child('agents'));
  const sessions = new SessionManager({
    dir,
    agents,
    env,
    log: log.child('sessions'),
    scrollback: config.terminal.scrollback,
    snapshotScrollback: config.terminal.snapshotScrollback,
    windowsBuild: windowsBuild(),
    agentHome: opts.agentHome,
  });
  sessions.load();

  // macOS: a sleeping Mac drops off Tailscale, so stay awake while sessions run.
  const sleepGuard = new SleepGuard(log.child('power'), process.platform === 'darwin' && config.keepAwake);
  const syncSleepGuard = () => sleepGuard.update(sessions.list().filter((s) => s.status !== 'exited').length);
  sessions.on('session', syncSleepGuard);
  sessions.on('removed', syncSleepGuard);
  syncSleepGuard();

  const hostApi = createHostApi({ config, sessions, agents, env, log: log.child('host'), appVersion: APP_VERSION, startedAt, features: opts.hostFeatures });
  const hub = new Hub({ dir, log: log.child('hub'), local: () => ({ id: config.machineId, name: os.hostname(), port, token: config.hostToken }) });

  let tsServer: http.Server | undefined;
  let tsAddress: string | undefined;
  let shuttingDown = false;
  let daemon: Daemon;

  const previewGrants = new PreviewGrants(dir);
  const previewServer = new PreviewServer({
    grants: previewGrants,
    upstream: (id) => {
      const link = hub.link(id);
      return { baseUrl: link.baseUrl, token: link.record.token, name: link.record.name };
    },
    uiOrigins: () => [...allowedOrigins()],
    log: log.child('preview'),
  });
  const hubApi = createHubApi({
    dir,
    config,
    hub,
    previews: { grants: previewGrants, server: previewServer },
    log: log.child('api'),
    port: () => port,
    tailscaleListening: () => !!tsServer,
    rotateHostToken: () => {
      // Saved before it is used: a token that could not be written must not replace the one
      // in use (this hub's own link would keep the old one, and so would the next start).
      const hostToken = newToken();
      try {
        saveConfig(dir, { ...config, hostToken });
      } catch (err) {
        // Not a fault of the service: someone is editing the file. Said as it is.
        if (err instanceof ConfigUnreadableError) throw new HttpError(409, err.message, 'config-unreadable');
        throw err;
      }
      config.hostToken = hostToken;
      // Sockets opened with the old token (other hubs, and this hub's own link) are closed;
      // 4401 is not terminal for the UI, so local viewers reattach with the new token.
      hostApi.disconnectAll(4401, 'Host token rotated');
      hub.reconnect(config.machineId);
      log.info('host token rotated; remote hubs must be paired again');
      return config.hostToken;
    },
    shutdown: () => void daemon.close().then(() => process.exit(0)),
  });

  const webDir = findWebDir(opts.webDir);
  // The cookie 0.8 and earlier signed the page in with: deleted wherever the page loads, since a
  // browser sends a cookie for 127.0.0.1 to every port of it (see /auth/login).
  const deleteOldCookie = () => `asterism_ui_${port}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  const allowedHosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const allowedOrigins = () =>
    new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, ...(opts.dev ? ['http://localhost:5173', 'http://127.0.0.1:5173'] : [])]);

  // ------------------------------------------------------------------ auth helpers

  const hostTokenOk = (req: IncomingMessage) => safeEqual(bearerToken(req), config.hostToken);
  // The page sends the UI token itself (signin.ts in the page): a header, or a WebSocket subprotocol.
  const uiOk = (req: IncomingMessage) => safeEqual(bearerToken(req), config.uiToken) || safeEqual(socketToken(req), config.uiToken);
  const carriesToken = (req: IncomingMessage) => bearerToken(req) !== undefined || socketToken(req) !== undefined;
  // A page of another site has no token to send; its Origin refuses it all the same.
  const originOk = (req: IncomingMessage) => !req.headers.origin || allowedOrigins().has(req.headers.origin);
  // Rejecting foreign Host headers defeats DNS-rebinding pages that resolve to 127.0.0.1.
  const hostHeaderOk = (req: IncomingMessage) => allowedHosts().has((req.headers.host ?? '').toLowerCase());

  const remoteIdentityOk = async (address: string | undefined): Promise<CallerIdentity> => (opts.testIdentity ? opts.testIdentity(address) : callerIdentity(address, config.tailscale));
  // Tailscale says which device calls and whose it is, not which account of this computer.
  const SAME_MACHINE_REFUSED = 'The request comes from this same computer, and Tailscale cannot tell which of its accounts sent it';

  // ------------------------------------------------------------------ handlers

  function sendHtml(res: ServerResponse, status: number, title: string, body: string): void {
    const html = `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:15px system-ui;background:#0b0f19;color:#e6e9f2;padding:48px"><h2>${title}</h2><p>${body}</p>`;
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL, extraHeaders: Record<string, string> = {}): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, new HttpError(405, 'Method not allowed'));
    if (!webDir) return sendHtml(res, 503, 'UI not built', 'Run <code>npm run build</code> (or <code>npm run dev:web</code> for development).');
    let rel: string;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      return sendError(res, new HttpError(400, 'Bad path'));
    }
    if (rel.includes('\0')) return sendError(res, new HttpError(400, 'Bad path'));
    let file = path.resolve(webDir, '.' + (rel.endsWith('/') ? rel + 'index.html' : rel));
    if (file !== webDir && !file.startsWith(webDir + path.sep)) return sendError(res, new HttpError(403, 'Forbidden'));
    let stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      if (path.extname(rel)) return sendError(res, new HttpError(404, 'Not found'));
      file = path.join(webDir, 'index.html'); // client-side route
      stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) return sendError(res, new HttpError(404, 'Not found'));
    }
    const ext = path.extname(file).toLowerCase();
    const headers: Record<string, string | number> = {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'content-length': stat.size,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    };
    if (ext === '.html') {
      headers['content-security-policy'] =
        `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; ` +
        `connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}; worker-src 'self' blob:; ` +
        // Previews are framed from their own site (see previews.ts); nothing else is.
        `frame-src 'self'${previewServer.port ? ` http://*.localhost:${previewServer.port}` : ''}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
      headers['x-frame-options'] = 'DENY';
      headers['set-cookie'] = deleteOldCookie();
    }
    res.writeHead(200, { ...headers, ...extraHeaders });
    if (req.method === 'HEAD') return void res.end();
    // pipeline: a read error (file replaced during an update) or an aborted download closes both
    // ends instead of throwing or keeping the file open.
    pipeline(fs.createReadStream(file), res, () => undefined);
  }

  /** undefined for a request target new URL() rejects ("//"): answered 400, as an upgrade is. */
  function targetOf(req: IncomingMessage, base: string): URL | undefined {
    try {
      return new URL(req.url ?? '/', base);
    } catch {
      return undefined;
    }
  }

  async function loopbackRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!hostHeaderOk(req)) return sendError(res, new HttpError(421, 'Unexpected Host header'));
    const url = targetOf(req, `http://127.0.0.1:${port}`);
    if (!url) return sendError(res, new HttpError(400, 'Bad request'));
    const p = url.pathname;
    if (p === '/healthz') {
      // With a challenge, the proof that this is the service of the account whose programs ask
      // (ownService.ts). Only here: the listener other machines reach never makes one.
      const challenge = url.searchParams.get('challenge');
      const proof = challenge === null ? undefined : serviceProof(config.uiToken, challenge);
      return sendJson(res, 200, { app: APP_ID, version: APP_VERSION, pid: process.pid, ...(proof ? { proof } : {}) });
    }
    if (p === '/auth/login') {
      if (!safeEqual(url.searchParams.get('token') ?? undefined, config.uiToken)) {
        return sendHtml(res, 401, 'Sign-in link not valid', 'Open Asterism from the desktop app, or run <code>asterism open</code>.');
      }
      // The page itself, which keeps the token in its own storage and sends it with each request
      // (signin.ts in the page), then shows "next". No cookie: a browser sends a cookie for
      // 127.0.0.1 to every port of it, so to any other program that listens there.
      return serveStatic(req, res, new URL('/', url), { 'cache-control': 'no-store' });
    }
    if (p.startsWith('/host/v1/')) {
      if (!hostTokenOk(req)) return sendError(res, new HttpError(401, 'Missing or invalid host token'));
      if (!(await hostApi.router.dispatch(req, res, url))) sendError(res, new HttpError(404, 'Not found'));
      return;
    }
    if (p.startsWith('/api/')) {
      if (opts.observeApi) {
        const credential = carriesToken(req);
        res.on('finish', () => opts.observeApi!({ method: req.method ?? '', path: p, search: url.search, origin: req.headers.origin ?? null, credential, status: res.statusCode }));
      }
      if (!uiOk(req)) return sendError(res, new HttpError(401, 'Not signed in', 'signed-out'));
      if (req.method !== 'GET' && req.method !== 'HEAD' && !originOk(req)) return sendError(res, new HttpError(403, 'Cross-origin request refused'));
      if (!(await hubApi.router.dispatch(req, res, url))) sendError(res, new HttpError(404, 'Not found'));
      return;
    }
    serveStatic(req, res, url);
  }

  /** Upgrade handlers run outside wrap(): a throw there would be an uncaught exception. */
  function guardedUpgrade(handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void) {
    return (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on('error', () => socket.destroy());
      try {
        handler(req, socket, head);
      } catch {
        // A request target new URL() rejects ("//"), a malformed %-escape, ...
        if (!socket.destroyed) rejectUpgrade(socket, 400, 'Bad request');
      }
    };
  }

  function loopbackUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!hostHeaderOk(req)) return rejectUpgrade(socket, 403, 'Unexpected Host header');
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    if (url.pathname.startsWith('/host/v1/')) {
      if (!hostTokenOk(req)) return rejectUpgrade(socket, 401, 'Missing or invalid host token');
      if (!hostApi.handleUpgrade(req, socket, head, url)) rejectUpgrade(socket, 404, 'Not found');
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      const observe = (status: number) =>
        opts.observeApi?.({ method: 'WS', path: url.pathname, search: url.search, origin: req.headers.origin ?? null, credential: carriesToken(req), status });
      if (!uiOk(req)) return observe(401), rejectUpgrade(socket, 401, 'Not signed in');
      if (!originOk(req)) return observe(403), rejectUpgrade(socket, 403, 'Cross-origin WebSocket refused');
      observe(101);
      if (!hubApi.handleUpgrade(req, socket, head, url)) rejectUpgrade(socket, 404, 'Not found');
      return;
    }
    rejectUpgrade(socket, 404, 'Not found');
  }

  // Hubs and `asterism join` are programs, and send no Origin; a browser sends one with every
  // POST and every WebSocket. A page open on one of the owner's own devices passes the
  // identity check (it is that device calling), so without this a page that points a name of
  // its own at this address could ask for the host token and read the answer.
  const fromWebPage = (req: IncomingMessage) => req.headers.origin !== undefined;
  const WEB_PAGE_REFUSED = 'Requests from a web page are not accepted here';

  /** The listener other machines reach over Tailscale: host API only, never the UI. */
  async function remoteRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const identity = await remoteIdentityOk(req.socket.remoteAddress);
    if (!identity.ok) {
      log.warn('remote request refused', { from: req.socket.remoteAddress, reason: identity.reason });
      return sendError(res, new HttpError(403, identity.reason ?? 'Forbidden'));
    }
    if (fromWebPage(req)) {
      log.warn('remote request from a web page refused', { from: req.socket.remoteAddress });
      return sendError(res, new HttpError(403, WEB_PAGE_REFUSED));
    }
    const url = targetOf(req, 'http://remote');
    if (!url) return sendError(res, new HttpError(400, 'Bad request'));
    if (url.pathname === '/healthz') return sendJson(res, 200, { app: APP_ID, version: APP_VERSION });
    if (url.pathname === '/access/v1') {
      // A hub on one of your own devices wants to manage this machine. Its Tailscale identity
      // (checked above) is the credential, so it gets the host token; never with checks off.
      if (req.method !== 'POST') return sendError(res, new HttpError(405, 'Method not allowed'));
      if (config.tailscale.identityCheck === 'off') {
        return sendError(res, new HttpError(403, 'This machine does not check Tailscale identities (tailscale.identityCheck is "off"), so it cannot be added by name; use its pairing code instead', 'access-disabled'));
      }
      if (identity.sameMachine) {
        log.warn('access refused to a caller on this computer', { from: req.socket.remoteAddress });
        return sendError(res, new HttpError(403, `${SAME_MACHINE_REFUSED}: add this machine with its pairing code instead`, 'same-machine'));
      }
      log.info('access granted to a hub', { from: req.socket.remoteAddress });
      const grant: AccessGrant = { machineId: config.machineId, port, token: config.hostToken };
      return sendJson(res, 200, grant);
    }
    if (url.pathname === '/hub/v1/join') {
      // No token here: the caller is identified by Tailscale (checked above), which is why
      // joining needs identity checks on. The hub then connects back to that same address.
      if (req.method !== 'POST') return sendError(res, new HttpError(405, 'Method not allowed'));
      if (config.tailscale.identityCheck === 'off') {
        return sendError(res, new HttpError(403, 'This PC does not check Tailscale identities (tailscale.identityCheck is "off"), so it does not accept joins; add the machine with its pairing code instead', 'join-disabled'));
      }
      if (identity.sameMachine) {
        log.warn('join refused to a caller on this computer', { from: req.socket.remoteAddress });
        return sendError(res, new HttpError(403, `${SAME_MACHINE_REFUSED}: add that Asterism here with its pairing code instead (Add machine, Pairing code)`, 'same-machine'));
      }
      try {
        const machine = await hub.join((req.socket.remoteAddress ?? '').replace(/^::ffff:/, ''), await readJsonBody<JoinRequest>(req, 16 * 1024));
        return sendJson(res, 200, machine);
      } catch (err) {
        if (err instanceof HttpError) return sendError(res, err); // the caller's problem, answered, not logged as a failure
        throw err;
      }
    }
    if (!url.pathname.startsWith('/host/v1/')) return sendError(res, new HttpError(404, 'Not found'));
    if (!hostTokenOk(req)) {
      log.warn('remote request with bad token', { from: req.socket.remoteAddress });
      return sendError(res, new HttpError(401, 'Missing or invalid host token'));
    }
    if (!(await hostApi.router.dispatch(req, res, url))) sendError(res, new HttpError(404, 'Not found'));
  }

  function remoteUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    void remoteIdentityOk(req.socket.remoteAddress)
      .then((identity) => {
        if (socket.destroyed) return;
        if (!identity.ok) {
          log.warn('remote websocket refused', { from: req.socket.remoteAddress, reason: identity.reason });
          return rejectUpgrade(socket, 403, identity.reason ?? 'Forbidden');
        }
        if (fromWebPage(req)) {
          log.warn('remote websocket from a web page refused', { from: req.socket.remoteAddress });
          return rejectUpgrade(socket, 403, WEB_PAGE_REFUSED);
        }
        const url = new URL(req.url ?? '/', 'http://remote');
        if (!url.pathname.startsWith('/host/v1/')) return rejectUpgrade(socket, 404, 'Not found');
        if (!hostTokenOk(req)) return rejectUpgrade(socket, 401, 'Missing or invalid host token');
        if (!hostApi.handleUpgrade(req, socket, head, url)) rejectUpgrade(socket, 404, 'Not found');
      })
      .catch(() => {
        if (!socket.destroyed) rejectUpgrade(socket, 400, 'Bad request');
      });
  }

  const wrap = (fn: (req: IncomingMessage, res: ServerResponse) => Promise<void>) => (req: IncomingMessage, res: ServerResponse) =>
    void fn(req, res).catch((err: unknown) => {
      // Path only: the query string can carry the sign-in token.
      log.error('request failed', { path: (req.url ?? '').split('?')[0], error: String(err) });
      sendError(res, err);
    });

  // ------------------------------------------------------------------ listeners

  const loopback = http.createServer(wrap(loopbackRequest));
  loopback.on('upgrade', guardedUpgrade(loopbackUpgrade));
  loopback.on('clientError', (_err, socket) => socket.destroy());
  try {
    port = await listen(loopback, port, '127.0.0.1');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      sessions.removeAllListeners();
      hostApi.close();
      // "Already running" only for the service of this data folder: one that proves it has its token (ownService.ts).
      const found = await whoIsOnPort(port, config.uiToken, { timeoutMs: 2_000 });
      if (found === 'ours') throw new AlreadyRunningError(`Asterism is already running on port ${port}`);
      if (found === 'other-asterism') {
        throw new Error(`Port ${port} is used by an Asterism that is not the one of ${dir} (another account's on this computer, or one older than 0.9.0); stop that one, or change "port" in ${path.join(dir, 'config.json')}`);
      }
      throw new Error(`Port ${port} is used by another program; change "port" in ${path.join(dir, 'config.json')}`);
    }
    throw err;
  }

  hub.start();
  // Never fatal: a busy port only makes previews unavailable (retried in the background).
  await previewServer.start(config.previewPort ?? (opts.port === 0 ? 0 : port + 1));

  async function syncTailscaleListener(): Promise<void> {
    if (shuttingDown) return;
    const wanted = (opts.tailscale ?? config.bindTailscale) ? localTailscaleAddresses().ipv4 : undefined;
    if (wanted === tsAddress) return;
    if (tsServer) {
      await closeServer(tsServer);
      log.info('stopped listening on previous Tailscale address', { address: tsAddress });
      tsServer = undefined;
      tsAddress = undefined;
    }
    if (!wanted) return;
    const server = http.createServer(wrap(remoteRequest));
    server.on('upgrade', guardedUpgrade(remoteUpgrade));
    server.on('clientError', (_err, socket) => socket.destroy());
    try {
      await listen(server, port, wanted);
      tsServer = server;
      tsAddress = wanted;
      log.info('listening for remote hubs on Tailscale', { address: wanted, port });
    } catch (err) {
      log.warn('could not listen on the Tailscale address; will retry', { address: wanted, error: String(err) });
    }
  }
  await syncTailscaleListener();
  const tsTimer = setInterval(() => void syncTailscaleListener(), 15_000);
  tsTimer.unref();

  let testRemote: http.Server | undefined;
  let remoteListenerPort: number | undefined;
  if (opts.remoteListenerOnLoopback) {
    testRemote = http.createServer(wrap(remoteRequest));
    testRemote.on('upgrade', guardedUpgrade(remoteUpgrade));
    remoteListenerPort = await listen(testRemote, 0, '127.0.0.1');
  }

  if (opts.descriptor) {
    writeJsonAtomic(path.join(dir, 'daemon.json'), {
      pid: process.pid,
      port,
      node: process.execPath,
      entry: opts.descriptor.entry,
      args: opts.descriptor.args,
      cwd: process.cwd(),
      version: APP_VERSION,
      startedAt: new Date(startedAt).toISOString(),
    });
  }

  log.info('daemon started', { version: APP_VERSION, port, pid: process.pid, webDir: webDir ?? null, dir });

  daemon = {
    get port() {
      return port;
    },
    dir,
    config,
    hub,
    sessions,
    log,
    remoteListenerPort,
    get previewPort() {
      return previewServer.port;
    },
    previewStreams: () => previewServer.activeStreams,
    loginUrl: (next = '/') => `http://127.0.0.1:${port}/auth/login?token=${encodeURIComponent(config.uiToken)}&next=${encodeURIComponent(next)}`,
    async close() {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(tsTimer);
      log.info('daemon stopping');
      hub.stop();
      hubApi.close();
      hostApi.close();
      await sessions.shutdown();
      sleepGuard.stop();
      await Promise.all([closeServer(loopback), tsServer ? closeServer(tsServer) : undefined, testRemote ? closeServer(testRemote) : undefined, previewServer.close()]);
      log.info('daemon stopped');
    },
  };
  return daemon;
}
