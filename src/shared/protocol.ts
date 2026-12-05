// Wire protocol shared by the daemon (host + hub) and the web UI.
// The host API (/host/v1) is spoken between a hub and every machine's daemon;
// the hub API (/api) is spoken between the UI and the local daemon.

export const APP_ID = 'asterism';
export const APP_NAME = 'Asterism';
export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 7420;

// ---------------------------------------------------------------- agents & hosts

export type AgentKind = 'agent' | 'shell';

export interface AgentInfo {
  id: string;
  name: string;
  vendor?: string;
  kind: AgentKind;
  command: string;
  args: string[];
  available: boolean;
  resolvedPath?: string;
  version?: string;
}

export interface TailscaleSelf {
  online: boolean;
  backendState?: string;
  ipv4?: string;
  ipv6?: string;
  dnsName?: string;
  hostName?: string;
  tailnet?: string;
  login?: string;
  /** Enrolled with tags (e.g. a server added with a tagged auth key): it has no user. */
  tagged?: boolean;
}

export interface OsInfo {
  platform: string;
  arch: string;
  release: string;
  build: number;
  name: string;
}

/**
 * What a host can do beyond protocol 1, so a hub can manage machines on older versions:
 * `archive` = POST sessions/:id/archive and /restore (0.5.0 and later);
 * `files` = GET /host/v1/files and POST /host/v1/files/resolve, for previews (0.7.0 and later);
 * `resume` = POST sessions/:id/restart takes {mode} and agent sessions carry `resume` (0.7.0 and later).
 */
export type HostFeature = 'archive' | 'files' | 'resume';

export interface HostInfo {
  app: typeof APP_ID;
  protocolVersion: number;
  appVersion: string;
  machineId: string;
  hostname: string;
  user: string;
  homeDir: string;
  os: OsInfo;
  agents: AgentInfo[];
  tailscale: TailscaleSelf | null;
  startedAt: number;
  /** Missing on hosts before 0.5.0. */
  features?: HostFeature[];
}

// ---------------------------------------------------------------- sessions

export type SessionStatus = 'starting' | 'running' | 'exited';
export type SessionActivity = 'busy' | 'idle';

export interface SessionInfo {
  id: string;
  name: string;
  agentId: string;
  agentName: string;
  agentKind: AgentKind;
  cwd: string;
  args: string[];
  group: string;
  persistent: boolean;
  status: SessionStatus;
  activity: SessionActivity;
  /** Set when the program rang the bell or sent a desktop notification; cleared on input. */
  attention: boolean;
  notice?: string;
  title: string;
  pid?: number;
  exitCode?: number;
  exitReason?: string;
  cols: number;
  rows: number;
  clients: number;
  createdAt: number;
  startedAt?: number;
  exitedAt?: number;
  lastOutputAt?: number;
  lastInputAt?: number;
  /** Set while the session is archived: out of the lists, its program stopped, kept until deleted. */
  archivedAt?: number;
  /**
   * What Resume does for this agent session (none for shells, or hosts before 0.7.0):
   * `exact` continues the session's own conversation; `list` opens the agent's list of
   * conversations for the folder (the session's one is not known); `fresh` starts the agent
   * again (nothing was said in its conversation yet).
   */
  resume?: ResumeMode;
  /**
   * When Resume last failed: the agent ended at once without that conversation (deleted or
   * moved), so Asterism opened the agent's list instead. The conversation is forgotten once the
   * list has stayed up; if that ends at once too, the agent itself could not start, and it is kept.
   */
  resumeFailedAt?: number;
}

export type ResumeMode = 'exact' | 'list' | 'fresh';

/**
 * POST sessions/:id/restart. `resume`: continue the session's conversation; `new`: start a new
 * one. Without a mode (hubs before 0.7.0) the program is launched again as before.
 */
export interface RestartSessionRequest {
  mode?: 'resume' | 'new';
}

/**
 * The session is doing something right now: starting, or printing output that is not the echo
 * of a keystroke (the "Working" state). Archiving such a session needs a confirmation.
 */
export function isWorking(s: Pick<SessionInfo, 'status' | 'activity'>): boolean {
  return s.status === 'starting' || (s.status === 'running' && s.activity === 'busy');
}

export interface ArchiveSessionRequest {
  /** Archive (and stop) it even if it is working; without this a working session gets 409 session-working. */
  force?: boolean;
}

export interface CreateSessionRequest {
  agentId: string;
  cwd: string;
  name?: string;
  group?: string;
  args?: string[];
  cols?: number;
  rows?: number;
  persistent?: boolean;
}

export interface UpdateSessionRequest {
  name?: string;
  group?: string;
}

export interface FsEntry {
  name: string;
  path: string;
}

// ---------------------------------------------------------------- previews

/** POST /host/v1/files/resolve: the longest candidate that is an existing file wins. */
export interface ResolveFileRequest {
  /** Absolute paths or file:/// URLs, as printed in a terminal. */
  candidates: string[];
}

export interface ResolvedFile {
  /** Canonical absolute path of the file. */
  path: string;
  /** Its folder (canonical), which a preview may read from. */
  folder: string;
  name: string;
  size: number;
  modified: number;
  /**
   * `folder`: the page may load the other files of its folder (not hidden ones).
   * `file`: only this file, for broad folders such as the home folder, a drive root,
   * Desktop, Documents or Downloads, or a folder inside a hidden one.
   */
  scope: 'folder' | 'file';
}

/** POST /api/machines/:mid/previews */
export interface PreviewRequest {
  candidates: string[];
}

export type PreviewKind = 'html' | 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'other';

export interface PreviewInfo {
  machineId: string;
  path: string;
  name: string;
  kind: PreviewKind;
  size: number;
  /** http://p<label>.localhost:<port>/<name>: its own site, so the page never gets the UI's sign-in. */
  url: string;
  scope: ResolvedFile['scope'];
}

const PREVIEW_KINDS: Record<string, PreviewKind> = {
  html: 'html', htm: 'html', xhtml: 'html', svg: 'image',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', avif: 'image', bmp: 'image', ico: 'image',
  mp4: 'video', m4v: 'video', webm: 'video', mov: 'video', ogv: 'video',
  mp3: 'audio', wav: 'audio', ogg: 'audio', oga: 'audio', m4a: 'audio', aac: 'audio', flac: 'audio', opus: 'audio',
  pdf: 'pdf',
  txt: 'text', md: 'text', markdown: 'text', log: 'text', csv: 'text', json: 'text', jsonl: 'text', yaml: 'text', yml: 'text', toml: 'text',
  xml: 'text', ini: 'text', srt: 'text', vtt: 'text', css: 'text', js: 'text', mjs: 'text', cjs: 'text', ts: 'text', tsx: 'text',
  jsx: 'text', py: 'text', rs: 'text', go: 'text', java: 'text', cs: 'text', c: 'text', h: 'text', cpp: 'text', sh: 'text', ps1: 'text',
};

export function previewKind(name: string): PreviewKind {
  const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase();
  // Its own entries only: "notes.constructor" would otherwise find Object.prototype's.
  return ext !== undefined && Object.hasOwn(PREVIEW_KINDS, ext) ? PREVIEW_KINDS[ext]! : 'other';
}

export interface FsListResponse {
  path: string;
  parent: string | null;
  entries: FsEntry[];
  roots: string[];
  home: string;
}

/** Events pushed by a host on /host/v1/events. */
export type HostEvent =
  | { type: 'hello'; info: HostInfo; sessions: SessionInfo[] }
  | { type: 'info'; info: HostInfo }
  | { type: 'session'; session: SessionInfo }
  | { type: 'session-removed'; id: string };

// ---------------------------------------------------------------- terminal attach
// Server -> client: JSON text frames for control, binary frames for terminal bytes.
// After `attached`/`reset` the client must reset its terminal, resize it to cols x rows,
// and then write every following binary frame in order (the first ones carry the
// screen snapshot, the rest are live output).

export type AttachServerMessage =
  | { type: 'attached'; session: SessionInfo; cols: number; rows: number; windowsBuild?: number }
  | { type: 'reset'; cols: number; rows: number }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'session'; session: SessionInfo }
  | { type: 'exit'; exitCode?: number; reason?: string }
  | { type: 'error'; message: string };

// Client -> server: JSON text frames.
export type AttachClientMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  /** The client became the active view: its size wins and its terminal reports count. */
  | { type: 'focus' };

// ---------------------------------------------------------------- hub (UI <-> local daemon)

export type MachineStatus = 'connecting' | 'online' | 'offline' | 'unauthorized' | 'incompatible' | 'error';

export interface MachineView {
  id: string;
  name: string;
  host: string;
  port: number;
  isLocal: boolean;
  status: MachineStatus;
  error?: string;
  latencyMs?: number;
  lastSeen?: number;
  addedAt: number;
  info?: HostInfo;
  sessions: SessionInfo[];
}

export interface HubState {
  machines: MachineView[];
  localMachineId: string;
}

export type HubEvent =
  | { type: 'state'; state: HubState }
  | { type: 'machine'; machine: MachineView }
  | { type: 'machine-removed'; id: string };

/**
 * One of: a pairing code; a host (Tailscale name or IP) alone, for which the hub asks that
 * machine for access over Tailscale (port defaults to 7420); or host, port and token.
 */
export interface AddMachineRequest {
  pairingCode?: string;
  name?: string;
  host?: string;
  port?: number;
  token?: string;
}

/**
 * Sent by `asterism join <hub>` to the hub's Tailscale listener (POST /hub/v1/join): "manage
 * me". The hub connects back to the sender's Tailscale address with this port and host token.
 */
export interface JoinRequest {
  port: number;
  token: string;
  /** Display name; the machine's host name when omitted. */
  name?: string;
}

export interface UpdateMachineRequest {
  name?: string;
  host?: string;
  port?: number;
  token?: string;
}

export interface TailnetPeer {
  hostName: string;
  dnsName?: string;
  ipv4?: string;
  os?: string;
  online: boolean;
  lastSeen?: string;
  self: boolean;
  /** Version, when this device answers as Asterism on the default port. */
  asterism?: string;
  /** It runs Agent Control Center 0.1 (Asterism's former name), which cannot be added by name. */
  legacy?: boolean;
}

/**
 * A machine's answer to POST /access/v1 on its Tailscale listener: a hub that Tailscale
 * identifies as an allowed user gets the host token, so it can add the machine by name.
 */
export interface AccessGrant {
  machineId: string;
  port: number;
  token: string;
}

export interface LocalMachineDetails {
  machineId: string;
  hostname: string;
  port: number;
  pairingCode: string | null;
  pairingError?: string;
  tailscale: TailscaleSelf | null;
  tailscaleListening: boolean;
  identityCheck: string;
  dataDir: string;
}

// ---------------------------------------------------------------- pairing codes

export interface PairingPayload {
  v: 1;
  name: string;
  host: string;
  dns?: string;
  port: number;
  token: string;
}

const PAIRING_PREFIX = 'AST1.';

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): string {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function encodePairingCode(payload: Omit<PairingPayload, 'v'>): string {
  return PAIRING_PREFIX + toBase64Url(JSON.stringify({ v: 1, ...payload }));
}

export function decodePairingCode(code: string): PairingPayload {
  const trimmed = code.trim();
  if (!trimmed.startsWith(PAIRING_PREFIX)) throw new Error('Not an Asterism pairing code');
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromBase64Url(trimmed.slice(PAIRING_PREFIX.length)));
  } catch {
    throw new Error('Pairing code is damaged; copy it again');
  }
  const p = parsed as Partial<PairingPayload>;
  if (p.v !== 1 || typeof p.host !== 'string' || typeof p.token !== 'string' || typeof p.port !== 'number') {
    throw new Error('Pairing code is incomplete or from an unsupported version');
  }
  return { v: 1, name: typeof p.name === 'string' ? p.name : p.host, host: p.host, dns: p.dns, port: p.port, token: p.token };
}
