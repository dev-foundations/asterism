// Session persistence: programs keep running with no viewer attached, and a viewer that
// comes back (directly or through the hub) finds the same process and the same screen.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { HubState, SessionInfo } from '../../src/shared/protocol.ts';
import { SHELL_PROMPT, TermClient, createSession, eventually, getSession, http, isAlive, sleep, startTestDaemon, type TestDaemon } from '../helpers.ts';

let ctx: TestDaemon;

beforeAll(async () => {
  ctx = await startTestDaemon();
});

afterAll(async () => {
  await ctx?.cleanup();
});

function lastTick(text: string): number {
  const ticks = [...text.matchAll(/TICK (\d+)/g)].map((m) => Number(m[1]));
  return ticks.length ? Math.max(...ticks) : 0;
}

describe('persistence after disconnection', () => {
  test('the program keeps running while nobody is connected, and reattaching finds the same process', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir });
    const first = await TermClient.direct(ctx.daemon, s.id);
    await first.waitFor('FIXTURE READY');
    first.type('count\r');
    await first.waitFor('TICK 3');
    const seenBefore = lastTick(await first.text());

    first.kill(); // abrupt: no close handshake, like a crashed browser or a dropped network
    await eventually(async () => (await getSession(ctx.daemon, s.id)).clients === 0, 10_000, 'viewer detached');
    await sleep(1_500);
    const info = await getSession(ctx.daemon, s.id);
    expect(info.status).toBe('running');
    expect(info.pid).toBe(s.pid);
    expect(isAlive(s.pid!)).toBe(true);

    const second = await TermClient.direct(ctx.daemon, s.id);
    // The restored screen already contains ticks produced while nobody was watching.
    const restored = lastTick(await second.text());
    expect(restored).toBeGreaterThan(seenBefore + 5);
    await second.waitFor(`TICK ${restored + 3}`);
    second.type('stop\r');
    await second.waitFor('STOPPED');
    second.close();
  });

  test('shell state survives a disconnect: same shell process, same variables', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'ps', cwd: ctx.workDir, cols: 120, rows: 30 });
    const first = await TermClient.direct(ctx.daemon, s.id, { cols: 120, rows: 30 });
    await first.waitFor(SHELL_PROMPT, 30_000);
    const windows = process.platform === 'win32';
    first.type(windows ? '$session = "persist-" + (6*7) + "-" + $PID\r' : 'session="persist-$((6*7))-$$"\r');
    await sleep(500);
    first.kill();
    await eventually(async () => (await getSession(ctx.daemon, s.id)).clients === 0, 10_000, 'viewer detached');

    const second = await TermClient.direct(ctx.daemon, s.id, { cols: 120, rows: 30 });
    // The command typed before the disconnect is still on screen.
    await second.waitFor(windows ? '$session = "persist-"' : 'session="persist-');
    second.type(windows ? '$session\r' : 'echo "$session"\r');
    await second.waitFor(`persist-42-${s.pid}`);
    second.close();
    await http(ctx.daemon, 'DELETE', `/host/v1/sessions/${s.id}`);
  });

  test('a reattaching viewer gets exactly the screen and scrollback the first one had', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir, cols: 100, rows: 30 });
    const first = await TermClient.direct(ctx.daemon, s.id, { cols: 100, rows: 30 });
    await first.waitFor('FIXTURE READY');
    first.type('color\r');
    first.type('count 10\r');
    await first.waitFor('TICK 60');
    first.type('stop\r');
    await first.waitFor('STOPPED');
    await sleep(300);
    const before = await first.lines();
    first.close();

    const second = await TermClient.direct(ctx.daemon, s.id, { cols: 100, rows: 30 });
    await second.waitFor('STOPPED');
    const after = await second.lines();
    const trim = (l: string[]) => l.join('\n').replace(/\n+$/, '');
    expect(trim(after)).toBe(trim(before));
    const orange = await second.cellOf('ORANGE');
    expect(orange?.getFgColor()).toBe(0xff6400);
    second.close();
  });

  test('through the hub: a dropped UI connection does not end the session', async () => {
    const machineId = ctx.daemon.config.machineId;
    const created = await http<{ id: string; pid: number }>(ctx.daemon, 'POST', `/api/machines/${machineId}/sessions`, {
      body: { agentId: 'fixture', cwd: ctx.workDir, name: 'via-hub' },
    });
    expect(created.status).toBe(200);
    const id = created.body.id;
    const first = await TermClient.viaHub(ctx.daemon, machineId, id);
    await first.waitFor('FIXTURE READY');
    first.type('count\r');
    await first.waitFor('TICK 2');
    first.kill();
    await eventually(async () => (await getSession(ctx.daemon, id)).clients === 0, 10_000, 'proxied viewer detached on the host');
    await sleep(800);
    expect((await getSession(ctx.daemon, id)).status).toBe('running');

    const second = await TermClient.viaHub(ctx.daemon, machineId, id);
    const n = lastTick(await second.text());
    await second.waitFor(`TICK ${n + 2}`);
    expect(isAlive(created.body.pid)).toBe(true);
    second.close();
  });

  test('ephemeral sessions end on their own once the last viewer leaves', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir, persistent: false });
    const c = await TermClient.direct(ctx.daemon, s.id);
    await c.waitFor('FIXTURE READY');
    c.close();
    // Grace period is 15 s so a page reload does not lose the session.
    await sleep(3_000);
    expect((await getSession(ctx.daemon, s.id)).status).toBe('running');
    await eventually(async () => (await http(ctx.daemon, 'GET', `/host/v1/sessions/${s.id}`)).status === 404, 25_000, 'ephemeral session removed');
    expect(isAlive(s.pid!)).toBe(false);
  });
});

describe('daemon restart', () => {
  test('session records survive a daemon restart and can be relaunched', async () => {
    const own = await startTestDaemon();
    const s = await createSession(own.daemon, { agentId: 'fixture', cwd: own.workDir, name: 'survivor' });
    const port = own.daemon.port;
    await own.close();
    expect(isAlive(s.pid!)).toBe(false);

    const again = await startTestDaemon({ home: own.home, port });
    try {
      // The first request can go out on fetch's pooled keep-alive connection to the old
      // daemon, which closed it a moment earlier: Node's fetch misses that close when a child
      // process exited just before (every time on Linux). Retry until the new daemon answers.
      const info = await eventually(() => getSession(again.daemon, s.id), 5_000, 'the restarted daemon');
      expect(info.name).toBe('survivor');
      expect(info.status).toBe('exited');
      expect(info.exitReason).toMatch(/service stopped/);
      const restarted = await http<{ status: string }>(again.daemon, 'POST', `/host/v1/sessions/${s.id}/restart`);
      expect(restarted.body.status).toBe('running');
      const c = await TermClient.direct(again.daemon, s.id);
      await c.waitFor('FIXTURE READY');
      c.close();
    } finally {
      await again.cleanup();
    }
  });

  test('sessions.json is written when something saved changes, not at every change of status', async () => {
    const own = await startTestDaemon();
    try {
      const file = path.join(own.home, 'sessions.json');
      const stamp = () => {
        const st = fs.statSync(file, { bigint: true });
        return `${st.ino}:${st.mtimeNs}`;
      };
      const s = await createSession(own.daemon, { agentId: 'fixture', cwd: own.workDir, name: 'kept' });
      const c = await TermClient.direct(own.daemon, s.id);
      await c.waitFor('FIXTURE READY');
      await eventually(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(s.id), 5_000, 'the first save');
      await sleep(700); // a save still pending is on disk by now
      const before = stamp();
      // Output (busy, then idle) and a second viewer change the session's status; none of it is saved.
      c.type('echo hi\r');
      await c.waitFor('ECHO hi');
      const other = await TermClient.direct(own.daemon, s.id);
      other.close();
      await sleep(1_200);
      expect(stamp()).toBe(before);
      // A new name is.
      await http(own.daemon, 'PATCH', `/host/v1/sessions/${s.id}`, { body: { name: 'renamed' } });
      await eventually(() => fs.readFileSync(file, 'utf8').includes('renamed'), 5_000, 'the new name on disk');
      expect(stamp()).not.toBe(before);
      c.close();
    } finally {
      await own.cleanup();
    }
  });
});

describe('a saved list that cannot be used', () => {
  /** A data folder that holds these files before the service starts. */
  function homeWith(files: Record<string, string>): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-test-'));
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(home, name), text);
    return home;
  }

  async function startIn(home: string): Promise<TestDaemon> {
    try {
      return await startTestDaemon({ home });
    } catch (err) {
      fs.rmSync(home, { recursive: true, force: true });
      throw err;
    }
  }

  const read = (file: string) => fs.readFileSync(file, 'utf8');
  /** The copies of `name` kept as `<name>.bad-<time>`, read. */
  const keptAside = (home: string, name: string) =>
    fs
      .readdirSync(home)
      .filter((f) => f.startsWith(`${name}.bad-`))
      .map((f) => read(path.join(home, f)));

  /** A session record as the service writes it. */
  const record = (id: string, name: string) => ({
    meta: { id, name, agentId: 'fixture', agentName: 'Fixture TUI', agentKind: 'agent', cwd: os.tmpdir(), args: [], group: '', persistent: true, createdAt: 1 },
    cols: 80,
    rows: 24,
    exitCode: 0,
    exitReason: 'Exited',
    exitedAt: 2,
    wasRunning: false,
  });

  test('a sessions.json cut short is kept aside, never written over', async () => {
    const text = JSON.stringify([record('cut-short', 'half a file')]).slice(0, 60); // as a power failure can leave it
    const own = await startIn(homeWith({ 'sessions.json': text }));
    try {
      const file = path.join(own.home, 'sessions.json');
      const s = await createSession(own.daemon, { agentId: 'fixture', cwd: own.workDir, name: 'new' });
      await eventually(() => fs.existsSync(file) && read(file).includes(s.id), 5_000, 'the first save');
      expect(keptAside(own.home, 'sessions.json')).toEqual([text]);
      expect(read(path.join(own.home, 'logs', 'daemon.log'))).toMatch(/sessions\.json could not be used as it was: kept as sessions\.json\.bad-.*not valid JSON/);
    } finally {
      await own.cleanup();
    }
  });

  test('lists of the wrong shape no longer stop the service from starting', async () => {
    const machine = { id: 'kept-machine', name: 'kept', host: '127.0.0.1', port: 9, token: 'kept-token', addedAt: 1 };
    const machines = JSON.stringify([null, machine, { id: 'no-token', name: 'half', host: '127.0.0.1', port: 9, addedAt: 1 }]);
    const own = await startIn(homeWith({ 'sessions.json': '{}', 'machines.json': machines }));
    try {
      const state = await http<HubState>(own.daemon, 'GET', '/api/state');
      expect(state.body.machines.filter((m) => !m.isLocal).map((m) => m.id)).toEqual(['kept-machine']);
      // Not a list at all: moved aside; the next save starts the file again.
      expect(fs.existsSync(path.join(own.home, 'sessions.json'))).toBe(false);
      expect(keptAside(own.home, 'sessions.json')).toEqual(['{}']);
      // Two entries it cannot use: the file is kept as it was, then saved once without them.
      expect(keptAside(own.home, 'machines.json')).toEqual([machines]);
      const now = JSON.parse(read(path.join(own.home, 'machines.json'))) as { id: string; isLocal?: boolean }[];
      expect(now.filter((m) => !m.isLocal).map((m) => m.id)).toEqual(['kept-machine']);
      expect(now).toHaveLength(2);
    } finally {
      await own.cleanup();
    }
  });

  test('sessions are restored one by one: one that cannot be is dropped, the file kept as it was', async () => {
    const broken = record('bad-args', 'broken');
    // Records a hub could not read: restored, they would run here and be listed nowhere.
    const { createdAt: _createdAt, ...noDate } = record('no-date', 'edited by hand').meta;
    const unlisted = [
      { ...record('no-date', 'edited by hand'), meta: noDate },
      { ...record('odd-date', 'edited by hand'), meta: { ...record('odd-date', 'edited by hand').meta, createdAt: 'yesterday' } },
      { ...record('no-kind', 'edited by hand'), meta: { ...record('no-kind', 'edited by hand').meta, agentKind: undefined } },
      record('two words', 'an id no version made'),
    ];
    const text = JSON.stringify([record('kept-session', 'kept'), null, { ...broken, meta: { ...broken.meta, args: 'not a list' } }, ...unlisted]);
    const own = await startIn(homeWith({ 'sessions.json': text }));
    try {
      expect((await getSession(own.daemon, 'kept-session')).name).toBe('kept');
      expect((await http(own.daemon, 'GET', '/host/v1/sessions/bad-args')).status).toBe(404);
      // What this machine has is what its hub lists: nothing was left out on the way.
      expect((await http<SessionInfo[]>(own.daemon, 'GET', '/host/v1/sessions')).body.map((s) => s.id)).toEqual(['kept-session']);
      const listed = await eventually(async () => {
        const local = (await http<HubState>(own.daemon, 'GET', '/api/state')).body.machines.find((m) => m.isLocal);
        return local?.status === 'online' ? local : undefined;
      }, 10_000, 'this computer is online');
      expect(listed.sessions.map((s) => s.id)).toEqual(['kept-session']);
      expect(read(path.join(own.home, 'logs', 'daemon.log'))).not.toMatch(/sent something this version cannot read/);
      expect(keptAside(own.home, 'sessions.json')).toEqual([text]);
      // Saved once without them, so the next start finds only what it can use.
      const file = path.join(own.home, 'sessions.json');
      await eventually(() => read(file) !== text, 5_000, 'the list saved without them');
      expect((JSON.parse(read(file)) as { meta: { id: string } }[]).map((s) => s.meta.id)).toEqual(['kept-session']);
    } finally {
      await own.cleanup();
    }
  });

  test.runIf(process.platform === 'win32')('a machines.json it cannot write over does not stop the start either', async () => {
    const machines = JSON.stringify([null, { id: 'kept-machine', name: 'kept', host: '127.0.0.1', port: 9, token: 'kept-token', addedAt: 1 }]);
    const home = homeWith({ 'machines.json': machines });
    // Read-only: Windows lets it be read and copied, and refuses to replace it.
    fs.chmodSync(path.join(home, 'machines.json'), 0o444);
    const own = await startIn(home);
    try {
      const state = await http<HubState>(own.daemon, 'GET', '/api/state');
      expect(state.body.machines.filter((m) => !m.isLocal).map((m) => m.id)).toEqual(['kept-machine']);
      expect(read(path.join(home, 'machines.json'))).toBe(machines);
      expect(keptAside(home, 'machines.json')).toEqual([machines]);
      expect(read(path.join(home, 'logs', 'daemon.log'))).toMatch(/could not save the machine list/);
    } finally {
      await own.cleanup();
    }
  });

  // libuv opens a file with no sharing when given this flag (Windows only): reading, moving and
  // copying it then fail with EBUSY, as with a file an antivirus or a backup program holds.
  const UV_FS_O_EXLOCK = 0x10000000;

  test.runIf(process.platform === 'win32')('a sessions.json another program holds at the start is kept aside before it is written over', async () => {
    const text = JSON.stringify([record('held', 'held at the start')]);
    const home = homeWith({ 'sessions.json': text });
    const file = path.join(home, 'sessions.json');
    let held: number | undefined = fs.openSync(file, fs.constants.O_RDONLY | UV_FS_O_EXLOCK);
    let own: TestDaemon | undefined;
    try {
      own = await startTestDaemon({ home });
      expect((await http(own.daemon, 'GET', '/host/v1/sessions/held')).status).toBe(404);
      // A save while it is held writes nothing.
      const first = await createSession(own.daemon, { agentId: 'fixture', cwd: own.workDir, name: 'while held' });
      await sleep(1_200);
      fs.closeSync(held);
      held = undefined;
      expect(read(file)).toBe(text);
      // The first save after it is let go keeps it aside, then writes.
      await http(own.daemon, 'PATCH', `/host/v1/sessions/${first.id}`, { body: { name: 'after' } });
      await eventually(() => read(file).includes(first.id), 5_000, 'the first save after');
      expect(keptAside(home, 'sessions.json')).toEqual([text]);
      const log = read(path.join(home, 'logs', 'daemon.log'));
      expect(log.match(/could not be used, nor kept aside/g)).toHaveLength(1);
    } finally {
      if (held !== undefined) fs.closeSync(held);
      if (own) await own.cleanup();
      else fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
