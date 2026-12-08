import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { decodePairingCode, encodePairingCode } from '../../src/shared/protocol.ts';
import { batchLaunchProblem, buildLaunch, quoteBatchArg, resolveExecutable } from '../../src/daemon/agents.ts';
import { loadConfig, writeJsonAtomic } from '../../src/daemon/config.ts';
import { composeEnv, isScrubbed } from '../../src/daemon/env.ts';
import { errorMessageOf, safeEqual } from '../../src/daemon/http.ts';
import { validateHost } from '../../src/daemon/hub.ts';
import { Logger } from '../../src/daemon/logger.ts';
import { isSessionInfo, readHostInfo } from '../../src/daemon/machineData.ts';
import { serviceProof } from '../../src/daemon/ownService.ts';
import { isFocusReport, isTerminalReport } from '../../src/daemon/session.ts';
import { callerIdentity, isTailnetAddress, ownAddresses, type IdentitySources, type WhoIs } from '../../src/daemon/tailscale.ts';

describe('who may use the listener other machines reach', () => {
  const OWN = '100.100.1.1';
  const PEER = '100.100.2.2';
  const me = 'me@example.com';
  type Mode = 'same-user' | 'allowlist' | 'off';
  const ask = (address: string | undefined, mode: Mode, who: WhoIs | null | 'never asked', opts: { allowed?: string[]; self?: { login?: string; tagged?: boolean } | null } = {}) => {
    const sources: IdentitySources = {
      ownAddresses: () => [OWN, 'fd7a:115c:a1e0::1', '192.168.1.5', '127.0.0.1'],
      whois: async () => {
        if (who === 'never asked') throw new Error('whois was asked');
        return who;
      },
      self: async () => (opts.self === null ? undefined : { online: true, login: me, ...opts.self }),
    };
    return callerIdentity(address, { identityCheck: mode, allowedLogins: opts.allowed ?? [] }, sources);
  };
  const user = (login: string): WhoIs => ({ login, node: 'laptop', tagged: false });
  const tagged: WhoIs = { node: 'build-server', tagged: true };
  const modes: Mode[] = ['same-user', 'allowlist', 'off'];

  test.each(modes)('%s: an address outside the tailnet is refused before anything is asked', async (mode) => {
    for (const address of ['192.168.1.5', '127.0.0.1', '::1', undefined]) {
      expect(await ask(address, mode, 'never asked', { allowed: [me] })).toEqual({ ok: false, reason: 'Only Tailscale peers may connect to this port' });
    }
  });

  test.each(modes)('%s: a caller at one of this computer\'s own addresses is let in to show its token, and marked', async (mode) => {
    // whois of that address would name the computer's Tailscale user, whichever of its accounts calls.
    for (const address of [OWN, `::ffff:${OWN}`, 'FD7A:115C:A1E0::1']) {
      expect(await ask(address, mode, 'never asked')).toEqual({ ok: true, sameMachine: true });
    }
  });

  test('off: any other tailnet device, without asking Tailscale who it is', async () => {
    expect(await ask(PEER, 'off', 'never asked')).toEqual({ ok: true });
  });

  test('same-user: a device of this machine\'s Tailscale user, or of a listed login', async () => {
    expect(await ask(PEER, 'same-user', user('ME@Example.com'))).toEqual({ ok: true });
    expect(await ask(PEER, 'same-user', user('colleague@example.com'), { allowed: ['Colleague@example.com'] })).toEqual({ ok: true });
    expect((await ask(PEER, 'same-user', user('someone@else.example'))).reason).toBe('Tailscale user someone@else.example is not allowed on this machine');
    expect((await ask(PEER, 'same-user', null)).reason).toMatch(/whois failed/);
    expect((await ask(PEER, 'same-user', user(me), { self: null })).reason).toBe('Could not determine the Tailscale user of this machine');
  });

  test('same-user: a tagged device has no user to compare, on either side', async () => {
    // The caller: its message does not offer a setting that cannot work (it has no login to list).
    const caller = await ask(PEER, 'same-user', tagged, { allowed: [me] });
    expect(caller.ok).toBe(false);
    expect(caller.reason).toMatch(/build-server is a tagged Tailscale device.*identityCheck "off"/);
    expect(caller.reason).not.toMatch(/allowedLogins/);
    // This machine: only the logins it lists.
    const here = { self: { login: undefined, tagged: true } };
    expect((await ask(PEER, 'same-user', user(me), here)).reason).toMatch(/list the logins that may manage it in tailscale\.allowedLogins/);
    expect(await ask(PEER, 'same-user', user(me), { ...here, allowed: [me] })).toEqual({ ok: true });
  });

  test('allowlist: the listed logins and nobody else, this machine\'s own user included', async () => {
    expect(await ask(PEER, 'allowlist', user('admin@example.com'), { allowed: ['admin@example.com'] })).toEqual({ ok: true });
    expect((await ask(PEER, 'allowlist', user(me), { allowed: ['admin@example.com'] })).reason).toBe(`Tailscale identity ${me} is not in tailscale.allowedLogins`);
    expect((await ask(PEER, 'allowlist', tagged, { allowed: ['admin@example.com'] })).reason).toBe('Tailscale identity build-server is not in tailscale.allowedLogins');
    expect((await ask(PEER, 'allowlist', null, { allowed: [me] })).ok).toBe(false);
  });

  test('this computer\'s own addresses are read from its interfaces, spelled as a socket spells them', () => {
    const own = ownAddresses();
    expect(own).toContain('127.0.0.1');
    for (const address of own) expect(address).toMatch(/^[0-9a-f.:]+$/);
  });
});

describe('a file saved in one step', () => {
  test('a save that cannot be finished changes nothing and leaves no temporary file behind', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-save-'));
    try {
      const file = path.join(dir, 'config.json');
      writeJsonAtomic(file, { hostToken: 'kept' });
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ hostToken: 'kept' });
      // A folder where the file was: the new content cannot be put in its place.
      fs.rmSync(file);
      fs.mkdirSync(path.join(file, 'in the way'), { recursive: true });
      expect(() => writeJsonAtomic(file, { hostToken: 'new' })).toThrow();
      expect(fs.readdirSync(dir)).toEqual(['config.json']);
      expect(fs.readdirSync(file)).toEqual(['in the way']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Windows has no such modes: there the data folder is under the account's own profile.
describe.skipIf(process.platform === 'win32')('what holds tokens and logs is the owner\'s alone (macOS and Linux)', () => {
  const mode = (file: string) => (fs.statSync(file).mode & 0o777).toString(8);
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-modes-'));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('a data folder made by the first file saved in it, and that file', () => {
    // A command run before the service ever was (asterism status, asterism mcp) saves config.json first.
    const file = path.join(dir, 'by-a-command', 'asterism', 'config.json');
    writeJsonAtomic(file, { hostToken: 'x' });
    expect([mode(path.dirname(file)), mode(file)]).toEqual(['700', '600']);
  });

  test('a log folder and the logs in it, which name sessions, folders and what the orchestrator was asked', () => {
    const file = path.join(dir, 'by-the-log', 'logs', 'orchestrator.log');
    new Logger({ file }).info('a call');
    expect([mode(path.dirname(path.dirname(file))), mode(path.dirname(file)), mode(file)]).toEqual(['700', '700', '600']);
  });
});

describe('a log file', () => {
  const FULL = 5 * 1024 * 1024;
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-log-'));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** A log one line short of full. */
  function almostFull(name: string): string {
    const file = path.join(dir, name, 'daemon.log');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, `${'x'.repeat(FULL - 10)}\n`);
    return file;
  }
  const lines = (text: string) => text.split('\n').filter(Boolean).map((line) => line.replace(/^\S+ /, ''));

  test('at 5 MB it gives way to a new one, and is kept as .1 in place of the one before', () => {
    const file = almostFull('turned');
    fs.writeFileSync(`${file}.1`, 'the one before\n');
    new Logger({ file }).info('the line that did not fit');
    expect(fs.statSync(`${file}.1`).size).toBe(FULL - 9);
    expect(lines(fs.readFileSync(file, 'utf8'))).toEqual(['INFO  [asterism] the line that did not fit']);
  });

  test('when it cannot (another program holds one of the two), no line is lost: the log goes on in the same file', () => {
    const file = almostFull('held');
    // A folder in the way: the file cannot take that name, as when the other one is held open.
    fs.mkdirSync(path.join(`${file}.1`, 'in the way'), { recursive: true });
    const log = new Logger({ file });
    log.info('first');
    log.child('sessions').warn('second', { id: 'abc' });
    expect(lines(fs.readFileSync(file, 'utf8').slice(FULL - 9))).toEqual(['INFO  [asterism] first', 'WARN  [sessions] second {"id":"abc"}']);
    // The way is free again: it is tried once more a megabyte later, not at every line.
    fs.rmSync(`${file}.1`, { recursive: true });
    log.info('third');
    expect(fs.existsSync(`${file}.1`)).toBe(false);
    for (let i = 0; i < 11; i++) log.info('y'.repeat(100_000));
    log.info('after');
    expect(fs.statSync(`${file}.1`).size).toBeGreaterThan(FULL + 1_000_000);
    expect(fs.statSync(file).size).toBeLessThan(300_000);
    expect(lines(fs.readFileSync(file, 'utf8')).at(-1)).toBe('INFO  [asterism] after');
  });
});

describe('what another machine says, read before it is kept', () => {
  // The fields every version since 0.3.0 has sent, and nothing later ones added.
  const info = {
    app: 'asterism',
    protocolVersion: 1,
    appVersion: '0.3.0',
    machineId: 'a-machine',
    hostname: 'build-server',
    user: 'dev',
    homeDir: '/home/dev',
    os: { platform: 'linux', arch: 'x64', release: '6.8.0', build: 0, name: 'Ubuntu 24.04' },
    agents: [{ id: 'claude', name: 'Claude Code', kind: 'agent', command: 'claude', args: [], available: true }],
    tailscale: null,
    startedAt: 1_700_000_000_000,
  };
  const session = {
    id: 'q0_Zr-1x',
    name: 'Website',
    agentId: 'claude',
    agentName: 'Claude Code',
    agentKind: 'agent',
    cwd: '/home/dev/site',
    args: [],
    group: '',
    persistent: true,
    status: 'running',
    activity: 'idle',
    attention: false,
    title: '',
    cols: 120,
    rows: 30,
    clients: 0,
    createdAt: 1_700_000_000_000,
  };

  test('a description as the first version of this protocol sent it is taken whole, and so is today\'s', () => {
    expect(readHostInfo(info)).toEqual(info);
    const today = { ...info, appVersion: '0.9.0', features: ['archive', 'files', 'resume', 'screen', 'prompt'], tailscale: { online: true, ipv4: '100.64.1.2', login: 'me@example.com', tagged: true } };
    expect(readHostInfo({ ...today, agents: [{ ...info.agents[0], vendor: 'Anthropic', resolvedPath: '/usr/bin/claude', version: '2.1.0', prompt: true }] })).toMatchObject(today);
    // What a later version may add is passed on untouched.
    expect(readHostInfo({ ...info, somethingNew: { a: 1 } })).toMatchObject({ somethingNew: { a: 1 } });
  });

  test.each([
    ['app', 5],
    ['protocolVersion', '1'],
    ['appVersion', undefined],
    ['machineId', ''],
    ['machineId', 7],
    ['hostname', null],
    ['user', ['dev']],
    ['homeDir', undefined],
    ['os', null],
    ['os', 'linux'],
    ['os', { ...info.os, platform: 5 }],
    ['os', { ...info.os, build: '26100' }],
    ['startedAt', 'yesterday'],
    ['agents', undefined],
    ['agents', { claude: {} }],
  ])('a description whose %s is %j cannot be read', (field, value) => {
    expect(readHostInfo({ ...info, [field]: value })).toBeUndefined();
  });

  test('nor can something that is no description at all', () => {
    for (const value of [undefined, null, 'asterism', 7, [], [info]]) expect(readHostInfo(value)).toBeUndefined();
  });

  test('its agents come from a config.json written by hand: an entry that cannot be read is left out alone', () => {
    const agents = [info.agents[0], { id: 'sloppy', name: 5, kind: 'agent', command: 'x', args: [], available: true }, { ...info.agents[0], id: 'codex', args: '--yolo' }, { ...info.agents[0], id: '' }, 'aider', { ...info.agents[0], id: 'aider' }];
    expect(readHostInfo({ ...info, agents })?.agents.map((a) => a.id)).toEqual(['claude', 'aider']);
    expect(readHostInfo({ ...info, tailscale: { online: 'yes' } })?.tailscale).toBeNull();
    expect(readHostInfo({ ...info, features: ['archive', 7, null, 'screen'] })?.features).toEqual(['archive', 'screen']);
    expect(readHostInfo({ ...info, features: 'archive' })?.features).toBeUndefined();
  });

  test('a session as the first version sent it is one, with what later versions added or not', () => {
    expect(isSessionInfo(session)).toBe(true);
    expect(isSessionInfo({ ...session, id: '3f2c8a52-7d1e-4b0a-9c57-2f6f6d0e8a11', notice: 'done', pid: 4242, exitCode: 0, exitReason: 'exit', startedAt: 1, exitedAt: 2, lastOutputAt: 3, lastInputAt: 4 })).toBe(true);
    expect(isSessionInfo({ ...session, archivedAt: 5, resume: 'exact', resumeFailedAt: 6, prompt: 'Fix the tests', somethingNew: [1] })).toBe(true);
  });

  const notSessions: [field: string, value: unknown][] = [
    // Each field every version sends, missing.
    ...Object.keys(session).map((field): [string, unknown] => [field, undefined]),
    ['id', ''],
    ['id', 'two words'],
    ['id', 'a\n--- end of screen ---'],
    ['id', 'x'.repeat(65)],
    ['name', 5],
    ['agentName', { toString: 'x' }],
    ['args', 'one two'],
    ['args', ['one', 2]],
    ['persistent', 'yes'],
    ['cols', '120'],
    ['createdAt', 'yesterday'],
    ['createdAt', null],
    ['notice', 5],
    ['pid', '4242'],
    ['exitCode', null],
    ['archivedAt', true],
    ['resume', 1],
    ['prompt', ['Fix', 'the', 'tests']],
  ];
  test.each(notSessions)('one whose %s is %j is not', (field, value) => {
    expect(isSessionInfo({ ...session, [field]: value })).toBe(false);
  });

  test('nor is anything that is no session at all', () => {
    for (const value of [undefined, null, 'session', 7, [], [session]]) expect(isSessionInfo(value)).toBe(false);
  });
});

describe('what another program\'s error answer says', () => {
  const answer = (send: (res: PassThrough) => void): Promise<{ message: string; destroyed: boolean }> =>
    new Promise((resolve) => {
      const res = new PassThrough();
      let calls = 0;
      errorMessageOf(res as unknown as IncomingMessage, 'HTTP 500', (message) => {
        calls++;
        // Once, whatever else the stream still does.
        setTimeout(() => resolve({ message: calls === 1 ? message : `called ${calls} times`, destroyed: res.destroyed }), 20);
      });
      send(res);
    });

  test('the error of its JSON; otherwise what the caller would have said', async () => {
    expect((await answer((res) => res.end('{"error":"Session not found","code":"not-found"}'))).message).toBe('Session not found');
    expect((await answer((res) => res.end('<html>Bad Gateway</html>'))).message).toBe('HTTP 500');
    expect((await answer((res) => res.end())).message).toBe('HTTP 500');
    for (const body of ['{"error":5}', '{"error":""}', '{"error":{"message":"x"}}', 'null', '[]']) expect((await answer((res) => res.end(body))).message).toBe('HTTP 500');
    expect((await answer((res) => res.destroy(new Error('connection reset')))).message).toBe('HTTP 500');
  });

  test('an answer that does not end is cut off after 64 KiB, and not waited for', async () => {
    const got = await answer((res) => {
      res.write('{"error":"');
      for (let i = 0; i < 40; i++) res.write('x'.repeat(4096));
    });
    expect(got).toEqual({ message: 'HTTP 500', destroyed: true });
  });
});

describe('pairing codes', () => {
  test('round-trip, including non-ASCII machine names', () => {
    const code = encodePairingCode({ name: 'Estación-Ñu', host: '100.101.102.103', port: 7420, token: 'abc_DEF-123' });
    expect(code.startsWith('AST1.')).toBe(true);
    expect(decodePairingCode(`  ${code}\n`)).toEqual({ v: 1, name: 'Estación-Ñu', host: '100.101.102.103', port: 7420, token: 'abc_DEF-123' });
  });

  test('reject foreign or damaged codes', () => {
    expect(() => decodePairingCode('hello')).toThrow(/Not an Asterism/);
    expect(() => decodePairingCode('AST1.%%%')).toThrow(/damaged/);
    expect(() => decodePairingCode('AST1.' + Buffer.from('{"v":1}').toString('base64url'))).toThrow(/incomplete/);
  });
});

describe('tailnet addresses', () => {
  test.each([
    ['100.64.0.1', true],
    ['100.127.255.254', true],
    ['::ffff:100.100.1.2', true],
    ['fd7a:115c:a1e0:ab12::1', true],
    ['100.63.255.255', false],
    ['100.128.0.1', false],
    ['127.0.0.1', false],
    ['192.168.1.10', false],
    ['fe80::1', false],
    [undefined, false],
  ])('%s -> %s', (addr, expected) => {
    expect(isTailnetAddress(addr)).toBe(expected);
  });
});

describe('session environment', () => {
  // What a daemon started from inside a Claude Code session inherits.
  const inherited = {
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_CHILD_SESSION: '1',
    CLAUDE_CODE_MESSAGING_TOKEN: 'secret',
    CLAUDE_PID: '123',
    GIT_EDITOR: 'true',
    GIT_TERMINAL_PROMPT: '0',
    WT_SESSION: 'abc',
    npm_lifecycle_event: 'dev',
    Path: 'C:\\stale;C:\\only-in-parent-shell',
    USERPROFILE: 'C:\\Users\\me',
    APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
    SystemRoot: 'C:\\WINDOWS',
    ASTERISM_HOME: 'x',
    FOO: 'old',
  };

  test('Windows: a fresh-terminal environment from the registry, nothing leaked from the parent process', () => {
    const env = composeEnv(
      inherited,
      {
        machine: { Path: 'C:\\Windows;C:\\Tools', FOO: 'machine', ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe' },
        user: { PATH: 'C:\\Users\\me\\bin', FOO: 'user', CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe', CODEX_HOME: 'D:\\codex' },
      },
      'win32',
    );
    for (const leaked of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PID', 'GIT_EDITOR', 'GIT_TERMINAL_PROMPT', 'WT_SESSION', 'npm_lifecycle_event', 'ASTERISM_HOME']) {
      expect(env[leaked], leaked).toBeUndefined();
    }
    expect(env.Path).toBe('C:\\Windows;C:\\Tools;C:\\Users\\me\\bin');
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH')).toHaveLength(1);
    expect(env.FOO).toBe('user');
    expect(env.USERPROFILE).toBe('C:\\Users\\me');
    expect(env.APPDATA).toBe('C:\\Users\\me\\AppData\\Roaming');
    expect(env.SystemRoot).toBe('C:\\WINDOWS');
    // The user's own persisted CLI settings are kept.
    expect(env.CLAUDE_CODE_GIT_BASH_PATH).toBe('C:\\Git\\bin\\bash.exe');
    expect(env.CODEX_HOME).toBe('D:\\codex');
    expect(env.COLORTERM).toBe('truecolor');
  });

  test('Windows: USERNAME is the signed-in user, not the machine-wide SYSTEM', () => {
    // Every Windows PC keeps USERNAME=SYSTEM among its Machine variables; a new terminal still
    // gets the signed-in user, because Windows applies the logon's own values after them.
    const env = composeEnv(
      { ...inherited, USERNAME: 'me', USERDOMAIN: 'PC' },
      { machine: { USERNAME: 'SYSTEM', Path: 'C:\\Windows', PATHEXT: '.COM;.EXE' }, user: { PATH: 'C:\\Users\\me\\bin' } },
      'win32',
    );
    expect(env.USERNAME).toBe('me');
    expect(env.USERDOMAIN).toBe('PC');
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'USERNAME')).toHaveLength(1);
    expect(env.USERPROFILE).toBe('C:\\Users\\me');
    expect(env.PATHEXT).toBe('.COM;.EXE');
  });

  test('fallback (no registry): inherited environment minus nested-session markers', () => {
    const env = composeEnv(inherited, null, 'win32');
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_MESSAGING_TOKEN).toBeUndefined();
    expect(env.GIT_EDITOR).toBeUndefined();
    expect(env.FOO).toBe('old');
    expect(isScrubbed('ANTHROPIC_API_KEY')).toBe(false);
    expect(isScrubbed('CLAUDE_CONFIG_DIR')).toBe(false);
    expect(isScrubbed('CLAUDE_CODE_GIT_BASH_PATH')).toBe(false);
    expect(isScrubbed('CODEX_HOME')).toBe(false);
  });
});

describe('command resolution', () => {
  let dir: string;
  let first: string;
  let second: string;
  let env: { PATH: string; PATHEXT: string };
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-resolve-'));
    first = path.join(dir, 'first');
    second = path.join(dir, 'second');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    fs.writeFileSync(path.join(first, 'tool.cmd'), '@echo off');
    fs.writeFileSync(path.join(second, 'tool.exe'), '');
    fs.writeFileSync(path.join(second, 'other.exe'), '');
    env = { PATH: `${first};"${second}"`, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('PATH order wins over PATHEXT order, like cmd.exe', () => {
    expect(resolveExecutable('tool', env, 'win32')).toBe(path.join(first, 'tool.cmd'));
    expect(resolveExecutable('other', env, 'win32')).toBe(path.join(second, 'other.exe'));
    expect(resolveExecutable('tool.exe', env, 'win32')).toBe(path.join(second, 'tool.exe'));
    expect(resolveExecutable('missing', env, 'win32')).toBeUndefined();
  });

  test('batch shims run through cmd.exe; executables run directly', () => {
    const shim = buildLaunch('C:\\npm\\claude.cmd', ['--model', 'a b'], { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, 'win32');
    expect(shim.file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(shim.args).toBe('/d /e:ON /v:OFF /s /c "C:\\npm\\claude.cmd --model "a b""');
    const exe = buildLaunch('C:\\bin\\codex.exe', ['--x'], {}, 'win32');
    expect(exe).toEqual({ file: 'C:\\bin\\codex.exe', args: ['--x'] });
  });

  test('a batch file is not launched in a folder with a node program of its own, which cmd.exe would find first', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-node-in-folder-'));
    try {
      const shim = buildLaunch('C:\\npm\\claude.cmd', [], {}, 'win32');
      const env = { PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS' };
      const problem = () => batchLaunchProblem(shim, folder, env, 'Claude Code');
      expect(problem()).toBeUndefined();
      // cmd.exe does not run a folder.
      fs.mkdirSync(path.join(folder, 'node.exe'));
      expect(problem()).toBeUndefined();
      // npm's batch file takes .JS out of PATHEXT, and puts it back before cmd.exe looks for node.
      fs.writeFileSync(path.join(folder, 'node.js'), '');
      expect(problem()).toBe('node.js in this folder would run in place of Node: Claude Code is a batch file, which looks for Node in this folder before anywhere else. Move or rename node.js, or start Claude Code in another folder');
      // The first in PATHEXT's order.
      fs.writeFileSync(path.join(folder, 'node.vbs'), '');
      expect(problem()).toMatch(/^node\.vbs in this folder /);
      // Without PATHEXT, cmd.exe's own list; first in its order.
      fs.writeFileSync(path.join(folder, 'node.cmd'), '');
      fs.writeFileSync(path.join(folder, 'node.com'), '');
      expect(batchLaunchProblem(shim, folder, {}, 'Codex CLI')).toMatch(/^node\.com in this folder /);
      // A program started directly looks nowhere but where it is.
      expect(batchLaunchProblem(buildLaunch('C:\\bin\\codex.exe', [], {}, 'win32'), folder, env, 'Codex CLI')).toBeUndefined();
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  test('an argument for a batch file is quoted for cmd.exe, which reads it first', () => {
    expect(quoteBatchArg('plain')).toBe('plain');
    expect(quoteBatchArg('--model=x')).toBe('"--model=x"');
    expect(quoteBatchArg('two words')).toBe('"two words"');
    expect(quoteBatchArg('')).toBe('""');
    // A quote is doubled, never \": cmd.exe would take the quoted text for finished there.
    expect(quoteBatchArg('say "hi" & more')).toBe('"say ""hi"" & more"');
    expect(quoteBatchArg('C:\\path with space\\')).toBe('"C:\\path with space\\\\"');
    expect(quoteBatchArg('100% of %PATH%')).toBe('"100%%cd:~,% of %%cd:~,%PATH%%cd:~,%"');
  });

  test('what cmd.exe would cut or cannot take is refused, not passed on damaged', () => {
    const env = { ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
    expect(() => buildLaunch('C:\\npm\\claude.cmd', ['line one\nline two'], env, 'win32')).toThrow(/line break/);
    expect(() => buildLaunch('C:\\npm\\claude.cmd', ['x'.repeat(8200)], env, 'win32')).toThrow(/too long/);
    // An executable takes both: no cmd.exe reads its command line.
    expect(buildLaunch('C:\\bin\\claude.exe', ['line one\nline two', 'x'.repeat(8200)], env, 'win32').args).toHaveLength(2);
  });

  // The real cmd.exe and two batch files: a one-line one, and one laid out as npm writes them.
  test.runIf(process.platform === 'win32')('every argument reaches the program behind a batch file as it was written, and none runs as a command', () => {
    const echo = path.join(dir, 'echo.mjs');
    fs.writeFileSync(echo, "process.stdout.write('ARGS ' + JSON.stringify(process.argv.slice(2)) + '\\n');\n");
    const oneLine = path.join(dir, 'one line.cmd');
    fs.writeFileSync(oneLine, `@"${process.execPath}" "${echo}" %*\r\n`);
    const likeNpm = path.join(dir, 'like-npm.cmd');
    fs.writeFileSync(
      likeNpm,
      ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', `SET "_prog=${process.execPath}"`, `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "${echo}" %*`, ''].join('\r\n'),
    );
    const planted = path.join(dir, 'planted.txt');
    const plant = `echo x> "${planted}"`;
    const cases: string[][] = [
      ['plain words here'],
      ['--model', 'a b', ''],
      ['say "hi" to them'],
      [`a" & ${plant} & "b`],
      [`a" & ${plant} & rem `],
      [`a ^" & ${plant} & ^" b`],
      [`a" | ${plant}`, `b" && ${plant}`],
      ['percent %PATH% and %COMSPEC% here', '100% done, 50% left', '%', '%%', '%cd% %~dp0 %1 %*'],
      ['caret ^ amp & pipe | lt < gt > paren ( ) ; , = here'],
      ['bang ! and !PATH! here'],
      ['trailing backslash \\', 'quote after backslash \\" end', 'two \\\\" end'],
      ["single 'quotes' and `backticks`", 'unicode ñ é 日本 – — here', 'tab\there'],
      ['"', '"" two', 'ends with quote"', '"starts with quote'],
    ];
    for (const shim of [oneLine, likeNpm]) {
      for (const args of cases) {
        const launch = buildLaunch(shim, args, { ComSpec: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe' }, 'win32');
        const output = spawnSync(launch.file, [launch.args as string], { windowsVerbatimArguments: true, encoding: 'utf8', cwd: dir }).stdout;
        expect(JSON.parse(/ARGS (.*)/.exec(output)![1]!), `${path.basename(shim)} ${JSON.stringify(args)}`).toEqual(args);
        expect(fs.existsSync(planted), `a command ran: ${JSON.stringify(args)}`).toBe(false);
      }
    }
  });
});

describe('terminal input classification', () => {
  test('automatic terminal reports are recognised', () => {
    for (const r of ['\x1b[12;40R', '\x1b[?62;22c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[?2004;1$y', '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\', '\x1bP>|xterm(1)\x1b\\']) {
      expect(isTerminalReport(r)).toBe(true);
    }
  });

  test('keystrokes are never mistaken for reports', () => {
    for (const k of ['a', '\r', '\x03', '\x1b', '\x1b[A', '\x1b[Z', '\x1b[1;5C', '\x1b[200~pasted\x1b[201~', 'y\r']) {
      expect(isTerminalReport(k)).toBe(false);
    }
    expect(isFocusReport('\x1b[I')).toBe(true);
    expect(isFocusReport('\x1b[A')).toBe(false);
  });
});

describe('the proof a service gives that it holds this account’s token', () => {
  test('is an HMAC-SHA256 of the challenge, for this one use, keyed with the UI token', () => {
    // Worked out apart from this code (Python's hmac module). desktop/Asterism.Desktop/ServiceProof.cs gives the same.
    expect(serviceProof('test-token-0123456789-abcdefghijklmnopqrstuvwxyz', '00112233445566778899aabbccddeeff')).toBe(
      '65a8993120159f889866de1b5067017667b1101a64a93580300af4d7b5a48294',
    );
  });

  test('is made only for what looks like a challenge', () => {
    const token = 't'.repeat(43);
    for (const challenge of ['', 'too-short', 'x'.repeat(129), '0123456789abcdef/', '0123456789abcdef 0', '0123456789abcdef\n', '0123456789abcdéf']) {
      expect(serviceProof(token, challenge)).toBeUndefined();
    }
    expect(serviceProof(token, 'Az09_-'.padEnd(16, 'q'))).toMatch(/^[0-9a-f]{64}$/);
    expect(serviceProof(token, 'q'.repeat(128))).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('small security helpers', () => {
  test('token comparison', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abd', 'abc')).toBe(false);
    expect(safeEqual(undefined, 'abc')).toBe(false);
    expect(safeEqual('abc', '')).toBe(false);
  });

  test('machine hosts cannot smuggle paths or credentials', () => {
    expect(validateHost('100.64.1.2')).toBe('100.64.1.2');
    expect(validateHost('build-pc.tail1234.ts.net')).toBe('build-pc.tail1234.ts.net');
    expect(validateHost('[fd7a:115c:a1e0::1]')).toBe('fd7a:115c:a1e0::1');
    expect(() => validateHost('evil.com/path')).toThrow();
    expect(() => validateHost('user@host')).toThrow();
    expect(() => validateHost('')).toThrow();
  });
});

describe('configuration file', () => {
  test('a config.json that cannot be parsed is refused and left untouched', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-config-'));
    try {
      const file = path.join(dir, 'config.json');
      const broken = '{\n  "port": 7420,\n  "agents": [],\n}\n'; // a hand edit with a trailing comma
      fs.writeFileSync(file, broken);
      expect(() => loadConfig(dir)).toThrow(/config\.json/);
      expect(fs.readFileSync(file, 'utf8')).toBe(broken);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a config.json saved with a byte order mark (Windows PowerShell 5.1, Notepad) is read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-config-'));
    try {
      fs.writeFileSync(path.join(dir, 'config.json'), '\uFEFF{ "port": 7431, "bindTailscale": false }');
      expect(loadConfig(dir)).toMatchObject({ port: 7431, bindTailscale: false });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
