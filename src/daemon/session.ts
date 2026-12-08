import { execFile, fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import serializeModule from '@xterm/addon-serialize';
import unicode11Module from '@xterm/addon-unicode11';
import xtermHeadless from '@xterm/headless';
import type { Terminal as HeadlessTerminal } from '@xterm/headless';
import nodePty from 'node-pty';
import type { IPty } from 'node-pty';
import type { AgentKind, AttachServerMessage, ResumeMode, SessionActivity, SessionInfo, SessionStatus } from '../shared/protocol.ts';
import { batchLaunchProblem, type LaunchSpec } from './agents.ts';
import type { Env } from './env.ts';
import type { Logger } from './logger.ts';

const { Terminal } = xtermHeadless;
const { SerializeAddon } = serializeModule;
const { Unicode11Addon } = unicode11Module;
type SerializeAddonT = InstanceType<typeof SerializeAddon>;

/** Pause the PTY when the server-side terminal falls this far behind (characters). */
const PARSE_HIGH_WATER = 8 * 1024 * 1024;
const PARSE_LOW_WATER = 1024 * 1024;
/** A client whose socket buffers this much stops receiving live output and is resynced later. */
const CLIENT_LAG_HIGH = 4 * 1024 * 1024;
const CLIENT_LAG_LOW = 256 * 1024;
/** Output within this window after a keystroke is treated as echo: it does not start activity (see onPtyOutput). */
const ECHO_WINDOW_MS = 350;
const IDLE_AFTER_MS = 2_500;
const EPHEMERAL_GRACE_MS = 15_000;

/**
 * macOS: node-pty starts every session through its `spawn-helper`, which the npm package
 * ships without the executable bit; every session would then fail with "posix_spawnp
 * failed". The files belong to the user who runs the service, so fix it in place.
 */
export function ensurePtyHelperExecutable(log: Logger): void {
  if (process.platform !== 'darwin') return;
  let ptyDir: string;
  try {
    ptyDir = path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
  } catch {
    return;
  }
  for (const helper of [path.join(ptyDir, 'prebuilds', `darwin-${process.arch}`, 'spawn-helper'), path.join(ptyDir, 'build', 'Release', 'spawn-helper')]) {
    try {
      const mode = fs.statSync(helper).mode;
      if ((mode & 0o111) === 0o111) continue;
      fs.chmodSync(helper, mode | 0o755);
      log.info('made the terminal helper executable', { file: helper });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('cannot make the terminal helper executable; sessions will not start', { file: helper, error: String(err) });
    }
  }
}

export const MIN_COLS = 20;
export const MAX_COLS = 500;
export const MIN_ROWS = 5;
export const MAX_ROWS = 300;

export interface SessionMeta {
  id: string;
  name: string;
  agentId: string;
  agentName: string;
  agentKind: AgentKind;
  cwd: string;
  args: string[];
  group: string;
  persistent: boolean;
  createdAt: number;
  /** Set while archived (persisted with the record). */
  archivedAt?: number;
  /** The agent's conversation in this session (agents with a resume recipe; persisted). */
  conversation?: ConversationState;
  /** The first message it was created with: passed at that launch only, kept to show what it was asked. */
  prompt?: string;
}

export interface ConversationState {
  /** Claude Code's session id or Codex's thread id, once known. Never leaves this machine. */
  id?: string;
  /**
   * False only while Asterism is sure nothing was said in it yet: no Enter typed, no first
   * message in the arguments, not continued from an earlier conversation.
   */
  mayHaveContent: boolean;
}

export interface Size {
  cols: number;
  rows: number;
}

/** One attached viewer (a WebSocket, directly or through a hub proxy). */
export interface SessionClient {
  readonly id: string;
  sendControl(msg: AttachServerMessage): void;
  sendOutput(data: string): void;
  bufferedAmount(): number;
  close(code: number, reason: string): void;
}

interface ClientState {
  client: SessionClient;
  phase: 'syncing' | 'live' | 'lagging';
  queue: Array<string | AttachServerMessage>;
  desired?: Size;
  lastActiveAt: number;
}

export interface SessionOptions {
  scrollback: number;
  snapshotScrollback: number;
  windowsBuild: number;
  log: Logger;
}

interface SessionEvents {
  changed: [];
  exited: [];
  /** The session wants to be terminated (ephemeral session left without viewers). */
  abandoned: [];
}

const REPORT_PATTERNS = [
  /^\x1b\[\d+;\d+R$/, // cursor position report
  /^\x1b\[\?[\d;]*c$/, // primary device attributes
  /^\x1b\[>[\d;]*c$/, // secondary device attributes
  /^\x1b\[[0-3]n$/, // device status
  /^\x1b\[\??[\d;]+\$y$/, // DECRPM
  /^\x1b\](?:4;\d+|1\d);[^\x07\x1b]*(?:\x07|\x1b\\)$/, // OSC color reports
  /^\x1bP[\s\S]*\x1b\\$/, // DCS replies
  /^\x1b\[\d+;\d+;\d+t$/, // window size reports
];

/** Automatic replies a terminal emulator sends to queries (never typed by a person). */
export function isTerminalReport(data: string): boolean {
  return data.length < 256 && data.charCodeAt(0) === 0x1b && REPORT_PATTERNS.some((r) => r.test(data));
}

export function isFocusReport(data: string): boolean {
  return data === '\x1b[I' || data === '\x1b[O';
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(n)));
}

const CONSOLE_LIST_AGENT = (() => {
  try {
    return createRequire(import.meta.url).resolve('node-pty/lib/conpty_console_list_agent');
  } catch {
    return undefined;
  }
})();

/**
 * node-pty (pinned 1.1.0) forks a helper on kill() to list the console's processes, but
 * closes the console at the same moment, so the helper usually crashes with
 * "AttachConsole failed" and prints a stack trace to our stderr. Same logic, quiet:
 * output captured, and a crashed helper falls back to the shell pid immediately.
 */
function quietConsoleListAgent(p: IPty): void {
  const agent = (p as unknown as { _agent?: { _getConsoleProcessList?: unknown; _innerPid?: number } })._agent;
  if (!agent || typeof agent._getConsoleProcessList !== 'function' || !CONSOLE_LIST_AGENT) return;
  agent._getConsoleProcessList = () =>
    new Promise<number[]>((resolve) => {
      const shellPid = agent._innerPid ?? p.pid;
      let done = false;
      const finish = (pids: number[]) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(pids);
      };
      const child = fork(CONSOLE_LIST_AGENT, [String(shellPid)], { silent: true });
      child.stdout?.resume();
      child.stderr?.resume();
      child.on('message', (m: { consoleProcessList?: number[] }) => finish(m.consoleProcessList ?? [shellPid]));
      child.on('exit', () => finish([shellPid]));
      child.on('error', () => finish([shellPid]));
      const timer = setTimeout(() => {
        child.kill();
        finish([shellPid]);
      }, 5_000);
    });
}

interface PtyInternals {
  _conoutSocketWorker?: { dispose?: () => void; _worker?: { threadId?: number; once?: (event: string, fn: () => void) => void; on?: (event: string, fn: (err: unknown) => void) => void } };
  _inSocket?: { destroy?: () => void };
}

/**
 * Windows: give the console back once its program has ended. node-pty (pinned 1.1.0) closes
 * a console only in kill(). After a program that ends by itself it leaves the thread that
 * reads the console and the pipe that writes to it, and Windows keeps the console host
 * (conhost.exe) for as long as they are there: one host, one thread and about 10 MB for
 * every program that ever ended, until the service stops. So the same is done here as the
 * library does in kill(), in this order: the reader first, and the input pipe only once the
 * reader's thread has gone. (Closed at once, under a reader that is still draining, the
 * pipe's end reached that thread as an error nobody caught.)
 *
 * With the console gone, whatever the program left running on it ends too, as when a
 * terminal window is closed, and as Stop has always done.
 *
 * These are parts of node-pty that it does not document: if one of them is not there
 * (another version), nothing is done, which is what happened before.
 */
function releaseConsole(p: IPty, onError: (err: unknown) => void): void {
  if (process.platform !== 'win32') return;
  const agent = (p as unknown as { _agent?: PtyInternals })._agent;
  const reader = agent?._conoutSocketWorker;
  const thread = reader?._worker;
  const input = agent?._inSocket;
  if (typeof reader?.dispose !== 'function' || typeof thread?.once !== 'function' || typeof thread.on !== 'function' || typeof input?.destroy !== 'function') return;
  try {
    // What the thread says as it ends is no reason to end anything else.
    thread.on('error', onError);
    const closeInput = () => input.destroy?.();
    if (thread.threadId === -1) closeInput();
    else thread.once('exit', closeInput);
    reader.dispose();
  } catch (err) {
    onError(err);
  }
}

export function clampSize(size: Size): Size {
  return { cols: clamp(size.cols, MIN_COLS, MAX_COLS), rows: clamp(size.rows, MIN_ROWS, MAX_ROWS) };
}

function hasParam(params: (number | number[])[], value: number): boolean {
  return params.some((p) => (Array.isArray(p) ? p.includes(value) : p === value));
}

/**
 * A genuine interactive console session: the program runs inside a pseudoterminal (a
 * Windows pseudoconsole, ConPTY, or a Unix PTY), exactly as in Windows Terminal, VS Code or
 * a terminal window of a Mac or Linux. The daemon only relays keystrokes in and screen bytes out. A headless xterm mirrors the screen so any
 * client can (re)attach at any time and see the exact current state.
 */
export class Session extends EventEmitter<SessionEvents> {
  readonly meta: SessionMeta;
  status: SessionStatus;
  activity: SessionActivity = 'idle';
  attention = false;
  notice?: string;
  title = '';
  pid?: number;
  exitCode?: number;
  exitReason?: string;
  startedAt?: number;
  exitedAt?: number;
  lastOutputAt?: number;
  lastInputAt?: number;
  cols: number;
  rows: number;
  /** What Resume would do now (given by the session manager for agents with a resume recipe). */
  resumeMode?: () => ResumeMode | undefined;
  /** When Enter was pressed during this run (a Codex conversation starts at such a moment). */
  readonly enterTimes: number[] = [];
  /** When Resume last fell back to the agent's list because the conversation could not be continued. */
  resumeFailedAt?: number;

  private pty?: IPty;
  private terminating?: { pty: IPty; done: Promise<void> };
  private readonly term: HeadlessTerminal;
  private readonly serializer: SerializeAddonT;
  private readonly clients = new Map<string, ClientState>();
  private readonly opts: SessionOptions;
  private primaryId?: string;
  private cursorHidden = false;
  private pendingParse = 0;
  private ptyPaused = false;
  private idleTimer?: NodeJS.Timeout;
  private lagTimer?: NodeJS.Timeout;
  private ephemeralTimer?: NodeJS.Timeout;
  private changeScheduled = false;
  private disposed = false;

  constructor(
    meta: SessionMeta,
    size: Size,
    opts: SessionOptions,
    previous?: { exitReason: string; exitCode?: number; exitedAt?: number; startedAt?: number; next?: string },
  ) {
    super();
    this.meta = meta;
    this.opts = opts;
    const { cols, rows } = clampSize(size);
    this.cols = cols;
    this.rows = rows;
    this.status = previous ? 'exited' : 'starting';
    if (previous) {
      this.exitReason = previous.exitReason;
      this.exitCode = previous.exitCode;
      this.exitedAt = previous.exitedAt;
      this.startedAt = previous.startedAt;
    }
    this.term = new Terminal({
      cols,
      rows,
      scrollback: opts.scrollback,
      allowProposedApi: true,
      windowsPty: process.platform === 'win32' ? { backend: 'conpty', buildNumber: opts.windowsBuild } : undefined,
    });
    this.serializer = new SerializeAddon();
    // The addon typings target the browser Terminal; the headless one implements the same API.
    this.term.loadAddon(this.serializer as never);
    this.term.loadAddon(new Unicode11Addon() as never);
    this.term.unicode.activeVersion = '11';
    this.installParserHooks();
    if (previous) this.writeLocal(`\x1b[2m${previous.exitReason}. ${previous.next ?? 'Restart to launch it again.'}\x1b[0m\r\n`);
  }

  private installParserHooks(): void {
    this.term.onBell(() => this.raiseAttention());
    this.term.onTitleChange((title) => {
      // ConPTY first reports the executable path as the title; that is noise.
      const clean = /^[a-z]:\\.+\.(exe|cmd|bat|com)$/i.test(title.trim()) ? '' : title.trim().slice(0, 200);
      if (clean !== this.title) {
        this.title = clean;
        this.emitChanged();
      }
    });
    // OSC 9 (iTerm2/ConEmu style notification) and OSC 777 (notify;title;body).
    this.term.parser.registerOscHandler(9, (data) => {
      if (/^\d+;/.test(data)) return false; // ConEmu sub-commands such as 9;4 progress
      this.raiseAttention(data);
      return true;
    });
    this.term.parser.registerOscHandler(777, (data) => {
      const [kind, title, ...body] = data.split(';');
      if (kind === 'notify') this.raiseAttention([title, body.join(';')].filter(Boolean).join(': '));
      return true;
    });
    // Track cursor visibility: the serializer restores everything else.
    this.term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      if (hasParam(params, 25)) this.cursorHidden = false;
      return false;
    });
    this.term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
      if (hasParam(params, 25)) this.cursorHidden = true;
      return false;
    });
  }

  get info(): SessionInfo {
    return {
      id: this.meta.id,
      name: this.meta.name,
      agentId: this.meta.agentId,
      agentName: this.meta.agentName,
      agentKind: this.meta.agentKind,
      cwd: this.meta.cwd,
      args: this.meta.args,
      group: this.meta.group,
      persistent: this.meta.persistent,
      status: this.status,
      activity: this.activity,
      attention: this.attention,
      notice: this.notice,
      title: this.title,
      pid: this.pid,
      exitCode: this.exitCode,
      exitReason: this.exitReason,
      cols: this.cols,
      rows: this.rows,
      clients: this.clients.size,
      createdAt: this.meta.createdAt,
      startedAt: this.startedAt,
      exitedAt: this.exitedAt,
      lastOutputAt: this.lastOutputAt,
      lastInputAt: this.lastInputAt,
      archivedAt: this.meta.archivedAt,
      resume: this.resumeMode?.(),
      resumeFailedAt: this.resumeFailedAt,
      // sessions.json can be edited by hand: only text is passed on.
      prompt: typeof this.meta.prompt === 'string' ? this.meta.prompt : undefined,
    };
  }

  get running(): boolean {
    return !!this.pty;
  }

  // ------------------------------------------------------------------ lifecycle

  start(launch: LaunchSpec, env: Env): void {
    if (this.pty) throw new Error('Session is already running');
    this.status = 'starting';
    this.exitCode = undefined;
    this.exitReason = undefined;
    this.exitedAt = undefined;
    this.enterTimes.length = 0;
    let p: IPty;
    try {
      // Every launch comes here: a new session, Resume, Restart, and the agent's list after a failed resume.
      const problem = batchLaunchProblem(launch, this.meta.cwd, env, this.meta.agentName);
      if (problem) throw new Error(problem);
      p = nodePty.spawn(launch.file, launch.args, {
        name: 'xterm-256color',
        cols: this.cols,
        rows: this.rows,
        cwd: this.meta.cwd,
        env,
        useConpty: true,
        useConptyDll: false,
      });
    } catch (err) {
      this.status = 'exited';
      this.exitReason = `Failed to start: ${err instanceof Error ? err.message : String(err)}`;
      this.exitedAt = Date.now();
      this.writeLocal(`\x1b[31m${this.exitReason}\x1b[0m\r\n`);
      this.emitChanged();
      throw err;
    }
    quietConsoleListAgent(p);
    this.pty = p;
    this.pid = p.pid;
    this.startedAt = Date.now();
    this.status = 'running';
    p.onData((data) => this.onPtyOutput(data));
    p.onExit(({ exitCode }) => this.onPtyExit(p, exitCode));
    this.opts.log.info('session started', { id: this.meta.id, agent: this.meta.agentId, pid: p.pid });
    this.emitChanged();
  }

  /** Relaunch the program in the same session after it exited; `label` marks the boundary. */
  restart(launch: LaunchSpec, env: Env, label = 'restarted'): void {
    if (this.pty) throw new Error('Session is still running');
    // Leave whatever modes the previous program left behind, then mark the boundary. ?1047l
    // leaves the alternate screen without restoring a saved cursor (?1049l would jump to the
    // top when the program never entered it, and the next lines would overwrite old ones).
    this.cursorHidden = false;
    this.writeLocal(
      '\x1b[?1047l\x1b[!p\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[0m\r\n' +
        `\x1b[2m── ${label} ${new Date().toLocaleString()} ──\x1b[0m\r\n`,
    );
    this.attention = false;
    this.notice = undefined;
    this.title = '';
    this.start(launch, env);
  }

  /** Close the console like closing a terminal window; force-kill the tree if it hangs. */
  async terminate(reason = 'Terminated'): Promise<void> {
    const p = this.pty;
    if (!p) return;
    // A second Stop/Remove while the first is still closing waits for that one: node-pty's
    // kill() must run once per console (a second ClosePseudoConsole would use a freed handle).
    if (this.terminating?.pty === p) return this.terminating.done;
    this.exitReason = reason;
    const done = this.closeConsole(p);
    this.terminating = { pty: p, done };
    try {
      await done;
    } finally {
      if (this.terminating?.pty === p) this.terminating = undefined;
    }
  }

  private async closeConsole(p: IPty): Promise<void> {
    const exited = new Promise<boolean>((resolve) => this.once('exited', () => resolve(true)));
    const timeout = (ms: number) => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms).unref());
    try {
      p.kill();
    } catch (err) {
      this.opts.log.warn('pty kill failed', { id: this.meta.id, error: String(err) });
    }
    if (await Promise.race([exited, timeout(5_000)])) return;
    this.opts.log.warn('session did not exit after console close; killing process tree', { id: this.meta.id, pid: p.pid });
    await killProcessTree(p.pid);
    if (await Promise.race([exited, timeout(3_000)])) return;
    if (this.pty === p) this.onPtyExit(p, -1);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const t of [this.idleTimer, this.lagTimer, this.ephemeralTimer]) if (t) clearTimeout(t);
    for (const cs of this.clients.values()) cs.client.close(4404, 'Session removed');
    this.clients.clear();
    if (this.pty) {
      try {
        this.pty.kill();
      } catch {
        // already gone
      }
      this.pty = undefined;
    }
    this.term.dispose();
    this.removeAllListeners();
  }

  // ------------------------------------------------------------------ output

  private onPtyOutput(data: string): void {
    const now = Date.now();
    this.lastOutputAt = now;
    // What follows a key is taken for its echo, which is no work: it does not make a quiet
    // session busy. One that is busy stays busy while it prints, whoever types meanwhile
    // (a message written to an agent that is still answering).
    if (this.activity === 'busy' || now - (this.lastInputAt ?? 0) > ECHO_WINDOW_MS) this.markBusy();
    this.feed(data);
  }

  /** Text produced by the daemon itself (banners); never counts as program activity. */
  private writeLocal(text: string): void {
    this.feed(text);
  }

  private feed(data: string): void {
    this.pendingParse += data.length;
    this.term.write(data, () => {
      this.pendingParse -= data.length;
      if (this.ptyPaused && this.pendingParse < PARSE_LOW_WATER) {
        this.ptyPaused = false;
        this.pty?.resume();
      }
    });
    if (!this.ptyPaused && this.pty && this.pendingParse > PARSE_HIGH_WATER) {
      this.ptyPaused = true;
      this.pty.pause();
    }
    for (const cs of this.clients.values()) this.deliver(cs, data);
  }

  private deliver(cs: ClientState, item: string | AttachServerMessage): void {
    if (cs.phase === 'syncing') {
      cs.queue.push(item);
      return;
    }
    if (typeof item !== 'string') {
      cs.client.sendControl(item);
      return;
    }
    if (cs.phase === 'lagging') return;
    if (cs.client.bufferedAmount() > CLIENT_LAG_HIGH) {
      // Never block the program on a slow viewer: drop its live stream and resync it later.
      cs.phase = 'lagging';
      this.watchLaggards();
      return;
    }
    cs.client.sendOutput(item);
  }

  private broadcast(msg: AttachServerMessage): void {
    for (const cs of this.clients.values()) this.deliver(cs, msg);
  }

  private watchLaggards(): void {
    if (this.lagTimer) return;
    this.lagTimer = setInterval(() => {
      let lagging = 0;
      for (const cs of this.clients.values()) {
        if (cs.phase !== 'lagging') continue;
        if (cs.client.bufferedAmount() < CLIENT_LAG_LOW) this.sync(cs, 'reset');
        else lagging++;
      }
      if (lagging === 0 && this.lagTimer) {
        clearInterval(this.lagTimer);
        this.lagTimer = undefined;
      }
    }, 200);
  }

  /** Send the client a snapshot taken at the current stream position, then go live. */
  private sync(cs: ClientState, kind: 'attached' | 'reset'): void {
    cs.phase = 'syncing';
    cs.queue = [];
    this.term.write('', () => {
      if (this.clients.get(cs.client.id) !== cs) return;
      if (kind === 'attached') {
        cs.client.sendControl({ type: 'attached', session: this.info, cols: this.cols, rows: this.rows, windowsBuild: this.opts.windowsBuild || undefined });
      } else {
        cs.client.sendControl({ type: 'reset', cols: this.cols, rows: this.rows });
      }
      cs.client.sendOutput(this.snapshot());
      const queued = cs.queue;
      cs.queue = [];
      cs.phase = 'live';
      for (const item of queued) this.deliver(cs, item);
    });
  }

  snapshot(): string {
    let s = this.serializer.serialize({ scrollback: this.opts.snapshotScrollback });
    if (this.cursorHidden) s += '\x1b[?25l';
    return s;
  }

  /**
   * Plain text for export: scrollback + screen, plus the full-screen view when the
   * program draws on the alternate screen (Claude Code and Codex do).
   */
  transcript(): string {
    let text = this.dump(this.term.buffer.normal);
    if (this.term.buffer.active.type === 'alternate') {
      text += `${text ? '\r\n\r\n' : ''}──── full-screen view at ${new Date().toLocaleString()} ────\r\n${this.dump(this.term.buffer.alternate)}`;
    }
    return text + '\r\n';
  }

  private dump(buf: HeadlessTerminal['buffer']['normal']): string {
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? '');
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines.join('\r\n');
  }

  /**
   * What the session shows right now, as plain text, for a reader that wants its last lines:
   * the scrollback and the screen, or only the full-screen view while the program draws on the
   * alternate screen (that view is all there is then). Output still being parsed is waited for.
   */
  screenText(): Promise<{ text: string; alternate: boolean }> {
    if (this.disposed) return Promise.resolve({ text: '', alternate: false });
    return new Promise((resolve) => {
      this.term.write('', () => {
        if (this.disposed) return resolve({ text: '', alternate: false });
        const alternate = this.term.buffer.active.type === 'alternate';
        resolve({ text: this.dump(alternate ? this.term.buffer.alternate : this.term.buffer.normal), alternate });
      });
    });
  }

  // ------------------------------------------------------------------ clients

  attach(client: SessionClient, desired?: Size): void {
    const cs: ClientState = { client, phase: 'syncing', queue: [], desired: desired ? clampSize(desired) : undefined, lastActiveAt: Date.now() };
    this.clients.set(client.id, cs);
    // The newest viewer is the one the person is looking at: it drives the size.
    this.primaryId = client.id;
    if (cs.desired) this.applySize(cs.desired);
    if (this.ephemeralTimer) {
      clearTimeout(this.ephemeralTimer);
      this.ephemeralTimer = undefined;
    }
    this.sync(cs, 'attached');
    this.emitChanged();
  }

  detach(clientId: string): void {
    if (!this.clients.delete(clientId)) return;
    if (this.primaryId === clientId) {
      let next: ClientState | undefined;
      for (const cs of this.clients.values()) if (!next || cs.lastActiveAt > next.lastActiveAt) next = cs;
      this.primaryId = next?.client.id;
      if (next?.desired) this.applySize(next.desired);
    }
    if (this.clients.size === 0 && !this.meta.persistent && this.pty) {
      this.ephemeralTimer = setTimeout(() => this.emit('abandoned'), EPHEMERAL_GRACE_MS);
    }
    this.emitChanged();
  }

  input(clientId: string, data: string): void {
    const cs = this.clients.get(clientId);
    if (!cs || !this.pty || !data) return;
    const report = isTerminalReport(data);
    // With several viewers, only the active one answers terminal queries.
    if (report && clientId !== this.primaryId) return;
    if (!report && !isFocusReport(data)) {
      const now = Date.now();
      cs.lastActiveAt = now;
      this.lastInputAt = now;
      if (this.primaryId !== clientId) {
        this.primaryId = clientId;
        if (cs.desired) this.applySize(cs.desired);
      }
      if (this.attention) {
        this.attention = false;
        this.notice = undefined;
        this.emitChanged();
      }
      if (/[\r\n]/.test(data)) {
        this.enterTimes.push(now);
        if (this.enterTimes.length > 200) this.enterTimes.splice(0, this.enterTimes.length - 200);
        // Enter may have sent a first message: from now on the conversation may have something to continue.
        if (this.meta.conversation && !this.meta.conversation.mayHaveContent) {
          this.meta.conversation.mayHaveContent = true;
          this.emitChanged();
        }
      }
    }
    this.pty.write(data);
  }

  resize(clientId: string, size: Size): void {
    const cs = this.clients.get(clientId);
    if (!cs) return;
    cs.desired = clampSize(size);
    if (clientId === this.primaryId) this.applySize(cs.desired);
  }

  focus(clientId: string): void {
    const cs = this.clients.get(clientId);
    if (!cs) return;
    cs.lastActiveAt = Date.now();
    this.primaryId = clientId;
    if (cs.desired) this.applySize(cs.desired);
  }

  private applySize(size: Size): void {
    if (size.cols === this.cols && size.rows === this.rows) return;
    this.cols = size.cols;
    this.rows = size.rows;
    try {
      this.pty?.resize(size.cols, size.rows);
    } catch (err) {
      this.opts.log.debug('pty resize failed', { id: this.meta.id, error: String(err) });
    }
    this.term.resize(size.cols, size.rows);
    this.broadcast({ type: 'resize', cols: size.cols, rows: size.rows });
    this.emitChanged();
  }

  // ------------------------------------------------------------------ status

  rename(name: string): void {
    this.meta.name = name;
    this.emitChanged();
  }

  regroup(group: string): void {
    this.meta.group = group;
    this.emitChanged();
  }

  setArchived(archived: boolean): void {
    if (archived === (this.meta.archivedAt !== undefined)) return;
    this.meta.archivedAt = archived ? Date.now() : undefined;
    this.emitChanged();
  }

  private onPtyExit(p: IPty, exitCode: number): void {
    // Also for a console this session no longer counts as its own (deleted while it ran).
    releaseConsole(p, (err) => this.opts.log.debug('console clean-up', { id: this.meta.id, error: String(err) }));
    if (this.pty !== p) return;
    this.pty = undefined;
    this.ptyPaused = false;
    this.status = 'exited';
    this.exitCode = exitCode;
    this.exitedAt = Date.now();
    this.exitReason ??= exitCode === 0 ? 'Exited' : `Exited with code ${exitCode}`;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.activity = 'idle';
    this.opts.log.info('session exited', { id: this.meta.id, exitCode, reason: this.exitReason });
    this.broadcast({ type: 'exit', exitCode, reason: this.exitReason });
    this.emitChanged();
    this.emit('exited');
  }

  private markBusy(): void {
    if (this.activity !== 'busy') {
      this.activity = 'busy';
      this.emitChanged();
    }
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.activity = 'idle';
      this.emitChanged();
    }, IDLE_AFTER_MS);
  }

  private raiseAttention(message?: string): void {
    const notice = message?.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 200) || undefined;
    if (this.attention && notice === this.notice) return;
    this.attention = true;
    this.notice = notice ?? this.notice;
    this.emitChanged();
  }

  private emitChanged(): void {
    if (this.changeScheduled || this.disposed) return;
    this.changeScheduled = true;
    setTimeout(() => {
      this.changeScheduled = false;
      if (!this.disposed) {
        // Keep the info pushed to attached viewers current (status, title, attention).
        this.broadcast({ type: 'session', session: this.info });
        this.emit('changed');
      }
    }, 30);
  }
}

export function killProcessTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile(`${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\taskkill.exe`, ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: 10_000 }, () => resolve());
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // gone
        }
      }
      resolve();
    }
  });
}
