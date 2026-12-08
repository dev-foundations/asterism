// The `asterism` command as a person runs it in a terminal: the real command, as its own
// process, against a service of its own. What it prints, and the exit code it ends with.
// (`asterism mcp`, which an agent runs, has mcp.test.ts. `start`, `open` and `stop` are not run
// here: they start or end a service.)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { APP_VERSION } from '../../src/daemon/daemon.ts';
import { freePort, startTestDaemon, type TestDaemon } from '../helpers.ts';

const MAIN = path.resolve(import.meta.dirname, '..', '..', 'src', 'daemon', 'main.ts');

interface Ended {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** `asterism <args>` with the data folder a user's own installation would be found in. */
function asterism(home: string, ...args: string[]): Promise<Ended> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, ...args], { env: { ...process.env, ASTERISM_HOME: home }, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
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
    // The same for a token the service does not take: the answer of another account's Asterism on this port.
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-cli-'));
    try {
      fs.writeFileSync(path.join(other, 'config.json'), JSON.stringify({ port: ctx.daemon.port, bindTailscale: false, uiToken: 'not-this-services-token' }));
      const refused = await asterism(other, 'status');
      expect([refused.code, refused.stdout]).toEqual([1, '']);
      expect(refused.stderr).toMatch(/^asterism: \/api\/(state|local): HTTP 401 .*\n$/);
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
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
