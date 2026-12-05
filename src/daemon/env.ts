import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Logger } from './logger.ts';

export type Env = Record<string, string>;

/**
 * What Claude Code and Codex set for the programs they start: a CLI that finds them thinks
 * it runs nested inside another agent. Left out of the login shell's exports too, where
 * only a start-up file could have put them; the rest of what the shell exports is the
 * user's own setup (NPM_TOKEN, GIT_EDITOR...) and is kept.
 */
const NESTED_AGENT_MARKERS: RegExp[] = [
  /^CLAUDECODE$/i,
  /^CLAUDE_PID$/i,
  /^CLAUDE_CODE_(ENTRYPOINT|SSE_PORT|SESSION_\w+|CHILD_\w+|BRIDGE_\w+|MESSAGING_\w+)$/i,
  /^CODEX_SANDBOX/i,
  /^CODEX_THREAD_ID$/i,
];

/**
 * Fallback only (when neither the persisted environment nor the login shell can be read):
 * variables that describe the process that started the daemon rather than the user.
 * Inheriting them would make a CLI think it runs nested inside another agent, another
 * terminal or an npm script, or make git non-interactive.
 */
const SCRUB: RegExp[] = [
  ...NESTED_AGENT_MARKERS,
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

function isNestedAgentMarker(name: string): boolean {
  return NESTED_AGENT_MARKERS.some((r) => r.test(name));
}

/**
 * Environment builder. Windows variable names are case-insensitive (Path and PATH are one
 * variable); on macOS and Linux http_proxy and HTTP_PROXY are two (`caseSensitive`).
 */
export class EnvBuilder {
  private readonly vars = new Map<string, { name: string; value: string }>();
  private readonly key: (name: string) => string;

  constructor(base: Record<string, string | undefined> = {}, caseSensitive = false) {
    this.key = caseSensitive ? (name) => name : (name) => name.toUpperCase();
    for (const [k, v] of Object.entries(base)) if (typeof v === 'string') this.set(k, v);
  }

  set(name: string, value: string): void {
    const key = this.key(name);
    const existing = this.vars.get(key);
    this.vars.set(key, { name: existing?.name ?? name, value });
  }

  get(name: string): string | undefined {
    return this.vars.get(this.key(name))?.value;
  }

  delete(name: string): void {
    this.vars.delete(this.key(name));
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

/** macOS / Linux: what the user's login shell exports, as a new Terminal window gets it. */
export interface ShellEnv {
  vars: Record<string, string>;
  /** UTF-8 locale for LANG when the shell sets none (macOS: from the system language; Linux: the system locale). */
  defaultLang?: string;
}

/** Describe the shell that ran, not the session that is about to start. */
const SHELL_STATE = new Set(['PWD', 'OLDPWD', 'SHLVL', '_']);

/** Who the user is: taken from the service when the login shell does not export it. */
const SERVICE_IDENTITY = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR'];

/** Linux: what systemd gives the service and pam_systemd gives a login (not the shell). */
const LINUX_SESSION_VARS = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];

/** Linux: the system locale, as systemd hands it to the service, when it is UTF-8. */
export function linuxDefaultLang(env: Record<string, string | undefined>): string | undefined {
  const lang = env.LANG;
  return lang && /\.utf-?8$/i.test(lang) ? lang : undefined;
}

/**
 * Folders where CLIs usually live on macOS and Linux, for when the login shell cannot be
 * read: a service started by launchd or systemd only gets /usr/bin:/bin:/usr/sbin:/sbin.
 */
export function fallbackUserPaths(home: string, platform: NodeJS.Platform = process.platform): string[] {
  const p = path.posix;
  const dirs = [p.join(home, '.local', 'bin'), p.join(home, 'bin')];
  if (platform === 'darwin') dirs.push('/opt/homebrew/bin', '/opt/homebrew/sbin');
  dirs.push('/usr/local/bin');
  return dirs;
}

/**
 * The values Windows keeps per logon (the account's name and domain, and the profile
 * folders). Windows applies them after the persisted Machine and User variables, so a
 * Machine `USERNAME=SYSTEM`, present on every PC, never reaches a terminal.
 */
const WINDOWS_LOGON_VARS = new Set([
  'USERNAME',
  'USERDOMAIN',
  'USERDOMAIN_ROAMINGPROFILE',
  'USERDNSDOMAIN',
  'LOGONSERVER',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOMESHARE',
]);

/**
 * Compose the environment a freshly opened terminal would get.
 * Windows: the per-logon system values of the daemon's own environment, overlaid with
 * the persisted Machine and then User variables, then the logon's own values again (as
 * Windows does), PATH = machine + user. Nothing else is inherited from whatever process
 * happened to start the daemon.
 * macOS / Linux: what the user's login shell exports (`shell`), minus the shell's own
 * state and known nested-session markers, with a UTF-8 locale when it sets none.
 * Without either (the registry or the shell could not be read): the inherited
 * environment minus nested-session markers, plus the usual user folders on PATH.
 */
export function composeEnv(
  base: Record<string, string | undefined>,
  registry: RegistryEnv | null,
  platform: NodeJS.Platform = process.platform,
  shell: ShellEnv | null = null,
  exists: (dir: string) => boolean = isDir,
): Env {
  const env = new EnvBuilder({}, platform !== 'win32');
  if (platform === 'win32' && registry) {
    for (const [k, v] of Object.entries(base)) if (typeof v === 'string' && WINDOWS_SYSTEM_VARS.has(k.toUpperCase())) env.set(k, v);
    for (const [k, v] of Object.entries(registry.machine)) if (k.toUpperCase() !== 'PATH') env.set(k, v);
    for (const [k, v] of Object.entries(registry.user)) if (k.toUpperCase() !== 'PATH') env.set(k, v);
    // Windows applies the logon's own values after the persisted ones: the Machine variables
    // hold USERNAME=SYSTEM on every PC, and a session must get the signed-in user's name.
    for (const [k, v] of Object.entries(base)) if (typeof v === 'string' && WINDOWS_LOGON_VARS.has(k.toUpperCase())) env.set(k, v);
    const machinePath = findCi(registry.machine, 'PATH');
    const userPath = findCi(registry.user, 'PATH');
    const joined = [machinePath, userPath].filter((p): p is string => !!p && p.length > 0).join(';');
    if (joined) env.set('Path', joined);
  } else if (platform !== 'win32' && shell) {
    for (const [k, v] of Object.entries(shell.vars)) if (!isNestedAgentMarker(k) && !SHELL_STATE.has(k)) env.set(k, v);
    // The shell normally exports these; keep the service's own values if it did not. On
    // Linux a new SSH login also gets the user's runtime folder and bus from pam_systemd,
    // which `systemctl --user` and other per-user services need.
    for (const k of platform === 'linux' ? [...SERVICE_IDENTITY, ...LINUX_SESSION_VARS] : SERVICE_IDENTITY) {
      const v = base[k];
      if (!env.get(k) && typeof v === 'string') env.set(k, v);
    }
  } else {
    for (const [k, v] of Object.entries(base)) if (typeof v === 'string' && !isScrubbed(k)) env.set(k, v);
    if (platform !== 'win32') {
      const current = (env.get('PATH') ?? '').split(':').filter(Boolean);
      const home = env.get('HOME');
      const extra = home ? fallbackUserPaths(home, platform).filter((d) => !current.includes(d) && exists(d)) : [];
      if (extra.length) env.set('PATH', [...extra, ...current].join(':'));
    }
  }
  for (const name of env.names()) if (/^ASTERISM_/i.test(name)) env.delete(name);
  env.set('COLORTERM', 'truecolor');
  if (platform !== 'win32') {
    if (!env.get('TERM') || env.get('TERM') === 'dumb') env.set('TERM', 'xterm-256color');
    // Without a UTF-8 locale, shells and CLIs mangle anything beyond ASCII.
    if (!env.get('LC_ALL') && !env.get('LC_CTYPE') && !env.get('LANG')) env.set('LANG', shell?.defaultLang ?? (platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8'));
  }
  return env.toObject();
}

function isDir(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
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

const ENV_MARK = '__ASTERISM_ENV__';

/**
 * The environment between the two markers of the login-shell probe (`env -0` output).
 * Whatever the shell's start-up files print around it is ignored.
 */
export function parseShellEnvOutput(stdout: string): Record<string, string> | null {
  const start = stdout.indexOf(ENV_MARK);
  const end = stdout.lastIndexOf(ENV_MARK);
  if (start < 0 || end <= start) return null;
  const out: Record<string, string> = {};
  for (const entry of stdout.slice(start + ENV_MARK.length, end).split('\0')) {
    const eq = entry.indexOf('=');
    if (eq > 0) out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** The user's login shell from the account database (what Terminal starts), e.g. /bin/zsh. */
export function loginShell(platform: NodeJS.Platform = process.platform): string {
  let shell: string | null | undefined;
  try {
    shell = os.userInfo().shell;
  } catch {
    shell = undefined;
  }
  if (shell && path.posix.isAbsolute(shell) && fs.existsSync(shell)) return shell;
  const fromEnv = process.env.SHELL;
  if (fromEnv && path.posix.isAbsolute(fromEnv)) return fromEnv;
  return platform === 'darwin' ? '/bin/zsh' : '/bin/sh';
}

/**
 * The PATH the login shell is started with. macOS: the bare system PATH, to which
 * path_helper (/etc/zprofile) adds the rest. Linux has no such step: a login has its PATH
 * from PAM or sshd before any shell file runs, and Ubuntu's /etc/profile sets none, so the
 * probe starts from what a login starts from. Otherwise /usr/local/bin would be missing.
 */
export function shellProbePath(platform: NodeJS.Platform = process.platform): string {
  return platform === 'linux' ? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' : '/usr/bin:/bin:/usr/sbin:/sbin';
}

/**
 * Runs the login shell the way a new Terminal window does (login + interactive, so both
 * ~/.zprofile and ~/.zshrc are read) from a clean, minimal environment, and returns what
 * it exports. Nothing of the service's own environment leaks in beyond who the user is.
 */
export function readShellEnv(shell: string, base: Record<string, string | undefined>, timeoutMs = 10_000): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    const user = (() => {
      try {
        return os.userInfo();
      } catch {
        return undefined;
      }
    })();
    const home = base.HOME ?? user?.homedir ?? os.homedir();
    const probeEnv: Record<string, string> = {
      HOME: home,
      USER: base.USER ?? user?.username ?? '',
      LOGNAME: base.LOGNAME ?? user?.username ?? '',
      SHELL: shell,
      PATH: shellProbePath(),
      TERM: 'xterm-256color',
    };
    for (const k of process.platform === 'linux' ? ['TMPDIR', ...LINUX_SESSION_VARS] : ['TMPDIR', '__CF_USER_TEXT_ENCODING']) {
      const v = base[k];
      if (typeof v === 'string') probeEnv[k] = v;
    }
    const child = spawn(shell, ['-l', '-i', '-c', `printf %s ${ENV_MARK}; /usr/bin/env -0; printf %s ${ENV_MARK}`], {
      cwd: home,
      env: probeEnv,
      // Its own process group: start-up files may leave background jobs behind.
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (err: Error | null, vars?: Record<string, string>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          // already gone
        }
        reject(err);
      } else resolve(vars!);
    };
    const timer = setTimeout(() => finish(new Error(`${shell} did not finish within ${timeoutMs / 1000} s`)), timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > 4 * 1024 * 1024) return finish(new Error(`${shell} printed too much`));
      chunks.push(d);
    });
    child.on('error', (err) => finish(err));
    child.on('close', () => {
      const vars = parseShellEnvOutput(Buffer.concat(chunks).toString('utf8'));
      if (vars) finish(null, vars);
      else finish(new Error(`${shell} did not print an environment`));
    });
  });
}

/** macOS: LANG for the system language (Terminal does the same), e.g. en_US.UTF-8. */
function macDefaultLang(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('/usr/bin/defaults', ['read', '-g', 'AppleLocale'], { timeout: 5_000, encoding: 'utf8' }, (err, stdout) => {
      if (err) return resolve(undefined);
      const locale = stdout.trim().replace(/@.*$/, '');
      if (!/^[A-Za-z]{2,3}(_[A-Za-z0-9]{2,4})?$/.test(locale)) return resolve(undefined);
      resolve(fs.existsSync(`/usr/share/locale/${locale}.UTF-8`) ? `${locale}.UTF-8` : undefined);
    });
  });
}

interface EnvSnapshot {
  registry: RegistryEnv | null;
  shell: ShellEnv | null;
}

/**
 * Provides session environments, re-read every so often so CLIs installed after the
 * service started are found, exactly as they would be in a newly opened terminal.
 * Windows: the persisted Machine/User variables. macOS / Linux: the login shell's exports.
 */
export class EnvProvider {
  private cache?: { at: number; ttl: number; snap: EnvSnapshot };
  private inflight?: Promise<EnvSnapshot>;
  private readonly log: Logger;
  private readonly maxAgeMs: number;

  constructor(log: Logger, maxAgeMs = process.platform === 'win32' ? 10_000 : 60_000) {
    this.log = log;
    this.maxAgeMs = maxAgeMs;
  }

  async get(): Promise<Env> {
    const snap = await this.snapshot();
    return composeEnv(process.env, snap.registry, process.platform, snap.shell);
  }

  /** Never blocks: returns the best environment available right now. */
  getCached(): Env {
    if (!this.isFresh()) void this.snapshot();
    return composeEnv(process.env, this.cache?.snap.registry ?? null, process.platform, this.cache?.snap.shell ?? null);
  }

  private isFresh(): boolean {
    return !!this.cache && Date.now() - this.cache.at <= this.cache.ttl;
  }

  private async snapshot(): Promise<EnvSnapshot> {
    if (this.cache && this.isFresh()) return this.cache.snap;
    this.inflight ??= this.read().then(({ snap, ok }) => {
      // A login shell that failed (slow or broken start-up files) is retried less often, so
      // sessions do not each wait for it; the Windows registry read is retried as before.
      const ttl = ok || process.platform === 'win32' ? this.maxAgeMs : Math.max(this.maxAgeMs, 10 * 60_000);
      this.cache = { at: Date.now(), ttl, snap };
      this.inflight = undefined;
      return snap;
    });
    return this.inflight;
  }

  private async read(): Promise<{ snap: EnvSnapshot; ok: boolean }> {
    if (process.platform === 'win32') {
      try {
        return { snap: { registry: await readRegistryEnv(), shell: null }, ok: true };
      } catch (err) {
        this.log.warn('could not read persisted environment; using inherited environment', { error: String(err) });
        return { snap: { registry: null, shell: null }, ok: false };
      }
    }
    const shell = loginShell();
    try {
      const [vars, defaultLang] = await Promise.all([readShellEnv(shell, process.env), process.platform === 'darwin' ? macDefaultLang() : Promise.resolve(linuxDefaultLang(process.env))]);
      return { snap: { registry: null, shell: { vars, defaultLang } }, ok: true };
    } catch (err) {
      this.log.warn('could not read the login shell environment; using the service environment and the usual folders', { shell, error: String(err) });
      return { snap: { registry: null, shell: null }, ok: false };
    }
  }
}
