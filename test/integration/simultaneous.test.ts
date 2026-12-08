// Simultaneous connections: several viewers on one session, many sessions at once,
// and several event subscribers, all on real ConPTY sessions.
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { HostEvent } from '../../src/shared/protocol.ts';
import { TermClient, createSession, eventually, getSession, http, startTestDaemon, type TestDaemon } from '../helpers.ts';

let ctx: TestDaemon;

beforeAll(async () => {
  ctx = await startTestDaemon();
});

afterAll(async () => {
  await ctx?.cleanup();
});

describe('simultaneous connections', () => {
  test('two viewers of one session see the same output and can both type', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir });
    const a = await TermClient.direct(ctx.daemon, s.id);
    const b = await TermClient.direct(ctx.daemon, s.id);
    await a.waitFor('FIXTURE READY');
    await b.waitFor('FIXTURE READY');
    await eventually(async () => (await getSession(ctx.daemon, s.id)).clients === 2, 5_000, 'two clients');

    a.type('echo from-A\r');
    await a.waitFor('ECHO from-A');
    await b.waitFor('ECHO from-A');

    b.type('echo from-B\r');
    await a.waitFor('ECHO from-B');
    await b.waitFor('ECHO from-B');

    // Both views hold the same screen.
    expect(await a.screen()).toEqual(await b.screen());

    a.close();
    await eventually(async () => (await getSession(ctx.daemon, s.id)).clients === 1, 5_000, 'one client left');
    b.type('echo still-here\r');
    await b.waitFor('ECHO still-here');
    b.close();
  });

  test('the viewer the person is using decides the terminal size', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir, cols: 100, rows: 30 });
    const big = await TermClient.direct(ctx.daemon, s.id, { cols: 140, rows: 40 });
    await big.waitFor('FIXTURE READY');
    await eventually(async () => (await getSession(ctx.daemon, s.id)).cols === 140, 5_000, 'big size');

    const small = await TermClient.direct(ctx.daemon, s.id, { cols: 90, rows: 25 });
    await small.waitFor('SIZE 90x25');
    await eventually(() => big.term.cols === 90 && big.term.rows === 25, 5_000, 'big viewer follows the new size');

    // Typing in the first viewer makes it active again: its size wins.
    // (After the smaller size: the program already printed 140x40 once, when `big` attached.)
    big.type('echo back\r');
    await big.waitFor(/SIZE 90x25[\s\S]*SIZE 140x40/);
    await eventually(() => small.term.cols === 140, 5_000, 'small viewer follows');
    big.close();
    small.close();
  });

  test('a viewer in the UI that stops reading is brought up to date by the host; nobody keeps the whole output for it', async () => {
    const size = { cols: 100, rows: 30 };
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir, ...size });
    const reader = await TermClient.direct(ctx.daemon, s.id, size);
    const stalled = await TermClient.viaHub(ctx.daemon, ctx.daemon.config.machineId, s.id, size);
    const leaving = await TermClient.viaHub(ctx.daemon, ctx.daemon.config.machineId, s.id, size);
    for (const c of [reader, stalled, leaving]) await c.waitFor('FIXTURE READY');
    let received = 0;
    stalled.ws.on('message', (data) => (received += (data as Buffer).length));

    // A browser tab that is frozen, or a link that stalls: the socket stays open and nothing is read.
    stalled.ws.pause();
    leaving.ws.pause();
    const MiB = 1024 * 1024;
    reader.type('flood 64\r');
    await reader.waitFor('FLOOD DONE', 120_000);
    expect((await getSession(ctx.daemon, s.id)).clients).toBe(3);

    // One of them goes away while it is being held back: the host is told at once.
    leaving.ws.terminate();
    await eventually(async () => (await getSession(ctx.daemon, s.id)).clients === 2, 5_000, 'the viewer that left is detached on the host');

    // The other reads again. It is sent what was on its way when it stopped, then the screen
    // as it is now: not all 64 MiB. What was on its way is what the host and the hub each hold
    // for a viewer (4 MiB and 4 MiB) plus what the system's own socket buffers take on the two
    // hops between them, which Asterism does not set: on Linux each of those grows to 4-6 MiB,
    // and 17 to 21 MiB arrive in all. So the bound is well above that, and well below the flood.
    stalled.ws.resume();
    await stalled.waitFor('FLOOD DONE', 60_000);
    expect(stalled.messages.filter((m) => m.type === 'reset')).toHaveLength(1);
    expect(received).toBeLessThan(40 * MiB);
    expect(await stalled.screen()).toEqual(await reader.screen());
    reader.close();
    stalled.close();
    await http(ctx.daemon, 'DELETE', `/host/v1/sessions/${s.id}`);
  }, 240_000);

  test('six sessions run in parallel without crosstalk', async () => {
    const sessions = await Promise.all(
      Array.from({ length: 6 }, (_, i) => createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir, name: `parallel-${i}` })),
    );
    const clients = await Promise.all(sessions.map((s) => TermClient.direct(ctx.daemon, s.id)));
    await Promise.all(clients.map((c) => c.waitFor('FIXTURE READY')));
    clients.forEach((c, i) => c.type(`echo token-${i}-${sessions[i]!.id}\r`));
    await Promise.all(clients.map((c, i) => c.waitFor(`ECHO token-${i}-${sessions[i]!.id}`)));
    for (const [i, c] of clients.entries()) {
      const text = await c.text();
      for (let j = 0; j < clients.length; j++) if (j !== i) expect(text).not.toContain(`token-${j}-`);
    }
    const pids = new Set(sessions.map((s) => s.pid));
    expect(pids.size).toBe(6);
    clients.forEach((c) => c.close());
  });

  test('every event subscriber learns about session changes', async () => {
    const url = `ws://127.0.0.1:${ctx.daemon.port}/host/v1/events`;
    const headers = { authorization: `Bearer ${ctx.daemon.config.hostToken}` };
    const subscribers = [new WebSocket(url, { headers }), new WebSocket(url, { headers })];
    const seen = subscribers.map(() => new Map<string, string>());
    subscribers.forEach((ws, i) =>
      ws.on('message', (raw) => {
        const e = JSON.parse(raw.toString()) as HostEvent;
        if (e.type === 'session') seen[i]!.set(e.session.name, e.session.status);
        if (e.type === 'hello') for (const s of e.sessions) seen[i]!.set(s.name, s.status);
      }),
    );
    await Promise.all(
      subscribers.map(
        (ws) =>
          new Promise((resolve, reject) => {
            ws.once('open', resolve);
            ws.once('error', reject);
          }),
      ),
    );
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir, name: 'watched-session' });
    await eventually(() => seen.every((m) => m.get('watched-session') === 'running'), 10_000, 'both subscribers see it running');
    const c = await TermClient.direct(ctx.daemon, s.id);
    await c.waitFor('FIXTURE READY');
    c.type('exit 0\r');
    await eventually(() => seen.every((m) => m.get('watched-session') === 'exited'), 10_000, 'both subscribers see it exit');
    c.close();
    subscribers.forEach((ws) => ws.close());
  });
});
