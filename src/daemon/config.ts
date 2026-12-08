import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PORT, type OrchestratorLevel } from '../shared/protocol.ts';

export type IdentityCheck = 'same-user' | 'allowlist' | 'off';

export interface CustomAgentConfig {
  id: string;
  name?: string;
  vendor?: string;
  kind?: 'agent' | 'shell';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /**
   * How Resume continues this agent's conversation: "claude" or "codex" (the built-in recipes),
   * false for none, or { pin?, exact, list, at? } with {id} where the conversation id goes.
   * Default: the built-in recipe when the command is claude or codex.
   */
  resume?: unknown;
}

export interface DaemonConfig {
  version: 1;
  machineId: string;
  port: number;
  /** Listen on this machine's Tailscale address so other hubs can reach it. */
  bindTailscale: boolean;
  /** Token other machines' hubs present to this host (Authorization: Bearer). */
  hostToken: string;
  /** Token that unlocks the local UI (the page keeps it in its own storage and sends it itself). */
  uiToken: string;
  tailscale: {
    /** Who may connect over Tailscale besides holding the host token. */
    identityCheck: IdentityCheck;
    allowedLogins: string[];
  };
  terminal: {
    scrollback: number;
    snapshotScrollback: number;
  };
  /** macOS: keep the Mac from idle-sleeping while at least one session runs. */
  keepAwake: boolean;
  /** Loopback port for file previews (p<label>.localhost); default: port + 1. */
  previewPort?: number;
  /** Extra agents or overrides of the built-in ones (matched by id). */
  agents: CustomAgentConfig[];
  /** What an agent may do here through `asterism mcp`; absent means off. */
  orchestrator?: OrchestratorConfig;
}

export interface OrchestratorConfig {
  /** `read`: see sessions and their screens. `manage`: also start, rename, stop, archive, resume and delete them. */
  level: OrchestratorLevel;
  /** The machines, by the name the Machines page shows or by id, where it may start sessions. */
  createOn: string[];
}

/**
 * Settings, tokens and logs: %LOCALAPPDATA%\Asterism on Windows,
 * ~/Library/Application Support/Asterism on macOS, $XDG_DATA_HOME/asterism elsewhere.
 */
export function defaultDataDir(platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env, home = os.homedir()): string {
  if (env.ASTERISM_HOME) return path.resolve(env.ASTERISM_HOME);
  if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA ?? path.win32.join(home, 'AppData', 'Local'), 'Asterism');
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', 'Asterism');
  return path.posix.join(env.XDG_DATA_HOME || path.posix.join(home, '.local', 'share'), 'asterism');
}

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function readJson<T>(file: string): T | undefined {
  try {
    // Windows PowerShell 5.1 writes UTF-8 with a BOM; JSON.parse rejects it.
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as T;
  } catch {
    return undefined;
  }
}

/** Write via a temp file + rename so a crash never leaves half a JSON file behind. */
export function writeJsonAtomic(file: string, data: unknown): void {
  // A folder made here is the data folder, when a command runs before the service ever did: the owner's alone.
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    // The file in place stays as it was; the temp file must not pile up with every failed save.
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * undefined when the file does not exist. A file that exists but cannot be read or
 * parsed throws: config.json holds the machine's identity and tokens, and people edit
 * it by hand, so it must never be silently replaced.
 */
function readConfigFile(file: string): Partial<DaemonConfig> | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`Cannot read ${file}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`${file} is not valid JSON (${(err as Error).message}). Fix it, or delete it to start over with a new identity and new tokens.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${file} must contain a JSON object.`);
  return parsed as Partial<DaemonConfig>;
}

export function loadConfig(dir: string): DaemonConfig {
  const file = path.join(dir, 'config.json');
  const raw = readConfigFile(file) ?? {};
  const cfg: DaemonConfig = {
    version: 1,
    machineId: typeof raw.machineId === 'string' && raw.machineId ? raw.machineId : randomUUID(),
    port: Number.isInteger(raw.port) ? (raw.port as number) : DEFAULT_PORT,
    bindTailscale: raw.bindTailscale ?? true,
    hostToken: typeof raw.hostToken === 'string' && raw.hostToken.length >= 32 ? raw.hostToken : newToken(),
    uiToken: typeof raw.uiToken === 'string' && raw.uiToken.length >= 32 ? raw.uiToken : newToken(),
    tailscale: {
      identityCheck: (['same-user', 'allowlist', 'off'] as const).includes(raw.tailscale?.identityCheck as IdentityCheck)
        ? (raw.tailscale!.identityCheck as IdentityCheck)
        : 'same-user',
      allowedLogins: Array.isArray(raw.tailscale?.allowedLogins) ? raw.tailscale!.allowedLogins.filter((x) => typeof x === 'string') : [],
    },
    terminal: {
      scrollback: clampInt(raw.terminal?.scrollback, 500, 50_000, 5_000),
      snapshotScrollback: clampInt(raw.terminal?.snapshotScrollback, 100, 50_000, 3_000),
    },
    keepAwake: typeof raw.keepAwake === 'boolean' ? raw.keepAwake : true,
    ...(Number.isInteger(raw.previewPort) && (raw.previewPort as number) > 0 && (raw.previewPort as number) < 65536 ? { previewPort: raw.previewPort } : {}),
    agents: Array.isArray(raw.agents) ? raw.agents.filter(isCustomAgent) : [],
    ...(raw.orchestrator !== undefined ? { orchestrator: normalizeOrchestrator(raw.orchestrator) } : {}),
  };
  if (JSON.stringify(cfg) !== JSON.stringify(raw)) writeJsonAtomic(file, cfg);
  return cfg;
}

export function normalizeOrchestrator(raw: unknown): OrchestratorConfig {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const level = typeof o.level === 'string' ? o.level.trim().toLowerCase() : '';
  const names = Array.isArray(o.createOn) ? o.createOn.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : [];
  return { level: level === 'read' || level === 'manage' ? level : 'off', createOn: [...new Set(names)].slice(0, 64) };
}

/**
 * The orchestrator's settings as config.json holds them at this moment. They are read at every
 * call and not once at the start: turning it on or off must not need a restart of the service,
 * which would end every session on this computer. A file that cannot be read means off.
 */
export function readOrchestratorConfig(dir: string): OrchestratorConfig {
  return normalizeOrchestrator(readJson<{ orchestrator?: unknown }>(path.join(dir, 'config.json'))?.orchestrator);
}

/** config.json as it is on disk at this moment cannot be read, so nothing was written over it. */
export class ConfigUnreadableError extends Error {}

export function saveConfig(dir: string, cfg: DaemonConfig): void {
  const file = path.join(dir, 'config.json');
  // The orchestrator's block lives in the file (see readOrchestratorConfig): what was loaded
  // at the start may be older than what the file says now, and must not be written over it.
  const next: DaemonConfig = { ...cfg };
  delete next.orchestrator;
  let live: unknown;
  try {
    live = readConfigFile(file)?.orchestrator;
  } catch {
    // People edit this file while the service runs. One that is a comma short at this moment
    // still holds that edit, and the orchestrator's block: saving over it would lose both.
    throw new ConfigUnreadableError(`${file} cannot be read as it is now (is it valid JSON?), so it was not written over. Correct it and try again.`);
  }
  if (live !== undefined) next.orchestrator = normalizeOrchestrator(live);
  writeJsonAtomic(file, next);
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback;
}

function isCustomAgent(v: unknown): v is CustomAgentConfig {
  const a = v as CustomAgentConfig;
  return !!a && typeof a.id === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(a.id) && typeof a.command === 'string' && a.command.length > 0;
}
