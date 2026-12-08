// The `asterism` command as a person runs it in a terminal: the real command, as its own
// process, against a service of its own. What it prints, and the exit code it ends with.
// (`asterism mcp`, which an agent runs, has mcp.test.ts. `start`, `open`, `stop` and `serve` run
// here only against a program that is not this account's service: they would start or end one.)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { APP_VERSION } from '../../src/daemon/daemon.ts';
import { freePort, startImpostor, startTestDaemon, type Impostor, type TestDaemon } from '../helpers.ts';

const MAIN = path.resolve(import.meta.dirname, '..', '..', 'src', 'daemon', 'main.ts');
const IS_WINDOWS = process.platform === 'win32';

interface Ended {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** `asterism <args>` with the data folder a user's own installation would be found in. */
function asterism(home: string, ...args: string[]): Promise<Ended> {
  return run({ ...process.env, ASTERISM_HOME: home }, args);
}

function run(env: NodeJS.ProcessEnv, args: string[]): Promise<Ended> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, ...args], { env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    // A command that would run on (a service started by mistake) is ended, and the test fails on what it printed.
    const limit = setTimeout(() => child.kill(), 30_000);
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(limit);
      resolve({ code, stdout, stderr });
    });
  });
}

/** What every command but `serve` says when what answers on its port is not this account's service. */
const notOurs = (home: string, port: number) =>
  `asterism: port ${port} answers as Asterism, but not as this account's: another account's Asterism on this computer, or one older than 0.9.0. Nothing that signs in was sent to it. Stop that one, or give this account a port of its own ("port" in ${path.join(home, 'config.json')}).\n`;

/** The tokens a command of this data folder holds: none of them may reach another program. */
function tokensOf(home: string): string[] {
  const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')) as { uiToken: string; hostToken: string };
  return [config.uiToken, config.hostToken];
}

let ctx: TestDaemon;

beforeAll(async () => {
  // The command finds the service by the port in config.json, so the service listens on that one.
  const [port, previewPort] = [await freePort(), await freePort()];
  ctx = await startTestDaemon({ port, config: { port, previewPort } });
  expect(ctx.daemon.port).toBe(port);
});

afterAll(async () => {
  await ctx?.cleanup();
});

describe('the asterism command', () => {
  test('status lists this computer and ends with 0', async () => {
    const status = await asterism(ctx.home, 'status');
    expect(status.stderr).toBe('');
    expect(status.code).toBe(0);
    const lines = status.stdout.trimEnd().split('\n');
    expect(lines[0]).toBe(`Asterism ${APP_VERSION} on http://127.0.0.1:${ctx.daemon.port}`);
    expect(lines[1]).toMatch(/^Tailscale: .+; remote listener off$/);
    expect(lines[2]).toMatch(/^ {2}\* .+ \d+\/\d+ sessions running/);
  });

  test('a command that cannot do what was asked says why in one line and ends with 1, and with nothing else', async () => {
    // This service has no listener for other machines, so there is no pairing code to print. The
    // command has asked the service twice by then: on Windows, ending at once after that made
    // Node print an assertion of its own and end with its code (0xC0000409).
    const pair = await asterism(ctx.home, 'pair');
    expect(pair).toEqual({ code: 1, stdout: '', stderr: 'asterism: Remote access is turned off in config.json (bindTailscale: false)\n' });
    // The same for an account whose token that service does not have: it is another account's
    // Asterism on this port, which cannot prove it is this one's, so it is asked nothing.
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-cli-'));
    try {
      fs.writeFileSync(path.join(other, 'config.json'), JSON.stringify({ port: ctx.daemon.port, bindTailscale: false, uiToken: 'not-this-services-token' }));
      expect(await asterism(other, 'status')).toEqual({ code: 1, stdout: '', stderr: notOurs(other, ctx.daemon.port) });
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
    // Joining needs remote access. The message says where it is turned on: an installer run again
    // keeps what config.json says, so "reinstall" (the advice until 0.9.0) would change nothing.
    const then = process.platform === 'win32' ? 'run install.ps1 again (it restarts the service and opens the firewall to Tailscale addresses)' : 'restart the service (asterism stop, then asterism start)';
    expect(await asterism(ctx.home, 'join', 'davinci')).toEqual({
      code: 1,
      stdout: '',
      stderr: `asterism: this PC does not accept connections from other machines: "bindTailscale" is false in ${path.join(ctx.home, 'config.json')}. Set it to true there, then ${then}.\n`,
    });
    // And for one that asks nothing of the service.
    expect(await asterism(ctx.home, 'frobnicate')).toEqual({ code: 1, stdout: '', stderr: 'asterism: unknown command "frobnicate" (try: asterism help)\n' });
  });

  test('status of a service that is not running ends with 3', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-cli-'));
    try {
      fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port: await freePort(), bindTailscale: false }));
      expect(await asterism(home, 'status')).toEqual({ code: 3, stdout: `Asterism is not running (data: ${home})\n`, stderr: '' });
      // The sign-in link is printed with nothing on the port: the installers ask for it before the service starts.
      const url = await asterism(home, 'url');
      expect([url.code, url.stderr]).toEqual([0, '']);
      expect(url.stdout).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/login\?token=[\w-]+&next=%2F\n$/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('a program on the port that says it is Asterism, and is not this account’s', () => {
  let impostor: Impostor;
  let home: string;

  beforeAll(async () => {
    impostor = await startImpostor();
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-cli-impostor-'));
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port: impostor.port, bindTailscale: false }));
  });

  afterAll(async () => {
    await impostor?.close();
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  /** All it may have been sent since `from`: the question that holds nothing of this account's. */
  function onlyAskedWhoItIs(from: number, of = home): void {
    const asked = impostor.received.slice(from).map((r) => `${r.method} ${r.url.replace(/=[0-9a-f]{32}$/, '=<random>')}${r.headers.authorization ? ' with authorization' : ''}`);
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked)).toEqual(new Set(['GET /healthz?challenge=<random>']));
    expect(impostor.saw(tokensOf(of))).toEqual([]);
  }

  test.each(['status', 'stop', 'start', 'pair', 'rotate-token', 'url'])('%s sends it nothing that signs in, and says why', async (command) => {
    const from = impostor.received.length;
    expect(await asterism(home, command)).toEqual({ code: 1, stdout: '', stderr: notOurs(home, impostor.port) });
    onlyAskedWhoItIs(from);
  });

  test('url refuses with config.json written all the same: the installers run it to have that file made', async () => {
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-cli-impostor-'));
    try {
      fs.writeFileSync(path.join(fresh, 'config.json'), JSON.stringify({ port: impostor.port }));
      const from = impostor.received.length;
      expect(await asterism(fresh, 'url')).toEqual({ code: 1, stdout: '', stderr: notOurs(fresh, impostor.port) });
      const written = JSON.parse(fs.readFileSync(path.join(fresh, 'config.json'), 'utf8')) as { uiToken?: string; hostToken?: string };
      expect([written.uiToken, written.hostToken]).toEqual([expect.stringMatching(/^[\w-]{43}$/), expect.stringMatching(/^[\w-]{43}$/)]);
      onlyAskedWhoItIs(from, fresh);
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  });

  test('join does not go on to the other PC', async () => {
    const joining = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-cli-impostor-'));
    try {
      fs.writeFileSync(path.join(joining, 'config.json'), JSON.stringify({ port: impostor.port, bindTailscale: true }));
      const from = impostor.received.length;
      // Port 9 of this computer stands for the other PC: had the command gone that far, nothing would answer there.
      expect(await asterism(joining, 'join', '127.0.0.1:9')).toEqual({ code: 1, stdout: '', stderr: notOurs(joining, impostor.port) });
      onlyAskedWhoItIs(from, joining);
    } finally {
      fs.rmSync(joining, { recursive: true, force: true });
    }
  });

  // Not on Windows: there a mistake would open the user's browser at it (the command finds the
  // browser through SystemRoot, which no program can run without). `start` above goes through the
  // same check before it would open anything.
  test.skipIf(IS_WINDOWS)('open sends it nothing either, and opens no browser', async () => {
    const nowhere = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-no-browser-'));
    try {
      // No browser could be found if the command looked for one: no desktop, and nothing on the PATH.
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['PATH', 'DISPLAY', 'WAYLAND_DISPLAY'].includes(k)));
      const from = impostor.received.length;
      expect(await run({ ...env, PATH: nowhere, ASTERISM_HOME: home }, ['open'])).toEqual({ code: 1, stdout: '', stderr: notOurs(home, impostor.port) });
      onlyAskedWhoItIs(from);
    } finally {
      fs.rmSync(nowhere, { recursive: true, force: true });
    }
  });

  test('serve does not take it for this account’s service, already running', async () => {
    const from = impostor.received.length;
    const served = await asterism(home, 'serve');
    expect(served.code).toBe(1);
    expect(served.stderr.endsWith(
      `asterism: Port ${impostor.port} is used by an Asterism that is not the one of ${path.resolve(home)} (another account's on this computer, or one older than 0.9.0); stop that one, or change "port" in ${path.join(path.resolve(home), 'config.json')}\n`,
    )).toBe(true);
    onlyAskedWhoItIs(from);
  });

  test('one that answers with a proof that is not one is not believed', async () => {
    const wrong = await startImpostor('wrong-proof');
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-cli-impostor-'));
    try {
      fs.writeFileSync(path.join(other, 'config.json'), JSON.stringify({ port: wrong.port, bindTailscale: false }));
      expect(await asterism(other, 'status')).toEqual({ code: 1, stdout: '', stderr: notOurs(other, wrong.port) });
      expect(wrong.received.map((r) => r.method + ' ' + new URL(r.url, 'http://x').pathname)).toEqual(['GET /healthz']);
      expect(wrong.saw(tokensOf(other))).toEqual([]);
    } finally {
      await wrong.close();
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  test('a program that is not Asterism at all is named as such', async () => {
    const program = await startImpostor('not-asterism');
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-cli-impostor-'));
    try {
      fs.writeFileSync(path.join(other, 'config.json'), JSON.stringify({ port: program.port, bindTailscale: false }));
      expect(await asterism(other, 'status')).toEqual({
        code: 1,
        stdout: '',
        stderr: `asterism: port ${program.port} is used by another program; change "port" in ${path.join(other, 'config.json')}\n`,
      });
      expect(program.saw(tokensOf(other))).toEqual([]);
    } finally {
      await program.close();
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});
