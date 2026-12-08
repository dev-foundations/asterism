import fs from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import xtermHeadless from '@xterm/headless';
import type { Terminal as HeadlessTerminal } from '@xterm/headless';
import { WebSocket } from 'ws';
import type { AttachClientMessage, AttachServerMessage, CreateSessionRequest, SessionInfo } from '../src/shared/protocol.ts';
import { startDaemon, type Daemon, type StartOptions } from '../src/daemon/daemon.ts';

const { Terminal } = xtermHeadless;

export const FIXTURE = path.resolve(import.meta.dirname, 'fixtures', 'tui.mjs');
const FAKE_AGENT = path.resolve(import.meta.dirname, 'fixtures', 'fake-agent.mjs');

const IS_WINDOWS = process.platform === 'win32';

/**
 * The test shell (agent id `ps`): Windows PowerShell on Windows, /bin/sh with a known
 * prompt on macOS and Linux.
 */
const TEST_SHELL = IS_WINDOWS
  ? { id: 'ps', name: 'Windows PowerShell', kind: 'shell' as const, command: 'powershell.exe', args: ['-NoLogo', '-NoProfile'] }
  : { id: 'ps', name: 'POSIX shell', kind: 'shell' as const, command: '/bin/sh', args: [], env: { PS1: 'POSIX-PROMPT$ ' } };
export const SHELL_PROMPT = IS_WINDOWS ? /PS [A-Z]:\\.*>/ : /POSIX-PROMPT\$/;

export interface TestDaemon {
  daemon: Daemon;
  home: string;
  workDir: string;
  close(): Promise<void>;
  cleanup(): Promise<void>;
}

/** A real daemon (real ConPTY or Unix PTY, real HTTP/WebSocket servers) in a throwaway data dir. */
export async function startTestDaemon(
  opts: {
    remoteListener?: boolean;
    port?: number;
    home?: string;
    testIdentity?: StartOptions['testIdentity'];
    /** Replaces the test shell profile (e.g. to make it missing, as PowerShell is on a Mac). */
    shell?: Record<string, unknown>;
    observeApi?: StartOptions['observeApi'];
    /** More entries for config.json's agents (e.g. fakeAgentProfiles). */
    agents?: Record<string, unknown>[];
    /** Where the daemon reads Claude Code's and Codex's records (see fakeAgentProfiles). */
    agentHome?: string;
    /** More settings for config.json (e.g. `orchestrator`, or the `port` an `asterism` command will look for). */
    config?: Record<string, unknown>;
    /** The features this machine says it has, as one on an older version would. */
    hostFeatures?: StartOptions['hostFeatures'];
  } = {},
): Promise<TestDaemon> {
  const home = opts.home ?? fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-test-'));
  const workDir = path.join(home, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const configFile = path.join(home, 'config.json');
  if (!fs.existsSync(configFile)) {
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        bindTailscale: false,
        agents: [
          { id: 'fixture', name: 'Fixture TUI', kind: 'agent', command: process.execPath, args: [FIXTURE] },
          opts.shell ?? TEST_SHELL,
          ...(opts.agents ?? []),
        ],
        ...opts.config,
      }),
    );
  }
  const daemon = await startDaemon({
    dir: home,
    port: opts.port ?? 0,
    tailscale: false,
    remoteListenerOnLoopback: opts.remoteListener,
    testIdentity: opts.testIdentity,
    observeApi: opts.observeApi,
    agentHome: opts.agentHome,
    hostFeatures: opts.hostFeatures,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await daemon.close();
  };
  return {
    daemon,
    home,
    workDir,
    close,
    cleanup: async () => {
      await close();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

/**
 * Programs named claude and codex (claude.cmd and codex.cmd on Windows, like an npm install)
 * that start the fake agent, and the config.json entries that put them in place of the real
 * Claude Code and Codex. The fake agents keep their records under `agentHome`.
 */
function fakeAgentProfiles(dir: string, agentHome: string): Record<string, unknown>[] {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  return (['claude', 'codex'] as const).map((name) => {
    const command = path.join(bin, IS_WINDOWS ? `${name}.cmd` : name);
    if (IS_WINDOWS) fs.writeFileSync(command, `@"${process.execPath}" "${FAKE_AGENT}" %*\r\n`);
    else fs.writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGENT}" "$@"\n`, { mode: 0o755 });
    return { id: name, name: name === 'claude' ? 'Claude Code' : 'Codex CLI', kind: 'agent', command, env: { FAKE_AGENT: name, FAKE_AGENT_HOME: agentHome } };
  });
}

/**
 * A data folder of its own, with the stand-ins for Claude Code and Codex in it: what
 * startTestDaemon takes as `home`, `agentHome` and `agents`.
 */
export function fakeAgentHome(prefix: string): { home: string; agentHome: string; agents: Record<string, unknown>[] } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const agentHome = path.join(home, 'agent-home');
  fs.mkdirSync(agentHome, { recursive: true });
  return { home, agentHome, agents: fakeAgentProfiles(home, agentHome) };
}

/** The orchestrator's part of config.json, written as its user would by hand; `undefined` takes it out. */
export function setOrchestrator(ctx: TestDaemon, block: unknown): void {
  const file = path.join(ctx.home, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  if (block === undefined) delete config.orchestrator;
  else config.orchestrator = block;
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
}

/** What the service answers to a tool call of the orchestrator. */
export interface ToolAnswer {
  text?: string;
  error?: string;
  code?: string;
}

/** One tool call, as `asterism mcp` makes it. */
export const callTool = (d: Daemon, name: string, args: Record<string, unknown> = {}) =>
  http<ToolAnswer>(d, 'POST', `/api/orchestrator/tools/${name}`, { body: { arguments: args, client: 'vitest' } });

/** A tool call that has to work: the text the agent would read. */
export async function toolText(d: Daemon, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const res = await callTool(d, name, args);
  if (res.status !== 200 || typeof res.body.text !== 'string') throw new Error(`${name}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.text;
}

export async function http<T = unknown>(
  d: Daemon,
  method: string,
  pathname: string,
  opts: { body?: unknown; token?: string | null; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: T }> {
  const token = opts.token === undefined ? (pathname.startsWith('/host/') ? d.config.hostToken : d.config.uiToken) : opts.token;
  const res = await fetch(`http://127.0.0.1:${d.port}${pathname}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...opts.headers,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // plain text
  }
  return { status: res.status, body: body as T };
}

export async function createSession(d: Daemon, req: CreateSessionRequest): Promise<SessionInfo> {
  const res = await http<SessionInfo>(d, 'POST', '/host/v1/sessions', { body: req });
  if (res.status !== 200) throw new Error(`create failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function getSession(d: Daemon, id: string): Promise<SessionInfo> {
  const res = await http<SessionInfo>(d, 'GET', `/host/v1/sessions/${id}`);
  // An error answer is not a session: its missing fields would satisfy "is not archived".
  if (res.status !== 200) throw new Error(`session ${id}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

type Falsy = undefined | null | false | 0 | '';

export async function eventually<T>(fn: () => T | Falsy | Promise<T | Falsy>, timeoutMs = 15_000, what = 'condition'): Promise<T> {
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (err) {
      lastError = err;
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}${lastError ? `: ${String(lastError)}` : ''}`);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A port nothing listens on right now. For a service that an `asterism` command has to find:
 * the command looks for it at the port in config.json, and at 7420 when the file names none.
 */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** One request a stand-in received, whole: all that the program that sent it gave away. */
export interface Received {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface Impostor {
  port: number;
  received: Received[];
  /** Which of these appear anywhere in what it received, as they are or %-encoded. */
  saw(secrets: string[]): string[];
  close(): Promise<void>;
}

/**
 * Another account's program on the port of this account's Asterism. It has none of this
 * account's tokens. `asterism` (the default) answers /healthz as every Asterism before 0.9.0
 * did, with no proof; `wrong-proof` adds a proof that is not one; `not-asterism` is any other
 * program. It answers every other request with 200, and keeps everything it is sent.
 */
export async function startImpostor(kind: 'asterism' | 'wrong-proof' | 'not-asterism' = 'asterism'): Promise<Impostor> {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      const health = new URL(req.url ?? '/', 'http://127.0.0.1').pathname === '/healthz';
      const answer =
        !health ? { text: 'done' } : kind === 'not-asterism' ? { status: 'ok' } : { app: 'asterism', version: '0.8.0', pid: 1, ...(kind === 'wrong-proof' ? { proof: 'f'.repeat(64) } : {}) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    received,
    saw: (secrets) => {
      const all = JSON.stringify(received);
      return secrets.filter((s) => s && (all.includes(s) || all.includes(encodeURIComponent(s))));
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/**
 * A terminal viewer as the UI implements it: a WebSocket feeding a terminal emulator
 * (headless xterm here, xterm.js in the browser).
 */
export class TermClient {
  readonly ws: WebSocket;
  readonly term: HeadlessTerminal;
  readonly messages: AttachServerMessage[] = [];
  exit?: { exitCode?: number; reason?: string };
  closeCode?: number;
  private readonly ready: Promise<void>;

  private constructor(url: string, headers: Record<string, string>) {
    this.term = new Terminal({ cols: 80, rows: 24, scrollback: 10_000, allowProposedApi: true });
    this.ws = new WebSocket(url, { headers, perMessageDeflate: false });
    this.ready = new Promise((resolve, reject) => {
      this.ws.on('message', (data, isBinary) => {
        if (isBinary) {
          this.term.write(new Uint8Array(data as Buffer));
          return;
        }
        const msg = JSON.parse(data.toString()) as AttachServerMessage;
        this.messages.push(msg);
        switch (msg.type) {
          case 'attached':
          case 'reset':
            // Queue behind earlier output so the reset lands at the right stream position.
            this.term.write('', () => {
              this.term.reset();
              this.term.resize(msg.cols, msg.rows);
            });
            if (msg.type === 'attached') resolve();
            break;
          case 'resize':
            this.term.write('', () => this.term.resize(msg.cols, msg.rows));
            break;
          case 'exit':
            this.exit = { exitCode: msg.exitCode, reason: msg.reason };
            break;
        }
      });
      this.ws.on('unexpected-response', (_req, res) => reject(new Error(`attach refused: HTTP ${res.statusCode}`)));
      this.ws.on('error', reject);
      this.ws.on('close', (code) => {
        this.closeCode = code;
        reject(new Error(`closed before attach (${code})`));
      });
    });
  }

  static async connect(url: string, headers: Record<string, string>): Promise<TermClient> {
    const c = new TermClient(url, headers);
    await c.ready;
    return c;
  }

  /** Attach straight to a host session (what a hub does). */
  static direct(d: Daemon, sessionId: string, size?: { cols: number; rows: number }): Promise<TermClient> {
    const q = size ? `?cols=${size.cols}&rows=${size.rows}` : '';
    return TermClient.connect(`ws://127.0.0.1:${d.port}/host/v1/sessions/${sessionId}/attach${q}`, { authorization: `Bearer ${d.config.hostToken}` });
  }

  /** Attach through the hub proxy (what the UI does). */
  static viaHub(hub: Daemon, machineId: string, sessionId: string, size?: { cols: number; rows: number }): Promise<TermClient> {
    const q = size ? `?cols=${size.cols}&rows=${size.rows}` : '';
    return TermClient.connect(`ws://127.0.0.1:${hub.port}/api/machines/${machineId}/sessions/${sessionId}/attach${q}`, {
      authorization: `Bearer ${hub.config.uiToken}`,
    });
  }

  send(msg: AttachClientMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  type(data: string): void {
    this.send({ type: 'input', data });
  }

  private flush(): Promise<void> {
    return new Promise((resolve) => this.term.write('', resolve));
  }

  /** Every line of the buffer (scrollback + screen) of the active buffer. */
  async lines(): Promise<string[]> {
    await this.flush();
    const buf = this.term.buffer.active;
    const out: string[] = [];
    for (let i = 0; i < buf.length; i++) out.push(buf.getLine(i)?.translateToString(true) ?? '');
    return out;
  }

  async text(): Promise<string> {
    return (await this.lines()).join('\n');
  }

  /** The visible screen only. */
  async screen(): Promise<string[]> {
    await this.flush();
    const buf = this.term.buffer.active;
    const out: string[] = [];
    for (let i = 0; i < this.term.rows; i++) out.push(buf.getLine(buf.viewportY + i)?.translateToString(true) ?? '');
    return out;
  }

  async waitFor(pattern: string | RegExp, timeoutMs = 20_000): Promise<string> {
    const test = (t: string) => (typeof pattern === 'string' ? t.includes(pattern) : pattern.test(t));
    let last = '';
    try {
      return await eventually(async () => {
        last = await this.text();
        return test(last) ? last : undefined;
      }, timeoutMs);
    } catch {
      throw new Error(`Timed out waiting for ${String(pattern)}. Screen was:\n${last.split('\n').slice(-25).join('\n')}`);
    }
  }

  async cellOf(text: string): Promise<ReturnType<NonNullable<ReturnType<HeadlessTerminal['buffer']['active']['getLine']>>['getCell']>> {
    await this.flush();
    const buf = this.term.buffer.active;
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      const idx = line?.translateToString(true).indexOf(text) ?? -1;
      if (line && idx >= 0) return line.getCell(idx);
    }
    return undefined;
  }

  close(): void {
    this.ws.close();
  }

  /** Drop the connection without a closing handshake (network loss, killed client). */
  kill(): void {
    this.ws.terminate();
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
