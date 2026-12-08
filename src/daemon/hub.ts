import { EventEmitter } from 'node:events';
import path from 'node:path';
import { WebSocket } from 'ws';
import {
  DEFAULT_PORT,
  PROTOCOL_VERSION,
  decodePairingCode,
  type AccessGrant,
  type AddMachineRequest,
  type JoinRequest,
  type HostEvent,
  type HostInfo,
  type HubState,
  type MachineStatus,
  type MachineView,
  type SessionInfo,
  type UpdateMachineRequest,
} from '../shared/protocol.ts';
import { SavedList } from './savedList.ts';
import { HttpError, errorMessageOf } from './http.ts';
import type { Logger } from './logger.ts';
import { isSessionInfo, readHostInfo } from './machineData.ts';

export interface MachineRecord {
  id: string;
  name: string;
  host: string;
  port: number;
  token: string;
  addedAt: number;
  isLocal: boolean;
}

/** A machine answers a question within this, or counts as unreachable. */
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * A request that changes something is given longer, because the machine may need it and the
 * request is not one to send twice: before a launch it reads the account's environment (up to
 * 15 s on Windows), and it waits for a program to close before it ends its processes (up to
 * 8 s). `asterism mcp` gives a tool call 30 s.
 */
const CHANGE_TIMEOUT_MS = 25_000;
const PING_EVERY_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;
// A machine is another computer: what it sends is read up to a length, never as much as it likes.
/** An answer to a request: JSON, or a session's transcript. */
const MAX_ANSWER_BYTES = 64 * 1024 * 1024;
/** An error answer: a line of JSON. */
const MAX_ERROR_ANSWER_BYTES = 64 * 1024;
/** One event: the first lists every session the machine has. */
const MAX_EVENT_BYTES = 16 * 1024 * 1024;
const unreadableInfo = (who: string) => `${who} sent a description of itself that this version of Asterism cannot read`;

function hostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function validateHost(host: unknown): string {
  const h = typeof host === 'string' ? host.trim() : '';
  // Hostnames, MagicDNS names, IPv4 and IPv6 literals only: nothing that could smuggle a path.
  const invalid = () => new HttpError(400, 'Enter a valid host name or Tailscale IP address', 'bad-host');
  if (!h || h.length > 253 || !/^[a-z0-9.\-:[\]_]+$/i.test(h)) throw invalid();
  const bare = h.replace(/^\[(.*)\]$/, '$1');
  // The characters are fine; the URL parser decides the rest ("1.2.3.4.5", "a:b", "[x").
  try {
    new URL(`ws://${hostForUrl(bare)}:1/`);
  } catch {
    throw invalid();
  }
  return bare;
}

function validateToken(token: unknown): string {
  const t = typeof token === 'string' ? token.trim() : '';
  if (!t) throw new HttpError(400, 'The access token is required', 'bad-token');
  // It travels in an HTTP header, so printable ASCII only: a pasted zero-width space would break every request.
  if (!/^[\x21-\x7e]+$/.test(t)) throw new HttpError(400, 'The access token contains characters a token cannot have; copy it again', 'bad-token');
  return t;
}

/**
 * Is it one of the events a host sends? Only its outline: what `info` and a session hold is
 * read where it is used (MachineLink.onEvent), after the protocol version has been looked at.
 */
function isHostEvent(value: unknown): value is HostEvent {
  const e = value as Record<string, unknown> | null;
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';
  if (!isObject(e)) return false;
  switch (e.type) {
    case 'hello':
      return isObject(e.info);
    case 'info':
      return isObject(e.info);
    case 'session':
      return isObject(e.session);
    case 'session-removed':
      return typeof e.id === 'string';
    default:
      return false;
  }
}

/** A machine's name as lists and logs show it: one line of at most 60 characters, no control characters. */
function machineName(name: unknown): string {
  return typeof name === 'string' ? name.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 60) : '';
}

function validatePort(port: unknown): number {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new HttpError(400, 'Port must be between 1 and 65535', 'bad-port');
  return p;
}

/**
 * The hub's live connection to one machine's daemon: an events WebSocket (status,
 * sessions, latency) plus authenticated HTTP requests and attach sockets on demand.
 */
export class MachineLink extends EventEmitter<{ changed: []; unreadable: [what: string] }> {
  record: MachineRecord;
  status: MachineStatus = 'connecting';
  error?: string;
  latencyMs?: number;
  lastSeen?: number;
  info?: HostInfo;
  readonly sessions = new Map<string, SessionInfo>();

  private ws?: WebSocket;
  private retryTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  private pingSentAt = 0;
  private awaitingPong = false;
  private attempt = 0;
  private stopped = true;
  /** Said once for each connection: a machine that keeps sending what cannot be read fills no log. */
  private unreadableSaid = false;

  constructor(record: MachineRecord) {
    super();
    this.record = record;
  }

  get baseUrl(): string {
    return `http://${hostForUrl(this.record.host)}:${this.record.port}`;
  }

  view(): MachineView {
    return {
      id: this.record.id,
      name: this.record.name,
      host: this.record.host,
      port: this.record.port,
      isLocal: this.record.isLocal,
      status: this.status,
      error: this.error,
      latencyMs: this.latencyMs,
      lastSeen: this.lastSeen,
      addedAt: this.record.addedAt,
      info: this.info,
      sessions: [...this.sessions.values()].sort((a, b) => a.createdAt - b.createdAt),
    };
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.stopPing();
    const ws = this.ws;
    this.ws = undefined;
    ws?.terminate();
  }

  reconnectNow(): void {
    this.attempt = 0;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const ws = this.ws;
    this.ws = undefined;
    ws?.terminate();
    this.stopPing();
    if (!this.stopped) this.connect();
  }

  private setStatus(status: MachineStatus, error?: string): void {
    if (this.status === status && this.error === error) return;
    this.status = status;
    this.error = error;
    this.emit('changed');
  }

  private connect(): void {
    if (this.stopped) return;
    if (this.status !== 'online') this.setStatus('connecting', this.error);
    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://${hostForUrl(this.record.host)}:${this.record.port}/host/v1/events`, {
        headers: { authorization: `Bearer ${this.record.token}` },
        handshakeTimeout: 8_000,
        perMessageDeflate: false,
        maxPayload: MAX_EVENT_BYTES,
      });
    } catch (err) {
      // A saved host or token that cannot form a request (input is validated, older records may not be).
      this.setStatus('error', `Cannot connect: ${(err as Error).message}`);
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    this.unreadableSaid = false;
    let failure: { status: MachineStatus; error: string } | undefined;

    ws.on('unexpected-response', (_req, res) => {
      errorMessageOf(res, `HTTP ${res.statusCode}`, (message) => {
        const auth = res.statusCode === 401 || res.statusCode === 403;
        failure = { status: auth ? 'unauthorized' : 'error', error: message };
        ws.terminate();
      });
    });
    ws.on('open', () => {
      this.lastSeen = Date.now();
      this.startPing(ws);
    });
    ws.on('message', (raw) => {
      if (this.ws !== ws) return;
      let event: HostEvent;
      try {
        event = JSON.parse(raw.toString()) as HostEvent;
      } catch {
        return;
      }
      if (!isHostEvent(event)) return;
      this.lastSeen = Date.now();
      // A hello this hub cannot work with ends the connection, and says why until the next try.
      const refused = this.onEvent(event);
      if (!refused) return;
      failure = refused;
      this.setStatus(refused.status, refused.error);
      ws.close();
    });
    ws.on('pong', () => {
      this.awaitingPong = false;
      this.lastSeen = Date.now();
      const latency = Date.now() - this.pingSentAt;
      if (this.latencyMs === undefined || Math.abs(latency - this.latencyMs) >= 3) {
        this.latencyMs = latency;
        this.emit('changed');
      }
    });
    ws.on('error', (err) => {
      failure ??= { status: 'offline', error: describeNetworkError(err) };
    });
    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.stopPing();
      const f = failure ?? { status: 'offline' as MachineStatus, error: 'Connection closed' };
      this.setStatus(f.status, f.error);
      this.scheduleRetry();
    });
  }

  /** Takes in one event. Returns why the connection cannot go on, when it cannot. */
  private onEvent(event: HostEvent): { status: MachineStatus; error: string } | undefined {
    switch (event.type) {
      case 'hello': {
        // The version first: what a later protocol says about itself may well be unreadable here.
        if (event.info.protocolVersion !== PROTOCOL_VERSION) {
          this.info = readHostInfo(event.info);
          return { status: 'incompatible', error: `Protocol ${String(event.info.protocolVersion)} is not supported (expected ${PROTOCOL_VERSION}); update Asterism on both machines` };
        }
        const info = readHostInfo(event.info);
        if (!info || !Array.isArray(event.sessions)) return { status: 'error', error: unreadableInfo('It') };
        const sessions = event.sessions.filter(isSessionInfo);
        if (sessions.length < event.sessions.length) this.unreadable(`${event.sessions.length - sessions.length} of its ${event.sessions.length} sessions`);
        this.attempt = 0;
        this.info = info;
        this.sessions.clear();
        for (const s of sessions) this.sessions.set(s.id, s);
        this.status = 'online';
        this.error = undefined;
        this.emit('changed');
        return undefined;
      }
      case 'info': {
        const info = readHostInfo(event.info);
        if (!info) return void this.unreadable('a description of itself');
        this.info = info;
        this.emit('changed');
        return undefined;
      }
      case 'session':
        if (!isSessionInfo(event.session)) return void this.unreadable('a session');
        this.sessions.set(event.session.id, event.session);
        this.emit('changed');
        return undefined;
      case 'session-removed':
        this.sessions.delete(event.id);
        this.emit('changed');
        return undefined;
    }
  }

  /** Something the machine sent was left out because it cannot be read (see machineData.ts). */
  private unreadable(what: string): void {
    if (this.unreadableSaid) return;
    this.unreadableSaid = true;
    this.emit('unreadable', what);
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    const base = this.status === 'unauthorized' || this.status === 'incompatible' ? MAX_BACKOFF_MS : Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** this.attempt);
    this.attempt++;
    const delay = base * (0.8 + Math.random() * 0.4);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  private startPing(ws: WebSocket): void {
    this.stopPing();
    this.awaitingPong = false;
    const ping = () => {
      if (this.awaitingPong) {
        // No answer to the previous ping: the link is dead even if TCP has not noticed.
        ws.terminate();
        return;
      }
      this.awaitingPong = true;
      this.pingSentAt = Date.now();
      ws.ping();
    };
    ping();
    this.pingTimer = setInterval(ping, PING_EVERY_MS);
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }

  // ------------------------------------------------------------------ requests

  async request<T>(method: string, pathAndQuery: string, body?: unknown): Promise<T> {
    const res = await this.fetchRaw(method, pathAndQuery, body);
    if (res.status === 204) return undefined as T;
    const text = await answerOf(res, this.record.name);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new HttpError(502, `${this.record.name} sent an answer that is not JSON`, 'machine-answer');
    }
  }

  /** A request whose answer is a session: checked, like the sessions its events bring. */
  async requestSession(method: string, pathAndQuery: string, body?: unknown): Promise<SessionInfo> {
    const session = await this.request<unknown>(method, pathAndQuery, body);
    if (!isSessionInfo(session)) throw new HttpError(502, `${this.record.name} sent a session that this version of Asterism cannot read`, 'machine-answer');
    return session;
  }

  async requestText(pathAndQuery: string): Promise<string> {
    return answerOf(await this.fetchRaw('GET', pathAndQuery), this.record.name);
  }

  private async fetchRaw(method: string, pathAndQuery: string, body?: unknown): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/host/v1${pathAndQuery}`, {
        method,
        headers: {
          authorization: `Bearer ${this.record.token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(method === 'GET' ? REQUEST_TIMEOUT_MS : CHANGE_TIMEOUT_MS),
        // The token goes to the machine it is for, and its answer comes from there: never from
        // wherever that machine says to ask instead.
        redirect: 'error',
      });
    } catch (err) {
      throw new HttpError(502, `${this.record.name} is unreachable: ${describeNetworkError(err)}`, 'machine-unreachable');
    }
    if (!res.ok) {
      let message = `${this.record.name} answered HTTP ${res.status}`;
      let code: string | undefined;
      try {
        const data = JSON.parse(await answerOf(res, this.record.name, MAX_ERROR_ANSWER_BYTES)) as { error?: unknown; code?: unknown } | null;
        if (typeof data?.error === 'string' && data.error) message = data.error;
        if (typeof data?.code === 'string') code = data.code;
      } catch {
        // not JSON, or not an error answer: the status says enough
      }
      throw new HttpError(res.status === 401 || res.status === 403 ? 502 : res.status, message, code ?? (res.status === 401 ? 'machine-unauthorized' : undefined));
    }
    return res;
  }

  /** A session as a request has just returned it: known here at once, before its event arrives. */
  remember(session: SessionInfo): void {
    this.sessions.set(session.id, session);
    this.emit('changed');
  }

  /** A session a request has just deleted. */
  forget(sessionId: string): void {
    if (this.sessions.delete(sessionId)) this.emit('changed');
  }

  openAttach(sessionId: string, search: string): WebSocket {
    return new WebSocket(`ws://${hostForUrl(this.record.host)}:${this.record.port}/host/v1/sessions/${encodeURIComponent(sessionId)}/attach${search}`, {
      headers: { authorization: `Bearer ${this.record.token}` },
      handshakeTimeout: 8_000,
      perMessageDeflate: false,
    });
  }
}

/** The text of a machine's answer, read up to a length: past it, this is not the answer that was asked for. */
async function answerOf(res: Response, from: string, limit = MAX_ANSWER_BYTES): Promise<string> {
  const tooLong = new HttpError(502, `${from} sent an answer too long to be one`, 'machine-answer');
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (Number(res.headers.get('content-length')) > limit) throw tooLong;
    for (;;) {
      const part = await reader?.read();
      if (!part || part.done) break;
      size += part.value.byteLength;
      if (size > limit) throw tooLong;
      chunks.push(part.value);
    }
  } catch (err) {
    // Not read to its end: the connection is given up, with whatever was still to come.
    void reader?.cancel().catch(() => undefined);
    if (err === tooLong) throw err;
    throw new HttpError(502, `${from} is unreachable: ${describeNetworkError(err)}`, 'machine-unreachable');
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Asks the Asterism at host:port for its host token (POST /access/v1 on its Tailscale listener). */
async function requestAccess(host: string, port: number): Promise<string> {
  let res: Response;
  try {
    // No redirects: the token that comes back is used for this address, so it must come from it.
    res = await fetch(`http://${hostForUrl(host)}:${port}/access/v1`, { method: 'POST', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: 'error' });
  } catch (err) {
    throw new HttpError(400, `Cannot reach ${host}:${port} (${describeNetworkError(err)}). Is Asterism installed and running there, on your Tailscale network?`, 'machine-unreachable');
  }
  let body: (Partial<Record<keyof AccessGrant, unknown>> & { error?: unknown }) | null | undefined;
  try {
    body = JSON.parse(await answerOf(res, host, MAX_ERROR_ANSWER_BYTES)) as typeof body;
  } catch {
    // no answer that can be read: the status says what there is to say
  }
  if (res.status === 404) throw new HttpError(400, `${host} runs an older version (Agent Control Center); install the current Asterism there`, 'incompatible');
  if (!res.ok) throw new HttpError(400, typeof body?.error === 'string' && body.error ? body.error : `${host} answered HTTP ${res.status}`, res.status === 403 ? 'machine-unauthorized' : undefined);
  return validateToken(body?.token);
}

function describeNetworkError(err: unknown): string {
  const e = err as { cause?: { code?: string; message?: string }; code?: string; message?: string; name?: string };
  const code = e?.cause?.code ?? e?.code;
  if (e?.name === 'TimeoutError') return 'timed out';
  // Asterism never redirects, and a redirect is never followed (see fetchRaw).
  if (e?.cause?.message === 'unexpected redirect') return 'it answered with a redirect, which Asterism never does';
  switch (code) {
    case 'ECONNREFUSED':
      return 'connection refused (is Asterism running there?)';
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return 'timed out (is the machine online in Tailscale?)';
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'host name not found';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return 'network unreachable';
    default:
      return e?.message ?? String(err);
  }
}

interface PersistedMachine {
  id: string;
  name: string;
  host: string;
  port: number;
  token: string;
  addedAt: number;
  isLocal?: boolean;
}

/** This computer's own entry (its chosen name), or another machine's with where and how to reach it. */
function usableMachine(m: unknown): m is PersistedMachine {
  if (typeof m !== 'object' || m === null || Array.isArray(m)) return false;
  const r = m as Record<string, unknown>;
  if (r.name !== undefined && typeof r.name !== 'string') return false;
  if (r.isLocal === true) return true;
  return (
    typeof r.id === 'string' &&
    r.id !== '' &&
    typeof r.host === 'string' &&
    r.host !== '' &&
    Number.isInteger(r.port) &&
    typeof r.token === 'string' &&
    r.token !== ''
  );
}

export interface HubOptions {
  dir: string;
  log: Logger;
  local: () => { id: string; name: string; port: number; token: string };
}

/**
 * The registry of machines this computer manages, and their live state.
 * The local machine is always present and reached through 127.0.0.1.
 */
export class Hub extends EventEmitter<{ machine: [MachineView]; removed: [string]; readdressed: [string] }> {
  private readonly links = new Map<string, MachineLink>();
  private readonly store: SavedList;
  private readonly opts: HubOptions;
  private localName?: string;
  /** The list changed but could not be saved (see SavedList): tried again at every change and at the end. */
  private unsaved = false;

  constructor(opts: HubOptions) {
    super();
    this.opts = opts;
    this.store = new SavedList(path.join(opts.dir, 'machines.json'), opts.log);
  }

  get localId(): string {
    return this.opts.local().id;
  }

  start(): void {
    // An entry that cannot be used is dropped, never the whole list: the file is kept as it was.
    const raw = this.store.read();
    const saved = raw.filter(usableMachine);
    const local = this.opts.local();
    this.localName = saved.find((m) => m.isLocal)?.name;
    this.addLink({ id: local.id, name: this.localName ?? local.name, host: '127.0.0.1', port: local.port, token: local.token, addedAt: 0, isLocal: true });
    for (const m of saved) {
      if (m.isLocal || m.id === local.id) continue;
      this.addLink({ ...m, isLocal: false });
    }
    if (saved.length < raw.length) {
      this.store.dropped(raw.length - saved.length, raw.length);
      this.persistQuietly(); // once, so that the next start finds only what it can use
    }
  }

  stop(): void {
    if (this.unsaved) this.persistQuietly();
    for (const link of this.links.values()) link.stop();
  }

  /** Saves where a failure must not stop what called it (the start, the end): it is tried again later. */
  private persistQuietly(): void {
    try {
      this.persist();
    } catch (err) {
      this.unsaved = true;
      this.opts.log.warn('could not save the machine list', { error: String(err) });
    }
  }

  state(): HubState {
    return { machines: [...this.links.values()].map((l) => l.view()), localMachineId: this.localId };
  }

  link(id: string): MachineLink {
    const link = this.links.get(id);
    if (!link) throw new HttpError(404, 'Machine not found', 'machine-not-found');
    return link;
  }

  async add(req: AddMachineRequest): Promise<MachineView> {
    let name = machineName(req.name);
    let host: string;
    let port: number;
    let token: string;
    if (req.pairingCode) {
      let p;
      try {
        p = decodePairingCode(req.pairingCode);
      } catch (err) {
        throw new HttpError(400, (err as Error).message, 'bad-pairing-code');
      }
      host = validateHost(p.host);
      port = validatePort(p.port);
      token = validateToken(p.token);
      name ||= machineName(p.name);
    } else {
      host = validateHost(req.host);
      port = validatePort(req.port ?? DEFAULT_PORT);
      // Just a name: that machine hands its token over once Tailscale has vouched for this hub.
      token = typeof req.token === 'string' && req.token.trim() ? validateToken(req.token) : await requestAccess(host, port);
    }
    const byName = !req.pairingCode && !(typeof req.token === 'string' && req.token.trim());

    const info = await this.probe(host, port, token);
    const existing = this.links.get(info.machineId);
    if (existing?.record.isLocal) throw new HttpError(400, 'This is this computer; it is always in the list', 'local-machine');
    if (existing && byName) {
      // Adding by name again (reinstalled there, new token) refreshes the entry.
      this.readdress(existing, { host, port, token });
      this.persist();
      this.emit('machine', existing.view());
      return existing.view();
    }
    if (existing) throw new HttpError(409, `This machine is already in the list as "${existing.record.name}"`, 'duplicate');

    const record: MachineRecord = { id: info.machineId, name: name || machineName(info.hostname) || host, host, port, token, addedAt: Date.now(), isLocal: false };
    const link = this.addLink(record);
    this.persist();
    this.opts.log.info('machine added', { id: record.id, host, port });
    return link.view();
  }

  /**
   * A machine asked to be managed by this hub (`asterism join`). `host` is the address the
   * request came from, already vouched for by Tailscale; the hub connects back to it with the
   * token the machine sent. A machine that joins again (reinstalled, new token) is updated.
   */
  async join(host: string, req: JoinRequest): Promise<MachineView> {
    const h = validateHost(host);
    const port = validatePort(req?.port);
    const token = validateToken(req?.token);
    const info = await this.probe(h, port, token);
    const existing = this.links.get(info.machineId);
    if (existing?.record.isLocal) throw new HttpError(400, 'This computer cannot join itself', 'local-machine');
    if (existing) {
      this.readdress(existing, { host: h, port, token });
      this.persist();
      this.emit('machine', existing.view());
      this.opts.log.info('machine joined again', { id: info.machineId, host: h, port });
      return existing.view();
    }
    const name = machineName(req?.name) || machineName(info.hostname) || h;
    const link = this.addLink({ id: info.machineId, name, host: h, port, token, addedAt: Date.now(), isLocal: false });
    this.persist();
    this.opts.log.info('machine joined', { id: info.machineId, host: h, port });
    return link.view();
  }

  /** Checks that host:port answers as a compatible Asterism host that accepts this token. */
  private async probe(host: string, port: number, token: string): Promise<HostInfo> {
    const probe = new MachineLink({ id: 'probe', name: host, host, port, token, addedAt: Date.now(), isLocal: false });
    let raw: { protocolVersion?: unknown; appVersion?: unknown } | null;
    try {
      raw = await probe.request<typeof raw>('GET', '/info');
    } catch (err) {
      const e = err as HttpError;
      if (e.code === 'machine-unauthorized' || /token|unauthori|forbidden|tailscale/i.test(e.message)) {
        throw new HttpError(400, `${host} rejected the connection: ${e.message}`, 'machine-unauthorized');
      }
      throw new HttpError(400, e.message, e.code);
    }
    // The version first, as for a hello: what a later protocol says about itself may be unreadable here.
    if (raw?.protocolVersion !== PROTOCOL_VERSION) throw new HttpError(400, `${host} runs an incompatible version (${typeof raw?.appVersion === 'string' ? raw.appVersion : 'it does not say which'})`, 'incompatible');
    const info = readHostInfo(raw);
    if (!info) throw new HttpError(400, unreadableInfo(host), 'machine-answer');
    return info;
  }

  update(id: string, patch: UpdateMachineRequest): MachineView {
    const link = this.link(id);
    const name = typeof patch.name === 'string' ? machineName(patch.name) : undefined;
    if (name !== undefined && !name) throw new HttpError(400, 'Name cannot be empty');
    // Validate everything first, so a refused edit leaves the machine exactly as it was.
    const remote = !link.record.isLocal;
    const host = remote && patch.host !== undefined ? validateHost(patch.host) : undefined;
    const port = remote && patch.port !== undefined ? validatePort(patch.port) : undefined;
    const token = remote && typeof patch.token === 'string' && patch.token.trim() ? validateToken(patch.token) : undefined;
    if (name) link.record.name = name;
    if (!remote) {
      if (name) this.localName = name;
    } else if (host !== undefined || port !== undefined || token !== undefined) {
      this.readdress(link, { host, port, token });
    }
    this.persist();
    this.emit('machine', link.view());
    return link.view();
  }

  /**
   * Where and how a machine is reached, as given again. Its link connects again at once. When
   * something did change, whatever else is still connected the old way (the terminals) is told
   * through 'readdressed'.
   */
  private readdress(link: MachineLink, to: { host?: string; port?: number; token?: string }): void {
    const record = link.record;
    const moved =
      (to.host !== undefined && to.host !== record.host) || (to.port !== undefined && to.port !== record.port) || (to.token !== undefined && to.token !== record.token);
    if (to.host !== undefined) record.host = to.host;
    if (to.port !== undefined) record.port = to.port;
    if (to.token !== undefined) record.token = to.token;
    link.reconnectNow();
    if (moved) this.emit('readdressed', record.id);
  }

  remove(id: string): void {
    const link = this.link(id);
    if (link.record.isLocal) throw new HttpError(400, 'This computer cannot be removed', 'local-machine');
    link.stop();
    this.links.delete(id);
    this.persist();
    this.emit('removed', id);
  }

  reconnect(id: string): MachineView {
    const link = this.link(id);
    if (link.record.isLocal) {
      // The local record mirrors config (port, token); refresh it before reconnecting.
      const local = this.opts.local();
      link.record.port = local.port;
      link.record.token = local.token;
    }
    link.reconnectNow();
    return link.view();
  }

  private addLink(record: MachineRecord): MachineLink {
    const link = new MachineLink(record);
    link.on('unreadable', (what) => this.opts.log.warn('a machine sent something this version cannot read; it was left out', { id: record.id, what }));
    let scheduled = false;
    link.on('changed', () => {
      if (scheduled) return;
      scheduled = true;
      setTimeout(() => {
        scheduled = false;
        if (this.links.get(record.id) === link) this.emit('machine', link.view());
      }, 40);
    });
    this.links.set(record.id, link);
    link.start();
    return link;
  }

  private persist(): void {
    const data: PersistedMachine[] = [...this.links.values()].map((l) =>
      l.record.isLocal
        ? { id: l.record.id, name: this.localName ?? l.record.name, host: '', port: 0, token: '', addedAt: 0, isLocal: true }
        : { id: l.record.id, name: l.record.name, host: l.record.host, port: l.record.port, token: l.record.token, addedAt: l.record.addedAt },
    );
    this.unsaved = !this.store.write(data);
  }
}
