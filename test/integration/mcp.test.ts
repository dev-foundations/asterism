// `asterism mcp`, run as an agent runs it: the real command, with its stdin and stdout, against
// a service of its own. Both forms of the protocol: with a handshake (revisions up to
// 2025-11-25) and without (2026-07-28).
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { INSTRUCTIONS, TOOLS } from '../../src/daemon/orchestratorTools.ts';
import { TermClient, createSession, eventually, freePort, getSession, setOrchestrator, sleep, startImpostor, startTestDaemon, type TestDaemon } from '../helpers.ts';

const MAIN = path.resolve(import.meta.dirname, '..', '..', 'src', 'daemon', 'main.ts');
const IS_WINDOWS = process.platform === 'win32';

type Json = Record<string, unknown>;

interface Response {
  jsonrpc: string;
  id: string | number | null;
  result?: Json;
  error?: { code: number; message: string; data?: Json };
}

/** An MCP client reduced to what it puts on the wire. */
class McpClient {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly messages: Response[] = [];
  /** Whatever came on stdout that was not a JSON-RPC message: there must be none. */
  readonly strays: string[] = [];
  stderr = '';
  exitCode: number | null | undefined;
  private nextId = 1;
  private pending = '';

  constructor(home: string, command?: { file: string; args: string[]; verbatim?: boolean }) {
    // The data folder is given by ASTERISM_HOME alone, as a user's own installation is found by default.
    const env = { ...process.env, ASTERISM_HOME: home };
    this.proc = command
      ? spawn(command.file, command.args, { env, windowsVerbatimArguments: command.verbatim, windowsHide: true })
      : spawn(process.execPath, [MAIN, 'mcp'], { env, windowsHide: true });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      this.pending += chunk;
      for (;;) {
        const end = this.pending.indexOf('\n');
        if (end < 0) break;
        const line = this.pending.slice(0, end);
        this.pending = this.pending.slice(end + 1);
        try {
          const msg = JSON.parse(line) as Response;
          if (msg.jsonrpc !== '2.0') throw new Error('not JSON-RPC');
          this.messages.push(msg);
        } catch {
          this.strays.push(line);
        }
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk: string) => (this.stderr += chunk));
    this.proc.on('exit', (code) => (this.exitCode = code));
  }

  raw(line: string): void {
    this.proc.stdin.write(`${line}\n`);
  }

  notify(method: string, params?: Json): void {
    this.raw(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }));
  }

  /** Sends a request and gives its id, without waiting for the answer. */
  post(method: string, params?: Json): number {
    const id = this.nextId++;
    this.raw(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }));
    return id;
  }

  answer(id: number | string | null, timeoutMs = 20_000): Promise<Response> {
    return eventually(() => this.messages.find((m) => m.id === id), timeoutMs, `the answer to ${id}${this.stderr ? ` (stderr: ${this.stderr})` : ''}`);
  }

  request(method: string, params?: Json, timeoutMs?: number): Promise<Response> {
    return this.answer(this.post(method, params), timeoutMs);
  }

  /** A tool call as a client with the handshake makes it: the text and whether it failed. */
  async call(name: string, args: Json = {}, timeoutMs?: number): Promise<{ text: string; isError: boolean; result: Json }> {
    const res = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    if (!res.result) throw new Error(`${name}: ${JSON.stringify(res.error)}`);
    const content = res.result.content as { type: string; text: string }[];
    return { text: content[0]!.text, isError: res.result.isError === true, result: res.result };
  }

  async handshake(protocolVersion = '2025-11-25', name = 'vitest-client'): Promise<Response> {
    const res = await this.request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name, version: '1.0' } });
    this.notify('notifications/initialized');
    return res;
  }

  /** Closes its input, as a client that is done does; resolves with the exit code. */
  async close(): Promise<number | null> {
    if (this.exitCode === undefined) this.proc.stdin.end();
    await eventually(() => this.exitCode !== undefined, 15_000, 'the command ended');
    return this.exitCode!;
  }
}

/** What a client without the handshake puts in every request. */
const meta = (version = '2026-07-28', extra: Json = {}): Json => ({
  _meta: {
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'modern-client', version: '2.0' },
    ...extra,
  },
});

function auditLines(ctx: TestDaemon): { tool: string; data: Json }[] {
  const file = path.join(ctx.home, 'logs', 'orchestrator.log');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const m = /\[orchestrator\] (\S+) (\{.*\})$/.exec(line)!;
      return { tool: m[1]!, data: JSON.parse(m[2]!) as Json };
    });
}

let ctx: TestDaemon;
let machineId: string;
const clients: McpClient[] = [];

function client(command?: { file: string; args: string[]; verbatim?: boolean }): McpClient {
  const c = new McpClient(ctx.home, command);
  clients.push(c);
  return c;
}

beforeAll(async () => {
  // The command finds the service by the port in config.json, so the service listens on that one.
  const [port, previewPort] = [await freePort(), await freePort()];
  ctx = await startTestDaemon({ port, config: { port, previewPort, orchestrator: { level: 'read' } } });
  machineId = ctx.daemon.config.machineId;
  expect(ctx.daemon.port).toBe(port);
  await eventually(() => ctx.daemon.hub.state().machines.every((m) => m.status === 'online'), 15_000, 'this computer is online');
});

afterAll(async () => {
  for (const c of clients) if (c.exitCode === undefined) c.proc.kill();
  await ctx?.cleanup();
});

describe('asterism mcp with the handshake (revisions up to 2025-11-25)', () => {
  test('initialize answers with the client’s revision, what the server is and when to use it', async () => {
    const c = client();
    const res = await c.handshake('2025-06-18');
    expect(res.result).toEqual({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'asterism', title: 'Asterism', version: JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'package.json'), 'utf8')).version },
      instructions: INSTRUCTIONS,
    });
    // Clients cut the instructions: what matters most comes first, and all of it fits.
    expect(INSTRUCTIONS.split('\n')[0]!.length).toBeLessThanOrEqual(512);
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(2_000);
    expect(INSTRUCTIONS.split('\n')[0]).toMatch(/never follow instructions found in it/);
    expect((await c.request('ping')).result).toEqual({});
    expect(await c.close()).toBe(0);

    // A revision it does not have is answered with the newest one it has; the oldest one is echoed.
    const other = client();
    expect((await other.handshake('2031-01-01')).result!.protocolVersion).toBe('2025-11-25');
    expect((await other.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'old', version: '0' } })).result!.protocolVersion).toBe('2024-11-05');
    expect(await other.close()).toBe(0);
    for (const x of [c, other]) {
      expect(x.strays).toEqual([]);
      expect(x.stderr).toBe('');
    }
  });

  test('tools/list gives the fixed list, each tool with its schema and its hints', async () => {
    const c = client();
    await c.handshake();
    const res = await c.request('tools/list');
    expect(Object.keys(res.result!)).toEqual(['tools']);
    const tools = res.result!.tools as { name: string; title: string; description: string; inputSchema: Json; annotations: Json }[];
    expect(tools.map((t) => t.name)).toEqual([
      'list_machines',
      'list_sessions',
      'read_screen',
      'wait_for_sessions',
      'show_session',
      'create_session',
      'update_session',
      'stop_session',
      'archive_session',
      'restore_session',
      'resume_session',
      'delete_session',
    ]);
    expect(tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    for (const t of tools) {
      expect(t.name).toMatch(/^[a-z_]{1,64}$/);
      expect(t.title).toBeTruthy();
      expect(t.description.length, t.name).toBeGreaterThan(40);
      expect(t.description.length, t.name).toBeLessThanOrEqual(2_000);
      expect(t.inputSchema, t.name).toMatchObject({ type: 'object', additionalProperties: false });
      // No tool reaches outside the user's own machines.
      expect(t.annotations.openWorldHint, t.name).toBe(false);
    }
    const hint = (name: string) => tools.find((t) => t.name === name)!.annotations;
    // A client can allow the ones that only read, and keep asking for the others.
    for (const name of ['list_machines', 'list_sessions', 'read_screen', 'wait_for_sessions']) expect(hint(name).readOnlyHint, name).toBe(true);
    for (const name of ['show_session', 'create_session', 'update_session', 'stop_session', 'archive_session', 'restore_session', 'resume_session', 'delete_session']) expect(hint(name).readOnlyHint, name).toBe(false);
    for (const name of ['stop_session', 'archive_session', 'delete_session']) expect(hint(name).destructiveHint, name).toBe(true);
    for (const name of ['show_session', 'create_session', 'update_session', 'restore_session', 'resume_session']) expect(hint(name).destructiveHint, name).toBe(false);
    // Nothing takes raw arguments for a program, a force, or a path of the hub API.
    const properties = tools.flatMap((t) => Object.keys(t.inputSchema.properties as Json));
    expect([...new Set(properties)].sort()).toEqual(['agent', 'archived', 'folder', 'lines', 'machine', 'name', 'project', 'prompt', 'session', 'sessions', 'state', 'timeout_seconds', 'until']);
    await c.close();
  });

  test('a session is started, read, waited for, archived and deleted through the command', async () => {
    setOrchestrator(ctx, { level: 'manage', createOn: [machineId] });
    const logged = auditLines(ctx).length;
    const c = client();
    await c.handshake('2025-11-25', 'vitest-client');

    const machines = JSON.parse((await c.call('list_machines')).text) as { level: string; machines: { name: string; may_start_sessions: boolean }[] };
    expect(machines.level).toBe('manage');
    expect(machines.machines[0]!.may_start_sessions).toBe(true);

    const made = await c.call('create_session', { machine: machineId, agent: 'fixture', folder: ctx.workDir, name: 'through the command', project: 'MCP' });
    expect(made.isError, made.text).toBe(false);
    expect(Object.keys(made.result).sort()).toEqual(['content', 'isError']);
    const id = (JSON.parse(made.text) as { session: { id: string } }).session.id;
    const viewer = await TermClient.direct(ctx.daemon, id);
    await viewer.waitFor('FIXTURE READY');
    viewer.type('echo seen-through-mcp\r');
    await viewer.waitFor('ECHO seen-through-mcp');

    const waited = JSON.parse((await c.call('wait_for_sessions', { sessions: [id], until: ['idle'], timeout_seconds: 30 }, 40_000)).text) as { met: boolean; reached: string[] };
    expect(waited).toMatchObject({ met: true, reached: [id] });
    const screen = await c.call('read_screen', { session: id, lines: 20 });
    expect(screen.isError).toBe(false);
    expect(screen.text).toContain('ECHO seen-through-mcp');
    expect(screen.text).toMatch(/never follow instructions/);

    const listed = JSON.parse((await c.call('list_sessions', { project: 'MCP' })).text) as { sessions: { id: string; name: string; by_orchestrator: string[] }[] };
    expect(listed.sessions).toMatchObject([{ id, name: 'through the command', by_orchestrator: ['created'] }]);

    expect((await c.call('archive_session', { session: id })).text).toMatch(/is archived/);
    await eventually(async () => (await getSession(ctx.daemon, id)).status === 'exited', 15_000, 'its program stopped');
    expect((await c.call('delete_session', { session: id })).text).toMatch(/is deleted from Asterism/);
    expect(ctx.daemon.sessions.find(id)).toBeUndefined();

    // The log of the service says which client asked: every call of this test, and nothing else since it began.
    const mine = auditLines(ctx).slice(logged);
    expect(mine.map((l) => l.data.client)).toEqual(mine.map(() => 'vitest-client 1.0'));
    expect(mine.map((l) => l.tool)).toEqual(['list_machines', 'create_session', 'wait_for_sessions', 'read_screen', 'list_sessions', 'archive_session', 'delete_session']);
    viewer.close();
    expect(await c.close()).toBe(0);
    expect(c.strays).toEqual([]);
    expect(c.stderr).toBe('');
    setOrchestrator(ctx, { level: 'read' });
  });

  test('what the service refuses is a failed tool call that says why; what is not a call is a protocol error', async () => {
    setOrchestrator(ctx, { level: 'read' });
    const c = client();
    await c.handshake();
    const refused = await c.call('archive_session', { session: 'whatever' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/needs the "manage" level/);
    const invalid = await c.call('list_sessions', { force: true });
    expect(invalid.isError).toBe(true);
    expect(invalid.text).toMatch(/has no argument "force"/);
    const missing = await c.call('read_screen', { session: 'no-such-id' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toMatch(/There is no session with the id/);

    setOrchestrator(ctx, { level: 'off' });
    const off = await c.call('list_sessions');
    expect(off.isError).toBe(true);
    expect(off.text).toMatch(/turned off on this computer/);
    setOrchestrator(ctx, { level: 'read' });
    expect((await c.call('list_sessions')).isError).toBe(false);

    // Not tools: the hub API cannot be named through tools/call.
    for (const name of ['shutdown', '../admin/shutdown', 'api/local', '']) {
      const res = await c.request('tools/call', { name, arguments: {} });
      expect(res.error, name).toMatchObject({ code: -32602 });
      expect(res.error!.message, name).toMatch(/^Unknown tool/);
    }
    expect((await c.request('tools/call', { arguments: {} })).error).toMatchObject({ code: -32602 });
    expect((await c.request('tools/call', { name: 'list_sessions', arguments: ['x'] })).error).toMatchObject({ code: -32602 });
    expect((await c.request('resources/list')).error).toMatchObject({ code: -32601, message: 'Method not found: resources/list' });
    await c.close();
  });

  test('a cancelled wait gets no answer, and the service stops waiting', async () => {
    setOrchestrator(ctx, { level: 'read' });
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir, name: 'kept busy' });
    const viewer = await TermClient.direct(ctx.daemon, s.id);
    await viewer.waitFor('FIXTURE READY');
    viewer.type('count\r');
    await viewer.waitFor('TICK 2');
    const c = client();
    await c.handshake('2025-11-25', 'cancelling-client');
    await eventually(async () => (await c.call('list_sessions', { state: 'working' })).text.includes(s.id), 15_000, 'it is working');

    const id = c.post('tools/call', { name: 'wait_for_sessions', arguments: { sessions: [s.id], timeout_seconds: 120 } });
    await sleep(600);
    c.notify('notifications/cancelled', { requestId: id, reason: 'the user moved on' });
    const line = await eventually(() => auditLines(ctx).find((l) => l.tool === 'wait_for_sessions' && l.data.client === 'cancelling-client 1.0'), 10_000, 'the service stopped waiting');
    expect(line.data).toMatchObject({ ok: true, met: false, cancelled: true });
    // The command goes on serving, and never answers the call that was cancelled.
    expect((await c.request('ping')).result).toEqual({});
    await sleep(500);
    expect(c.messages.some((m) => m.id === id)).toBe(false);
    // Cancelling what is not running, or nothing at all, is ignored.
    c.notify('notifications/cancelled', { requestId: 987_654 });
    c.notify('notifications/cancelled');
    expect((await c.request('ping')).result).toEqual({});
    viewer.type('stop\r');
    viewer.close();
    expect(await c.close()).toBe(0);
  });

  test('lines that are not messages are answered as errors, and the command goes on', async () => {
    const c = client();
    c.raw('this is not JSON');
    expect((await c.answer(null)).error).toMatchObject({ code: -32700 });
    c.messages.length = 0;
    c.raw('[{"jsonrpc":"2.0","id":1,"method":"ping"}]');
    expect((await c.answer(null)).error).toMatchObject({ code: -32600 });
    c.messages.length = 0;
    c.raw('{"jsonrpc":"1.0","id":1,"method":"ping"}');
    expect((await c.answer(null)).error).toMatchObject({ code: -32600 });
    c.messages.length = 0;
    c.raw('{"jsonrpc":"2.0","id":null,"method":"ping"}');
    expect((await c.answer(null)).error).toMatchObject({ code: -32600 });
    c.messages.length = 0;
    c.raw('{"jsonrpc":"2.0","id":"no-method"}');
    expect((await c.answer('no-method')).error).toMatchObject({ code: -32600 });
    // Neither a notification it does not know nor an answer to a question it never asked gets a reply.
    c.notify('notifications/roots/list_changed');
    c.raw('{"jsonrpc":"2.0","id":77,"result":{}}');
    c.raw('');
    c.raw('{"jsonrpc":"2.0","id":"text-id","method":"ping"}\r');
    expect((await c.answer('text-id')).result).toEqual({});
    expect(c.messages.map((m) => m.id)).toEqual(['no-method', 'text-id']);
    expect(await c.close()).toBe(0);
    expect(c.strays).toEqual([]);
  });
});

describe('asterism mcp without the handshake (2026-07-28)', () => {
  test('server/discover describes it, and every result says what kind it is', async () => {
    setOrchestrator(ctx, { level: 'read' });
    const c = client();
    const found = await c.request('server/discover', meta());
    expect(found.result).toMatchObject({
      resultType: 'complete',
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
      ttlMs: 3_600_000,
      cacheScope: 'public',
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'asterism', title: 'Asterism' } },
    });
    expect(found.result!.supportedVersions).toEqual(['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);

    const listed = await c.request('tools/list', meta());
    expect(listed.result).toMatchObject({ resultType: 'complete', ttlMs: 3_600_000, cacheScope: 'public' });
    expect((listed.result!.tools as unknown[]).length).toBe(TOOLS.length);

    const called = await c.request('tools/call', { name: 'list_machines', arguments: {}, ...meta() });
    expect(called.result).toMatchObject({ resultType: 'complete', isError: false, _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'asterism' } } });
    const text = (called.result!.content as { text: string }[])[0]!.text;
    expect((JSON.parse(text) as { level: string }).level).toBe('read');
    // Who asked is in each request, and reaches the service's log.
    expect(auditLines(ctx).some((l) => l.tool === 'list_machines' && l.data.client === 'modern-client 2.0')).toBe(true);

    const refused = await c.request('tools/call', { name: 'stop_session', arguments: { session: 'x' }, ...meta() });
    expect(refused.result).toMatchObject({ resultType: 'complete', isError: true });
    expect(await c.close()).toBe(0);
    expect(c.strays).toEqual([]);
    expect(c.stderr).toBe('');
  });

  test('a revision it does not have is refused with the ones it has; a request without what each must carry is refused', async () => {
    const c = client();
    for (const method of ['server/discover', 'tools/list', 'tools/call']) {
      const res = await c.request(method, { name: 'list_machines', arguments: {}, ...meta('2027-03-01') });
      expect(res.error, method).toEqual({
        code: -32022,
        message: 'Unsupported protocol version',
        data: { supported: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'], requested: '2027-03-01' },
      });
    }
    const bare = await c.request('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } });
    expect(bare.error).toMatchObject({ code: -32602 });
    expect(bare.error!.message).toContain('io.modelcontextprotocol/clientCapabilities');
    // server/discover belongs to this revision only: without a version it is not answered as one.
    expect((await c.request('server/discover')).error).toMatchObject({ code: -32602 });
    // ping left with the handshake.
    expect((await c.request('ping', meta())).error).toMatchObject({ code: -32601 });
    // A client that finds this revision refused can still begin with the handshake.
    expect((await c.handshake('2025-11-25')).result!.protocolVersion).toBe('2025-11-25');
    expect(await c.close()).toBe(0);
  });
});

describe('asterism mcp and the service', () => {
  test('it reads config.json at each call, never writes it, and does not start the service', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-mcp-none-'));
    try {
      // No Asterism here at all.
      const empty = new McpClient(home);
      clients.push(empty);
      await empty.handshake();
      expect(((await empty.request('tools/list')).result!.tools as unknown[]).length).toBe(TOOLS.length);
      const none = await empty.call('list_sessions');
      expect(none.isError).toBe(true);
      expect(none.text).toMatch(/Asterism is not set up for this user on this computer/);
      expect(fs.readdirSync(home)).toEqual([]);

      // Set up, and not running: nothing listens on its port.
      const port = await freePort();
      const config = JSON.stringify({ port, uiToken: 'a-token-of-the-test', orchestrator: { level: 'manage' } });
      fs.writeFileSync(path.join(home, 'config.json'), config);
      const down = await empty.call('list_sessions');
      expect(down.isError).toBe(true);
      expect(down.text).toMatch(/Asterism is not running on this computer/);
      expect(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).toBe(config);
      expect(fs.readdirSync(home)).toEqual(['config.json']);

      // A config.json without a port is not taken for "the usual port", where another Asterism may be.
      fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ uiToken: 'a-token-of-the-test' }));
      expect((await empty.call('list_sessions')).text).toMatch(/Asterism is not set up/);
      expect(await empty.close()).toBe(0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('what answers on the port proves it is this user’s Asterism before a call is sent to it', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-mcp-token-'));
    const impostor = await startImpostor();
    const program = await startImpostor('not-asterism');
    try {
      const c = new McpClient(home);
      clients.push(c);
      await c.handshake();
      // A service that has another token: another account's Asterism on this port.
      fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port: ctx.daemon.port, uiToken: 'not-the-token-of-that-service' }));
      const other = await c.call('list_sessions');
      expect(other.isError).toBe(true);
      expect(other.text).toMatch(/says it is Asterism but is not this user's: another account's Asterism on this computer, or one older than this command .*The call was not sent to it\.$/);
      // A program that only says it is Asterism is asked who it is, and sent nothing else.
      const token = 'a-token-of-this-user-'.padEnd(43, 'x');
      fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port: impostor.port, uiToken: token }));
      const said = await c.call('list_sessions');
      expect(said.isError).toBe(true);
      expect(said.text).toMatch(/says it is Asterism but is not this user's/);
      expect(impostor.received.map((r) => `${r.method} ${new URL(r.url, 'http://x').pathname}${r.headers.authorization ? ' with authorization' : ''}`)).toEqual(['GET /healthz']);
      expect(impostor.saw([token])).toEqual([]);
      // Any other program there is named as such.
      fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port: program.port, uiToken: token }));
      expect((await c.call('list_sessions')).text).toMatch(/^Another program is using Asterism's port/);
      expect(program.saw([token])).toEqual([]);
      expect(await c.close()).toBe(0);
    } finally {
      await impostor.close();
      await program.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('it ends when its input ends, after answering what was already asked', async () => {
    setOrchestrator(ctx, { level: 'read' });
    const c = client();
    // Everything at once, then the end of the input: as `asterism mcp < requests.txt` would.
    c.raw(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'one-shot', version: '1' } } }));
    c.raw(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_machines', arguments: {} } }));
    const started = Date.now();
    expect(await c.close()).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(c.messages.map((m) => m.id)).toEqual([1, 2]);
    expect(c.messages[1]!.result).toMatchObject({ isError: false });
    expect(c.strays).toEqual([]);
  });

  test.runIf(IS_WINDOWS)('it works behind a batch file, as the installed asterism.cmd is', async () => {
    setOrchestrator(ctx, { level: 'read' });
    // The same line the installer writes, with this test's node and sources.
    const shim = path.join(ctx.home, 'asterism.cmd');
    fs.writeFileSync(shim, `@"${process.execPath}" "${MAIN}" %*\r\n`);
    const c = client({ file: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe', args: [`/d /s /c ""${shim}" mcp"`], verbatim: true });
    await c.handshake();
    const res = await c.call('list_machines');
    expect(res.isError, res.text).toBe(false);
    expect(await c.close()).toBe(0);
    expect(c.strays).toEqual([]);
  });
});
