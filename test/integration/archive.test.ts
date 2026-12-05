// Archive and delete. Archiving stops the program and takes the session out of the lists
// until it is restored; a session that is working is archived only with a confirmation.
// Deleting removes it for good.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { HostInfo, SessionInfo } from '../../src/shared/protocol.ts';
import type { Daemon } from '../../src/daemon/daemon.ts';
import { TermClient, createSession, eventually, getSession, http, isAlive, startTestDaemon, type TestDaemon } from '../helpers.ts';

let ctx: TestDaemon;

beforeAll(async () => {
  ctx = await startTestDaemon();
});

afterAll(async () => {
  await ctx?.cleanup();
});

type Answer = SessionInfo & { error?: string; code?: string };

const archive = (d: Daemon, id: string, force?: boolean) =>
  http<Answer>(d, 'POST', `/host/v1/sessions/${id}/archive`, { body: force === undefined ? {} : { force } });

const restore = (d: Daemon, id: string) => http<Answer>(d, 'POST', `/host/v1/sessions/${id}/restore`);

/** A fixture session printing a line every 150 ms: "Working" until it is told to stop. */
async function workingSession(d: Daemon, cwd: string, name?: string): Promise<{ s: SessionInfo; c: TermClient }> {
  const s = await createSession(d, { agentId: 'fixture', cwd, name });
  const c = await TermClient.direct(d, s.id);
  await c.waitFor('FIXTURE READY');
  c.type('count\r');
  await c.waitFor('TICK 2');
  await eventually(async () => (await getSession(d, s.id)).activity === 'busy', 10_000, 'session working');
  return { s, c };
}

describe('archiving sessions', () => {
  test('the host says it can archive, so a hub can tell it from older versions', async () => {
    const info = (await http<HostInfo>(ctx.daemon, 'GET', '/host/v1/info')).body;
    expect(info.features).toContain('archive');
  });

  test('a working session is not archived without a confirmation; with one it is archived and its program stopped', async () => {
    const { s, c } = await workingSession(ctx.daemon, ctx.workDir);
    const refused = await archive(ctx.daemon, s.id);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('session-working');
    expect((await getSession(ctx.daemon, s.id)).archivedAt).toBeUndefined();
    expect(isAlive(s.pid!)).toBe(true);

    const done = await archive(ctx.daemon, s.id, true);
    expect(done.status).toBe(200);
    expect(done.body.archivedAt).toBeGreaterThan(0);
    const stopped = await eventually(async () => {
      const info = await getSession(ctx.daemon, s.id);
      return info.status === 'exited' ? info : undefined;
    }, 15_000, 'program stopped');
    expect(stopped.exitReason).toBe('Stopped when it was archived');
    expect(isAlive(s.pid!)).toBe(false);
    c.close();
  });

  test('an idle session is archived at once, and restore brings it back stopped with its screen', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir });
    const c = await TermClient.direct(ctx.daemon, s.id);
    await c.waitFor('FIXTURE READY');
    c.type('echo before-archive\r');
    await c.waitFor('ECHO before-archive');
    await eventually(async () => (await getSession(ctx.daemon, s.id)).activity === 'idle', 10_000, 'session idle');

    const done = await archive(ctx.daemon, s.id);
    expect(done.status).toBe(200);
    expect(done.body.archivedAt).toBeGreaterThan(0);
    await eventually(async () => (await getSession(ctx.daemon, s.id)).status === 'exited', 15_000, 'program stopped');
    expect(isAlive(s.pid!)).toBe(false);
    c.close();

    const back = await restore(ctx.daemon, s.id);
    expect(back.status).toBe(200);
    expect(back.body.archivedAt).toBeUndefined();
    expect(back.body.status).toBe('exited');
    const again = await TermClient.direct(ctx.daemon, s.id);
    await again.waitFor('ECHO before-archive');
    again.close();
  });

  test('a stopped session is archived at once, and restarting an archived session brings it back', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir });
    await http(ctx.daemon, 'POST', `/host/v1/sessions/${s.id}/terminate`);
    expect((await getSession(ctx.daemon, s.id)).status).toBe('exited');
    expect((await archive(ctx.daemon, s.id)).status).toBe(200);

    // A hub before 0.5 shows an archived session as a stopped one, with Restart.
    const restarted = await http<Answer>(ctx.daemon, 'POST', `/host/v1/sessions/${s.id}/restart`);
    expect(restarted.status).toBe(200);
    expect(restarted.body.archivedAt).toBeUndefined();
    expect(restarted.body.status).toBe('running');
    expect((await http(ctx.daemon, 'DELETE', `/host/v1/sessions/${s.id}`)).status).toBe(204);
  });

  test('through the hub: the same confirmation rule, restore, and delete for good', async () => {
    const mid = ctx.daemon.config.machineId;
    const { s, c } = await workingSession(ctx.daemon, ctx.workDir, 'via-hub-archive');
    const base = `/api/machines/${mid}/sessions/${s.id}`;
    const refused = await http<Answer>(ctx.daemon, 'POST', `${base}/archive`, { body: {} });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('session-working');
    expect((await http<Answer>(ctx.daemon, 'POST', `${base}/archive`, { body: { force: true } })).status).toBe(200);
    // The hub's state carries the archive mark, which is what the UI filters on.
    const archivedInState = await eventually(async () => {
      const state = (await http<{ machines: { id: string; sessions: SessionInfo[] }[] }>(ctx.daemon, 'GET', '/api/state')).body;
      return state.machines.find((m) => m.id === mid)?.sessions.find((x) => x.id === s.id)?.archivedAt;
    }, 10_000, 'archive mark in the hub state');
    expect(archivedInState).toBeGreaterThan(0);
    c.close();

    // The status too: an error answer has no archive mark either.
    const restored = await http<Answer>(ctx.daemon, 'POST', `${base}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.archivedAt).toBeUndefined();
    expect((await http(ctx.daemon, 'DELETE', base)).status).toBe(204);
    expect((await http(ctx.daemon, 'GET', `/host/v1/sessions/${s.id}`)).status).toBe(404);
  });

  test('archived sessions, temporary ones included, survive a daemon restart', async () => {
    const own = await startTestDaemon();
    const kept = await createSession(own.daemon, { agentId: 'fixture', cwd: own.workDir, name: 'kept' });
    const temp = await createSession(own.daemon, { agentId: 'fixture', cwd: own.workDir, name: 'temporary', persistent: false });
    for (const s of [kept, temp]) expect((await archive(own.daemon, s.id, true)).status).toBe(200);
    await eventually(async () => (await Promise.all([kept, temp].map((s) => getSession(own.daemon, s.id)))).every((s) => s.status === 'exited'), 15_000, 'both stopped');
    await own.close();

    // On a new port: a pooled keep-alive connection to the old one would be reset.
    const again = await startTestDaemon({ home: own.home });
    try {
      const list = (await http<SessionInfo[]>(again.daemon, 'GET', '/host/v1/sessions')).body;
      expect(list.map((s) => s.name).sort()).toEqual(['kept', 'temporary']);
      expect(list.every((s) => (s.archivedAt ?? 0) > 0 && s.status === 'exited')).toBe(true);
    } finally {
      await again.cleanup();
    }
  });
});
