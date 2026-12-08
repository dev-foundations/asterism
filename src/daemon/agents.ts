import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentInfo, AgentKind } from '../shared/protocol.ts';
import type { CustomAgentConfig } from './config.ts';
import { placeArgs, recipeFor, takesFirstMessage, type ResumeRecipe } from './conversations.ts';
import { loginShell, type Env } from './env.ts';
import { HttpError } from './http.ts';
import type { Logger } from './logger.ts';

export interface AgentProfile {
  id: string;
  name: string;
  vendor?: string;
  kind: AgentKind;
  command: string;
  args: string[];
  /** Tried in order when `command` is not found (e.g. pwsh -> powershell). */
  fallbackCommands?: string[];
  env?: Record<string, string>;
  /** How this agent continues one of its conversations (Claude Code, Codex); none for shells. */
  resume?: ResumeRecipe;
  /** A new session of it can be given a first message, as its last argument (Claude Code, Codex). */
  prompt?: boolean;
}

/**
 * Built-in profiles. Each one launches the CLI exactly as the user would type it in a
 * terminal: no headless flags, no wrappers, the user's own installation and config.
 * Windows offers PowerShell and Command Prompt; macOS and Linux the user's login shell
 * (zsh, bash…), started as a login shell like a new Terminal window.
 */
export function builtinAgents(platform: NodeJS.Platform = process.platform, shell = platform === 'win32' ? '' : loginShell(platform)): AgentProfile[] {
  const agents: AgentProfile[] = [
    { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', kind: 'agent', command: 'claude', args: [], resume: recipeFor('claude', 'claude'), prompt: true },
    { id: 'codex', name: 'Codex CLI', vendor: 'OpenAI', kind: 'agent', command: 'codex', args: [], resume: recipeFor('codex', 'codex'), prompt: true },
  ];
  if (platform === 'win32') {
    agents.push(
      { id: 'pwsh', name: 'PowerShell', vendor: 'Microsoft', kind: 'shell', command: 'pwsh', args: ['-NoLogo'], fallbackCommands: ['powershell'] },
      { id: 'cmd', name: 'Command Prompt', vendor: 'Microsoft', kind: 'shell', command: 'cmd', args: [] },
    );
  } else {
    agents.push({ id: 'shell', name: path.posix.basename(shell) || 'Shell', kind: 'shell', command: shell, args: ['-l'] });
  }
  return agents;
}

export interface LaunchSpec {
  file: string;
  /** A string is passed verbatim as the Windows command-line arguments. */
  args: string[] | string;
}

function envGet(env: Env, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key ? env[key] : undefined;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch (err) {
    // App execution aliases (WindowsApps) are reparse points that stat() cannot follow.
    try {
      return (err as NodeJS.ErrnoException).code !== 'ENOENT' && fs.lstatSync(p) !== undefined;
    } catch {
      return false;
    }
  }
}

/**
 * Resolve a command the way cmd.exe does (PATH order, then PATHEXT order), except that
 * the current directory is never searched.
 */
export function resolveExecutable(command: string, env: Env, platform = process.platform): string | undefined {
  if (!command) return undefined;
  if (platform !== 'win32') {
    if (command.includes('/')) return isFile(command) ? command : undefined;
    for (const dir of (envGet(env, 'PATH') ?? '').split(':').filter(Boolean)) {
      const candidate = path.join(dir, command);
      if (isFile(candidate)) return candidate;
    }
    return undefined;
  }
  const exts = (envGet(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const hasKnownExt = exts.includes(path.extname(command).toLowerCase());
  const candidatesFor = (base: string): string[] => (hasKnownExt ? [base] : exts.map((e) => base + e));
  if (path.isAbsolute(command) || command.includes('\\') || command.includes('/')) {
    return candidatesFor(path.resolve(command)).find(isFile);
  }
  for (const rawDir of (envGet(env, 'PATH') ?? '').split(';')) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const hit = candidatesFor(path.join(dir, command)).find(isFile);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Quote one argument for a batch file. cmd.exe reads the command line before the batch file's
 * program does, and it knows no backslash escape: after `\"` it takes the quoted text for
 * finished, so an `&` further on would start another command. Here a quote is doubled instead
 * (cmd.exe stays inside the quoted text, and the program still reads one quote), and an
 * argument is left bare only when every character in it means nothing to cmd.exe. cmd.exe
 * also expands %NAME% inside quotes: `%%cd:~,%` in place of a `%` leaves that one `%` and
 * nothing to expand (`%cd:~,%` is a piece of the current folder's name that is zero long).
 */
export function quoteBatchArg(arg: string): string {
  if (/^[A-Za-z0-9#$*+\-./:?@\\_]+$/.test(arg) && !arg.endsWith('\\')) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes++;
    } else {
      // The program reads backslashes before a quote as escapes: double them, then the quote.
      if (ch === '"') out += '\\'.repeat(backslashes) + '"';
      else if (ch === '%') out += '%%cd:~,';
      backslashes = 0;
    }
    out += ch;
  }
  return out + '\\'.repeat(backslashes) + '"';
}

/** The longest command line cmd.exe takes. */
const CMD_LINE_MAX = 8191;

/** Turn a resolved executable into what ConPTY should start. */
export function buildLaunch(resolvedPath: string, args: string[], env: Env, platform = process.platform): LaunchSpec {
  const ext = path.extname(resolvedPath).toLowerCase();
  if (platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    // Batch shims (e.g. npm-installed CLIs) need cmd.exe, exactly like typing the name in cmd.
    const comspec = envGet(env, 'ComSpec') ?? 'C:\\Windows\\System32\\cmd.exe';
    const name = path.win32.basename(resolvedPath);
    // cmd.exe ends the command at a line break, quoted or not: what follows would be lost.
    if (args.some((a) => /[\r\n\0]/.test(a))) {
      throw new HttpError(400, `${name} is a batch file, which cannot be given text with a line break: send it as one line`, 'line-break');
    }
    const inner = [quoteBatchArg(resolvedPath), ...args.map(quoteBatchArg)].join(' ');
    // /e:ON and /v:OFF are cmd.exe's defaults, which the quoting relies on and a registry setting can change.
    const line = `/d /e:ON /v:OFF /s /c "${inner}"`;
    if (comspec.length + line.length + 3 > CMD_LINE_MAX) {
      throw new HttpError(400, `That is too long for ${name}: a batch file takes a command line of at most ${CMD_LINE_MAX} characters`, 'too-long');
    }
    return { file: comspec, args: line };
  }
  return { file: resolvedPath, args };
}

/**
 * Why a launch through cmd.exe must not start in this folder, or undefined. An agent that npm
 * installed on Windows is a batch file that runs `node` by name, and cmd.exe looks for a program
 * in the current folder before the PATH: a node.cmd, node.exe, node.js… in the session's folder
 * (a repository just cloned, say) would run in place of Node, before the agent could ask whether
 * to trust the folder. Every extension of PATHEXT counts, .JS too: npm's batch file takes .JS
 * out of PATHEXT, but its `endLocal` puts it back before cmd.exe looks for `node`.
 */
export function batchLaunchProblem(launch: LaunchSpec, cwd: string, env: Env, agentName: string): string | undefined {
  if (typeof launch.args !== 'string') return undefined;
  const exts = (envGet(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const found = exts.map((e) => `node${e}`).find((name) => fs.statSync(path.join(cwd, name), { throwIfNoEntry: false })?.isFile());
  if (!found) return undefined;
  return `${found} in this folder would run in place of Node: ${agentName} is a batch file, which looks for Node in this folder before anywhere else. Move or rename ${found}, or start ${agentName} in another folder`;
}

export class AgentRegistry {
  private readonly list: AgentProfile[];
  private readonly versions = new Map<string, { mtimeMs: number; version?: string; pending?: Promise<string | undefined> }>();
  private readonly log: Logger;

  constructor(custom: CustomAgentConfig[], log: Logger, builtins: AgentProfile[] = builtinAgents()) {
    this.log = log;
    const merged = new Map<string, AgentProfile>(builtins.map((a) => [a.id, { ...a }]));
    for (const c of custom) {
      const base = merged.get(c.id);
      const shell = (c.kind ?? base?.kind) === 'shell';
      merged.set(c.id, {
        id: c.id,
        name: c.name ?? base?.name ?? c.id,
        vendor: c.vendor ?? base?.vendor,
        kind: c.kind ?? base?.kind ?? 'agent',
        command: c.command,
        args: c.args ?? [],
        env: c.env,
        // The recipe named in config.json, else the built-in one when the command is claude or codex
        // (or when this entry changes the built-in Claude Code or Codex profile).
        resume: shell ? undefined : (recipeFor(c.command, c.resume) ?? (c.resume === undefined ? base?.resume : undefined)),
        // The same two programs, whatever the entry says about resuming.
        ...(!shell && (takesFirstMessage(c.command, c.resume) || base?.prompt) ? { prompt: true } : {}),
      });
    }
    this.list = [...merged.values()];
  }

  get(id: string): AgentProfile | undefined {
    return this.list.find((a) => a.id === id);
  }

  resolve(profile: AgentProfile, env: Env): string | undefined {
    for (const cmd of [profile.command, ...(profile.fallbackCommands ?? [])]) {
      const hit = resolveExecutable(cmd, env);
      if (hit) return hit;
    }
    return undefined;
  }

  /**
   * `conversation`: the resume recipe's arguments for this launch, placed as the recipe says.
   * `prompt`: the agent's first message. It goes last, after an option that takes exactly one
   * value (Claude Code's --session-id) or after the profile's own arguments, so that no option
   * before it can take it for its value.
   */
  launchFor(profile: AgentProfile, extraArgs: string[], env: Env, conversation: string[] = [], prompt?: string): LaunchSpec {
    const resolved = this.resolve(profile, env);
    if (!resolved) {
      throw new HttpError(
        422,
        `${profile.name} is not installed on this machine ("${profile.command}" was not found on PATH)`,
        'agent-not-found',
      );
    }
    const args = placeArgs(profile.resume, [...profile.args, ...extraArgs], conversation);
    return buildLaunch(resolved, prompt === undefined ? args : [...args, prompt], env);
  }

  /** Availability + version of every profile; versions are cached per binary. */
  async describe(env: Env, waitForVersions = false): Promise<AgentInfo[]> {
    const out: AgentInfo[] = [];
    const pending: Promise<unknown>[] = [];
    for (const p of this.list) {
      const resolvedPath = this.resolve(p, env);
      const info: AgentInfo = {
        id: p.id,
        name: p.name,
        vendor: p.vendor,
        kind: p.kind,
        command: p.command,
        args: p.args,
        available: !!resolvedPath,
        resolvedPath,
        ...(p.prompt ? { prompt: true } : {}),
      };
      if (resolvedPath && p.kind === 'agent') {
        const v = this.version(resolvedPath, env);
        if (typeof v === 'string') info.version = v;
        else if (v && waitForVersions) pending.push(v.then((ver) => (info.version = ver)));
      }
      out.push(info);
    }
    if (pending.length) await Promise.allSettled(pending);
    return out;
  }

  private version(resolvedPath: string, env: Env): string | undefined | Promise<string | undefined> {
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(resolvedPath).mtimeMs;
    } catch {
      // keep 0
    }
    const cached = this.versions.get(resolvedPath);
    if (cached && cached.mtimeMs === mtimeMs) return cached.pending ?? cached.version;
    const entry: { mtimeMs: number; version?: string; pending?: Promise<string | undefined> } = { mtimeMs };
    entry.pending = readVersion(buildLaunch(resolvedPath, ['--version'], env), env).then(
      (v) => {
        entry.version = v;
        entry.pending = undefined;
        return v;
      },
      (err: unknown) => {
        this.log.debug('version probe failed', { path: resolvedPath, error: String(err) });
        entry.pending = undefined;
        return undefined;
      },
    );
    this.versions.set(resolvedPath, entry);
    return entry.pending;
  }
}

/** `<cli> --version` only prints metadata; it never starts an agent session. */
function readVersion(launch: LaunchSpec, env: Env): Promise<string | undefined> {
  return new Promise((resolve) => {
    const verbatim = typeof launch.args === 'string';
    execFile(
      launch.file,
      verbatim ? [launch.args as string] : (launch.args as string[]),
      { env, windowsHide: true, timeout: 10_000, encoding: 'utf8', windowsVerbatimArguments: verbatim, maxBuffer: 256 * 1024 },
      (_err, stdout) => {
        const line = (stdout ?? '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0);
        if (!line) return resolve(undefined);
        const m = /\d+\.\d+\.\d+[\w.+-]*/.exec(line);
        resolve(m ? m[0] : line.slice(0, 40));
      },
    );
  });
}
