import { execFile } from 'node:child_process';
import type { Logger } from './logger.ts';

export type Env = Record<string, string>;

/**
 * Fallback only (non-Windows, or when the persisted environment cannot be read):
 * variables that describe the process that started the daemon rather than the user.
 * Inheriting them would make a CLI think it runs nested inside another agent, another
 * terminal or an npm script, or make git non-interactive.
 */
const SCRUB: RegExp[] = [
  /^CLAUDECODE$/i,
  /^CLAUDE_PID$/i,
  /^CLAUDE_CODE_(ENTRYPOINT|SSE_PORT|SESSION_\w+|CHILD_\w+|BRIDGE_\w+|MESSAGING_\w+)$/i,
  /^CODEX_SANDBOX/i,
  /^CODEX_THREAD_ID$/i,
  /^GIT_(EDITOR|ASKPASS|TERMINAL_PROMPT)$/i,
  /^TERM_PROGRAM(_VERSION)?$/i,
  /^WT_SESSION$/i,
  /^WT_PROFILE_ID$/i,
  /^VSCODE_/i,
  /^ELECTRON_RUN_AS_NODE$/i,
  /^npm_/i,
  /^INIT_CWD$/i,
  /^ASTERISM_/i,
  /^VITEST/i,
];

/**
 * Per-logon values Windows computes for every new process (what CreateEnvironmentBlock
 * adds on top of the persisted Machine/User variables). Everything else a session
 * gets comes from the registry, exactly as for a newly opened terminal.
 */
const WINDOWS_SYSTEM_VARS = new Set(
  [
    'ALLUSERSPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'HOMEDRIVE',
    'HOMEPATH',
    'HOMESHARE',
    'USERPROFILE',
    'USERNAME',
    'USERDOMAIN',
    'USERDOMAIN_ROAMINGPROFILE',
    'USERDNSDOMAIN',
    'LOGONSERVER',
    'COMPUTERNAME',
    'SESSIONNAME',
    'CLIENTNAME',
    'PROGRAMDATA',
    'PROGRAMFILES',
    'PROGRAMFILES(X86)',
    'PROGRAMW6432',
    'COMMONPROGRAMFILES',
    'COMMONPROGRAMFILES(X86)',
    'COMMONPROGRAMW6432',
    'PUBLIC',
    'SYSTEMDRIVE',
    'SYSTEMROOT',
    'WINDIR',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
    'PROCESSOR_IDENTIFIER',
    'PROCESSOR_LEVEL',
    'PROCESSOR_REVISION',
    'OS',
    'COMSPEC',
    'PATHEXT',
    'DRIVERDATA',
    'PSMODULEPATH',
    'TEMP',
    'TMP',
    'ONEDRIVE',
    'ONEDRIVECONSUMER',
    'ONEDRIVECOMMERCIAL',
  ].map((n) => n.toUpperCase()),
);

export function isScrubbed(name: string): boolean {
  return SCRUB.some((r) => r.test(name));
}

/**
 * Case-insensitive environment builder (Windows variable names are case-insensitive).
 */
export class EnvBuilder {
  private readonly vars = new Map<string, { name: string; value: string }>();

  constructor(base: Record<string, string | undefined> = {}) {
    for (const [k, v] of Object.entries(base)) if (typeof v === 'string') this.set(k, v);
  }

  set(name: string, value: string): void {
    const key = name.toUpperCase();
    const existing = this.vars.get(key);
    this.vars.set(key, { name: existing?.name ?? name, value });
  }

  get(name: string): string | undefined {
    return this.vars.get(name.toUpperCase())?.value;
  }

  delete(name: string): void {
    this.vars.delete(name.toUpperCase());
  }

  names(): string[] {
    return [...this.vars.values()].map((v) => v.name);
  }

  toObject(): Env {
    const out: Env = {};
    for (const { name, value } of this.vars.values()) out[name] = value;
    return out;
  }
}

export interface RegistryEnv {
  machine: Record<string, string>;
  user: Record<string, string>;
}

/**
 * Compose the environment a freshly opened terminal would get.
 * Windows: the per-logon system values of the daemon's own environment, overlaid with
 * the persisted Machine and then User variables, PATH = machine + user. Nothing else is
 * inherited from whatever process happened to start the daemon.
 * Elsewhere (or if the registry could not be read): the inherited environment minus
 * known nested-session markers.
 */
export function composeEnv(base: Record<string, string | undefined>, registry: RegistryEnv | null, platform = process.platform): Env {
  const env = new EnvBuilder();
  if (platform === 'win32' && registry) {
    for (const [k, v] of Object.entries(base)) if (typeof v === 'string' && WINDOWS_SYSTEM_VARS.has(k.toUpperCase())) env.set(k, v);
    for (const [k, v] of Object.entries(registry.machine)) if (k.toUpperCase() !== 'PATH') env.set(k, v);
    for (const [k, v] of Object.entries(registry.user)) if (k.toUpperCase() !== 'PATH') env.set(k, v);
    const machinePath = findCi(registry.machine, 'PATH');
    const userPath = findCi(registry.user, 'PATH');
    const joined = [machinePath, userPath].filter((p): p is string => !!p && p.length > 0).join(';');
    if (joined) env.set('Path', joined);
  } else {
    for (const [k, v] of Object.entries(base)) if (typeof v === 'string' && !isScrubbed(k)) env.set(k, v);
  }
  for (const name of env.names()) if (/^ASTERISM_/i.test(name)) env.delete(name);
  env.set('COLORTERM', 'truecolor');
  if (platform !== 'win32' && !env.get('TERM')) env.set('TERM', 'xterm-256color');
  return env.toObject();
}

function findCi(obj: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(obj).find((k) => k.toUpperCase() === name);
  return key ? obj[key] : undefined;
}

const READ_REGISTRY_PS =
  "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
  '$r=@{};foreach($t in @(\'Machine\',\'User\')){$h=[Environment]::GetEnvironmentVariables($t);$o=@{};' +
  'foreach($k in $h.Keys){$o[[string]$k]=[string]$h[$k]};$r[$t]=$o};$r|ConvertTo-Json -Compress -Depth 3';

function readRegistryEnv(): Promise<RegistryEnv> {
  return new Promise((resolve, reject) => {
    execFile(
      // Full path: a bare name is also looked up in the current folder first.
      `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
      ['-NoProfile', '-NonInteractive', '-Command', READ_REGISTRY_PS],
      { windowsHide: true, timeout: 15_000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(err);
        try {
          const parsed = JSON.parse(stdout.trim()) as { Machine?: Record<string, string>; User?: Record<string, string> };
          resolve({ machine: parsed.Machine ?? {}, user: parsed.User ?? {} });
        } catch (e) {
          reject(e);
        }
      },
    );
  });
}

/**
 * Provides session environments. On Windows it re-reads the persisted variables
 * (cached for a few seconds) so CLIs installed after the daemon started are found,
 * exactly as they would be in a newly opened terminal.
 */
export class EnvProvider {
  private cache?: { at: number; registry: RegistryEnv | null };
  private inflight?: Promise<RegistryEnv | null>;
  private readonly log: Logger;
  private readonly maxAgeMs: number;

  constructor(log: Logger, maxAgeMs = 10_000) {
    this.log = log;
    this.maxAgeMs = maxAgeMs;
  }

  async get(): Promise<Env> {
    const registry = await this.registry();
    return composeEnv(process.env, registry);
  }

  /** Never blocks: returns the best environment available right now. */
  getCached(): Env {
    if (!this.cache || Date.now() - this.cache.at > this.maxAgeMs) void this.registry();
    return composeEnv(process.env, this.cache?.registry ?? null);
  }

  private async registry(): Promise<RegistryEnv | null> {
    if (process.platform !== 'win32') return null;
    if (this.cache && Date.now() - this.cache.at <= this.maxAgeMs) return this.cache.registry;
    this.inflight ??= readRegistryEnv()
      .catch((err: unknown) => {
        this.log.warn('could not read persisted environment; using inherited environment', { error: String(err) });
        return null;
      })
      .then((registry) => {
        this.cache = { at: Date.now(), registry };
        this.inflight = undefined;
        return registry;
      });
    return this.inflight;
  }
}
