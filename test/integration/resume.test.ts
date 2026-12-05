// Resume: a stopped Claude Code or Codex session continues its own conversation, never "the
// latest in this folder", or opens the agent's own list when Asterism does not know it. The fake
// agent (test/fixtures/fake-agent.mjs) keeps its conversations the way the real CLIs do.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { CreateSessionRequest, HostInfo, HubState, SessionInfo } from '../../src/shared/protocol.ts';
import type { Daemon } from '../../src/daemon/daemon.ts';
import { TermClient, createSession, eventually, fakeAgentProfiles, getSession, http, startTestDaemon, type TestDaemon } from '../helpers.ts';

let ctx: TestDaemon;
let agentHome: string;

function newHome(): { home: string; agentHome: string; agents: Record<string, unknown>[] } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-resume-'));
  const agentHome = path.join(home, 'agent-home');
  fs.mkdirSync(agentHome, { recursive: true });
  return { home, agentHome, agents: fakeAgentProfiles(home, agentHome) };
}

beforeAll(async () => {
  const h = newHome();
  agentHome = h.agentHome;
  ctx = await startTestDaemon({ home: h.home, agentHome: h.agentHome, agents: h.agents });
});

afterAll(async () => {
  await ctx?.cleanup();
});

type Answer = SessionInfo & { error?: string; code?: string };

/** Wide enough that the fake agent's first line is never wrapped. */
const create = (d: Daemon, req: CreateSessionRequest) => createSession(d, { cols: 250, ...req });

const restart = (d: Daemon, id: string, mode?: 'resume' | 'new') =>
  http<Answer>(d, 'POST', `/host/v1/sessions/${id}/restart`, mode ? { body: { mode } } : {});

async function stop(d: Daemon, id: string): Promise<SessionInfo> {
  await http(d, 'POST', `/host/v1/sessions/${id}/terminate`);
  return eventually(async () => {
    const s = await getSession(d, id);
    return s.status === 'exited' ? s : undefined;
  }, 15_000, 'session stopped');
}

let folders = 0;
/** A folder of its own per test, so that conversations of other tests never mix in. */
function folder(): string {
  const p = path.join(ctx.workDir, `f${++folders}`);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

interface Launch {
  run: string;
  conversation: string;
  args: string[];
}

/**
 * The fake agent's latest launch in this session, once it differs from `after`. (On Windows a
 * new console clears the screen, so only the latest launch is certain to be visible.)
 */
async function launch(c: TermClient, after?: Launch): Promise<Launch> {
  return eventually(
    async () => {
      const text = (await c.lines()).join('\n');
      const all = [...text.matchAll(/FAKE (?:CLAUDE|CODEX) READY run=(\w+) conversation=(\S+) args=(\[[^\]\n]*\])/g)];
      const m = all[all.length - 1];
      if (!m || m[1] === after?.run) return undefined;
      return { run: m[1]!, conversation: m[2]!, args: JSON.parse(m[3]!) as string[] };
    },
    20_000,
    'a new launch',
  );
}

const shape = (l: Launch) => ({ conversation: l.conversation, args: l.args });

async function say(c: TermClient, l: Launch, text: string): Promise<void> {
  c.type(`${text}\r`);
  await c.waitFor(`MESSAGE in ${l.conversation}`);
}

async function resumeMode(d: Daemon, id: string, mode: SessionInfo['resume'], timeoutMs = 15_000): Promise<void> {
  await eventually(async () => (await getSession(d, id)).resume === mode, timeoutMs, `resume = ${mode}`);
}

/** The fake agents cannot start at all while this lasts (a mistake in their settings, a broken update). */
async function whileBroken(during: () => Promise<void>): Promise<void> {
  const flag = path.join(agentHome, 'broken');
  fs.writeFileSync(flag, '');
  try {
    await during();
  } finally {
    fs.rmSync(flag, { force: true });
  }
}

const stoppedAgain = (d: Daemon, id: string) =>
  eventually(async () => {
    const s = await getSession(d, id);
    return s.status === 'exited' ? s : undefined;
  }, 15_000, 'the program ended');

describe('resuming Claude Code', () => {
  test('the host says it can resume; an agent session tells what Resume will do, a shell has no Resume', async () => {
    const info = (await http<HostInfo>(ctx.daemon, 'GET', '/host/v1/info')).body;
    expect(info.features).toContain('resume');
    const shell = await create(ctx.daemon, { agentId: 'ps', cwd: folder() });
    expect(shell.resume).toBeUndefined();
    await stop(ctx.daemon, shell.id);
    const again = await restart(ctx.daemon, shell.id, 'resume');
    expect(again.status).toBe(200);
    expect(again.body.args).toEqual([]);
    await stop(ctx.daemon, shell.id);
  });

  test('each session continues its own conversation, even two in the same folder', async () => {
    const cwd = folder();
    const a = await create(ctx.daemon, { agentId: 'claude', cwd });
    const b = await create(ctx.daemon, { agentId: 'claude', cwd });
    const ca = await TermClient.direct(ctx.daemon, a.id);
    const cb = await TermClient.direct(ctx.daemon, b.id);
    const la = await launch(ca);
    const lb = await launch(cb);
    // Asterism gave each one an id of its own, with Claude Code's documented --session-id.
    expect(la.args).toEqual(['--session-id', la.conversation]);
    expect(lb.args).toEqual(['--session-id', lb.conversation]);
    expect(la.conversation).not.toBe(lb.conversation);
    expect((await getSession(ctx.daemon, a.id)).resume).toBe('exact');

    await say(ca, la, 'hello from a');
    await say(cb, lb, 'hello from b');
    await resumeMode(ctx.daemon, a.id, 'exact');
    await stop(ctx.daemon, a.id);
    await stop(ctx.daemon, b.id);

    expect((await restart(ctx.daemon, b.id, 'resume')).status).toBe(200);
    expect((await restart(ctx.daemon, a.id, 'resume')).status).toBe(200);
    expect(shape(await launch(ca, la))).toEqual({ conversation: la.conversation, args: ['--resume', la.conversation] });
    expect(shape(await launch(cb, lb))).toEqual({ conversation: lb.conversation, args: ['--resume', lb.conversation] });
    for (const s of [a, b]) await stop(ctx.daemon, s.id);
    ca.close();
    cb.close();
  });

  test('a session nobody typed in: Resume tries its conversation, and when Claude Code has none, starts afresh quietly', async () => {
    const s = await create(ctx.daemon, { agentId: 'claude', cwd: folder() });
    const c = await TermClient.direct(ctx.daemon, s.id);
    const first = await launch(c);
    await stop(ctx.daemon, s.id);
    expect((await getSession(ctx.daemon, s.id)).resume).toBe('exact');
    await restart(ctx.daemon, s.id, 'resume');
    // `--resume <id>` ends at once ("No conversation found"); then a new conversation, new id.
    const second = await launch(c, first);
    expect(second.args).toEqual(['--session-id', second.conversation]);
    expect(second.conversation).not.toBe(first.conversation);
    const after = await getSession(ctx.daemon, s.id);
    expect(after.resumeFailedAt).toBeUndefined(); // nothing was lost: no notice
    expect(after.resume).toBe('exact');
    await stop(ctx.daemon, s.id);
    c.close();
  });

  test('a message that came without a keystroke here (Remote Control) is continued too', async () => {
    const s = await create(ctx.daemon, { agentId: 'claude', cwd: folder() });
    const c = await TermClient.direct(ctx.daemon, s.id);
    const first = await launch(c);
    // Claude Code wrote the conversation, though nothing was typed in this session.
    const transcript = path.join(agentHome, '.claude', 'projects', 'fake', `${first.conversation}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{"type":"user","text":"sent from the phone"}\n');
    await stop(ctx.daemon, s.id);
    await restart(ctx.daemon, s.id, 'resume');
    expect(shape(await launch(c, first))).toEqual({ conversation: first.conversation, args: ['--resume', first.conversation] });
    await stop(ctx.daemon, s.id);
    c.close();
  });

  test('a conversation changed inside Claude Code is followed; when it cannot be continued, its list opens', async () => {
    const s = await create(ctx.daemon, { agentId: 'claude', cwd: folder() });
    const c = await TermClient.direct(ctx.daemon, s.id);
    const first = await launch(c);
    await say(c, first, 'first message');
    // /clear: a new, empty conversation. Asterism reads the new id from Claude Code's record.
    c.type('clear\r');
    await c.waitFor('CLEARED conversation=');
    await stop(ctx.daemon, s.id);
    const stopped = await getSession(ctx.daemon, s.id);
    expect(stopped.resume).toBe('exact');
    expect(stopped.resumeFailedAt).toBeUndefined();

    await restart(ctx.daemon, s.id, 'resume');
    // That conversation has no message, so Claude Code refuses it at once ("No conversation
    // found"), and Asterism opens Claude Code's list instead of guessing.
    const listed = await launch(c, first);
    expect(listed.args).toEqual(['--resume']);
    await c.waitFor('PICKER');
    const failed = await getSession(ctx.daemon, s.id);
    expect(failed.resumeFailedAt).toBeGreaterThan(0);
    // Forgotten once the list has stayed up (an agent that cannot start at all ends at once again).
    await resumeMode(ctx.daemon, s.id, 'list', 25_000);

    // Choosing a conversation there is followed too.
    c.type(`pick ${first.conversation}\r`);
    await c.waitFor(`PICKED ${first.conversation}`);
    await resumeMode(ctx.daemon, s.id, 'exact');
    await stop(ctx.daemon, s.id);
    await restart(ctx.daemon, s.id, 'resume');
    expect(shape(await launch(c, listed))).toEqual({ conversation: first.conversation, args: ['--resume', first.conversation] });
    await stop(ctx.daemon, s.id);
    c.close();
  });

  test('an agent that cannot start at all keeps its conversation for the next Resume', async () => {
    const s = await create(ctx.daemon, { agentId: 'claude', cwd: folder() });
    const c = await TermClient.direct(ctx.daemon, s.id);
    const first = await launch(c);
    await say(c, first, 'worth keeping');
    await stop(ctx.daemon, s.id);
    await whileBroken(async () => {
      await restart(ctx.daemon, s.id, 'resume');
      // Continuing it ends at once, and so does the list opened in its place.
      await c.waitFor('BROKEN args=["--resume"]');
      expect((await stoppedAgain(ctx.daemon, s.id)).resume).toBe('exact');
    });
    // The agent works again: Resume continues that conversation.
    await restart(ctx.daemon, s.id, 'resume');
    expect(shape(await launch(c, first))).toEqual({ conversation: first.conversation, args: ['--resume', first.conversation] });
    await stop(ctx.daemon, s.id);
    c.close();
  });

  test('an agent that cannot start at all keeps even a conversation nobody typed in', async () => {
    const s = await create(ctx.daemon, { agentId: 'claude', cwd: folder() });
    const c = await TermClient.direct(ctx.daemon, s.id);
    const first = await launch(c);
    // Remote Control wrote to it, though nothing was typed here.
    const transcript = path.join(agentHome, '.claude', 'projects', 'fake', `${first.conversation}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{"type":"user","text":"sent from the phone"}\n');
    await stop(ctx.daemon, s.id);
    await whileBroken(async () => {
      await restart(ctx.daemon, s.id, 'resume');
      // Continuing it ends at once, and so does the new conversation started in its place.
      await c.waitFor('BROKEN args=["--session-id"');
      await stoppedAgain(ctx.daemon, s.id);
    });
    await restart(ctx.daemon, s.id, 'resume');
    expect(shape(await launch(c, first))).toEqual({ conversation: first.conversation, args: ['--resume', first.conversation] });
    await stop(ctx.daemon, s.id);
    c.close();
  });

  test('New conversation starts another one and drops the arguments that pick a conversation', async () => {
    const s = await create(ctx.daemon, { agentId: 'claude', cwd: folder(), args: ['--continue', '--model', 'opus'] });
    const c = await TermClient.direct(ctx.daemon, s.id);
    // Arguments that choose a conversation are used as typed: no id of Asterism's.
    const first = await launch(c);
    expect(first.args).toEqual(['--continue', '--model', 'opus']);
    await stop(ctx.daemon, s.id);
    const answer = await restart(ctx.daemon, s.id, 'new');
    expect(answer.body.args).toEqual(['--continue', '--model', 'opus']); // what the session was created with
    const fresh = await launch(c, first);
    expect(fresh.args).toEqual(['--model', 'opus', '--session-id', fresh.conversation]);
    await stop(ctx.daemon, s.id);
    c.close();
  });

  test('without a mode (a hub before 0.7.0) the program starts as before; the hub passes the mode on', async () => {
    const s = await create(ctx.daemon, { agentId: 'claude', cwd: folder() });
    const c = await TermClient.direct(ctx.daemon, s.id);
    const first = await launch(c);
    await say(c, first, 'hello');
    await stop(ctx.daemon, s.id);
    const old = await restart(ctx.daemon, s.id);
    expect(old.status).toBe(200);
    const second = await launch(c, first);
    expect(second.args).toEqual(['--session-id', second.conversation]);
    expect(second.conversation).not.toBe(first.conversation);
    await say(c, second, 'hello again');
    await stop(ctx.daemon, s.id);

    const state = (await http<HubState>(ctx.daemon, 'GET', '/api/state')).body;
    const viaHub = await http<Answer>(ctx.daemon, 'POST', `/api/machines/${state.localMachineId}/sessions/${s.id}/restart`, { body: { mode: 'resume' } });
    expect(viaHub.status).toBe(200);
    expect(shape(await launch(c, second))).toEqual({ conversation: second.conversation, args: ['--resume', second.conversation] });
    await stop(ctx.daemon, s.id);
    c.close();
  });
});

describe('resuming Codex', () => {
  test('Codex writes its conversation at the first message; Resume continues that one', async () => {
    const s = await create(ctx.daemon, { agentId: 'codex', cwd: folder() });
    const c = await TermClient.direct(ctx.daemon, s.id);
    const first = await launch(c);
    expect(first.args).toEqual([]); // Codex cannot be given an id
    await say(c, first, 'hello codex');
    await stop(ctx.daemon, s.id);
    expect((await getSession(ctx.daemon, s.id)).resume).toBe('exact');
    await restart(ctx.daemon, s.id, 'resume');
    // `resume` is a subcommand: it goes first.
    expect(shape(await launch(c, first))).toEqual({ conversation: first.conversation, args: ['resume', first.conversation] });
    await stop(ctx.daemon, s.id);
    c.close();
  });

  test('nothing typed: Codex starts afresh; a conversation that is gone: Codex opens its list', async () => {
    const quiet = await create(ctx.daemon, { agentId: 'codex', cwd: folder() });
    const cq = await TermClient.direct(ctx.daemon, quiet.id);
    const q1 = await launch(cq);
    await stop(ctx.daemon, quiet.id);
    await restart(ctx.daemon, quiet.id, 'resume');
    expect((await launch(cq, q1)).args).toEqual([]);
    await stop(ctx.daemon, quiet.id);
    cq.close();

    const s = await create(ctx.daemon, { agentId: 'codex', cwd: folder() });
    const c = await TermClient.direct(ctx.daemon, s.id);
    const first = await launch(c);
    await say(c, first, 'hello');
    await stop(ctx.daemon, s.id);
    // The conversation file is deleted (or moved by a Codex update).
    const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const f of walk(path.join(agentHome, '.codex', 'sessions'))) if (f.includes(first.conversation)) fs.rmSync(f);
    await restart(ctx.daemon, s.id, 'resume');
    const listed = await launch(c, first);
    expect(listed.args).toEqual(['resume']);
    await c.waitFor('PICKER');
    expect((await getSession(ctx.daemon, s.id)).resumeFailedAt).toBeGreaterThan(0);
    // The list was up when it was stopped, so the agent runs: that conversation is gone.
    expect((await stop(ctx.daemon, s.id)).resume).toBe('list');
    c.close();
  });

  test('two Codex sessions in one folder at the same time: Asterism never guesses, Resume opens the list', async () => {
    const cwd = folder();
    const a = await create(ctx.daemon, { agentId: 'codex', cwd });
    const b = await create(ctx.daemon, { agentId: 'codex', cwd });
    const ca = await TermClient.direct(ctx.daemon, a.id);
    const cb = await TermClient.direct(ctx.daemon, b.id);
    const la = await launch(ca);
    await say(ca, la, 'from a');
    await say(cb, await launch(cb), 'from b');
    await stop(ctx.daemon, a.id);
    await stop(ctx.daemon, b.id);
    expect((await getSession(ctx.daemon, a.id)).resume).toBe('list');
    expect((await getSession(ctx.daemon, b.id)).resume).toBe('list');
    await restart(ctx.daemon, a.id, 'resume');
    expect((await launch(ca, la)).args).toEqual(['resume']);
    await stop(ctx.daemon, a.id);
    ca.close();
    cb.close();
  });
});

describe('after the service restarts', () => {
  test('a session ended by the stop keeps its conversation; one from an older version opens the list', async () => {
    const h = newHome();
    let d = await startTestDaemon({ home: h.home, agentHome: h.agentHome, agents: h.agents });
    try {
      const cwd = path.join(d.workDir, 'project');
      fs.mkdirSync(cwd);
      const s = await create(d.daemon, { agentId: 'claude', cwd });
      const old = await create(d.daemon, { agentId: 'claude', cwd });
      const c = await TermClient.direct(d.daemon, s.id);
      const first = await launch(c);
      await say(c, first, 'before the update');
      c.close();
      await d.close();

      // The session that an older Asterism started knows no conversation.
      const file = path.join(h.home, 'sessions.json');
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { meta: { id: string; conversation?: unknown } }[];
      for (const r of saved) if (r.meta.id === old.id) delete r.meta.conversation;
      fs.writeFileSync(file, JSON.stringify(saved));

      d = await startTestDaemon({ home: h.home, agentHome: h.agentHome });
      const after = await getSession(d.daemon, s.id);
      expect(after.status).toBe('exited');
      expect(after.exitReason).toBe('Ended because the Asterism service stopped');
      expect(after.resume).toBe('exact');
      expect((await getSession(d.daemon, old.id)).resume).toBe('list');

      const c2 = await TermClient.direct(d.daemon, s.id);
      await c2.waitFor('Resume continues its conversation.');
      await restart(d.daemon, s.id, 'resume');
      expect(shape(await launch(c2))).toEqual({ conversation: first.conversation, args: ['--resume', first.conversation] });
      await stop(d.daemon, s.id);
      c2.close();
    } finally {
      await d.cleanup();
    }
  });
});
