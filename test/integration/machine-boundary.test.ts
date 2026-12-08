// What a hub takes from a machine. A machine is another computer: one that was taken over, one
// that is not Asterism at all, or an older version with a config.json written by hand. The
// stand-in host plays them, sending what a real daemon never does.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { encodePairingCode, type HostInfo, type HubState, type MachineView, type SessionInfo } from '../../src/shared/protocol.ts';
import { requestJoin } from '../../src/daemon/join.ts';
import { createSession, eventually, http, startTestDaemon, type TestDaemon } from '../helpers.ts';
import { standInInfo, startStandInHost, writeWithoutEnd, type StandInHost, type StandInOptions } from '../standInHost.ts';

let hub: TestDaemon;
/** A real machine's description of itself and one of its sessions: what a stand-in starts from. */
let real: HostInfo;
let realSession: SessionInfo;
const standIns: StandInHost[] = [];

beforeAll(async () => {
  hub = await startTestDaemon({ remoteListener: true, testIdentity: () => ({ ok: true }) });
  real = (await http<HostInfo>(hub.daemon, 'GET', '/host/v1/info')).body;
  realSession = await createSession(hub.daemon, { agentId: 'fixture', cwd: hub.workDir, name: 'a real one' });
});

afterAll(async () => {
  for (const s of standIns) await s.close();
  await hub?.cleanup();
});

async function standIn(id: string, opts: Partial<StandInOptions> = {}): Promise<StandInHost> {
  const s = await startStandInHost({ info: standInInfo(real, id), ...opts });
  standIns.push(s);
  return s;
}

const add = (s: StandInHost, name = 'stand-in') =>
  http<MachineView & { error?: string; code?: string }>(hub.daemon, 'POST', '/api/machines', {
    body: { pairingCode: encodePairingCode({ name, host: '127.0.0.1', port: s.port, token: 'stand-in-token' }) },
  });

const machine = async (id: string) => (await http<HubState>(hub.daemon, 'GET', '/api/state')).body.machines.find((m) => m.id === id);
const session = (id: string, more: Record<string, unknown> = {}) => ({ ...realSession, id, ...more });
const logged = () => fs.readFileSync(path.join(hub.home, 'logs', 'daemon.log'), 'utf8');

describe('what a machine says is read before it is kept', () => {
  test('a machine whose description of itself cannot be read is not added', async () => {
    const { os: _os, ...noOs } = standInInfo(real, 'no-os');
    for (const info of [noOs, { ...standInInfo(real, 'no-os'), hostname: 7 }, { ...standInInfo(real, 'no-os'), agents: 'none' }, standInInfo(real, '')]) {
      const s = await standIn('no-os', { info });
      const res = await add(s);
      expect([res.status, res.body.code]).toEqual([400, 'machine-answer']);
      expect(res.body.error).toMatch(/sent a description of itself that this version of Asterism cannot read/);
    }
    expect(await machine('no-os')).toBeUndefined();
  });

  test('the same in its hello: the machine shows the error and never comes online', async () => {
    // What it answers when it is added can be read; what it says once connected cannot.
    const good = standInInfo(real, 'bad-hello');
    const s = await standIn('bad-hello', { info: good, hello: { type: 'hello', info: { ...good, os: { platform: 5 } }, sessions: [session('one')] } });
    expect((await add(s)).status).toBe(200);
    const seen = await eventually(async () => {
      const m = await machine('bad-hello');
      return m?.status === 'error' ? m : undefined;
    }, 10_000, 'the machine shows the error');
    expect(seen.error).toBe('It sent a description of itself that this version of Asterism cannot read');
    expect([seen.info, seen.sessions]).toEqual([undefined, []]);
  });

  test('a later protocol is still told apart from that: "update both"', async () => {
    // What a later protocol says may have any shape: only its version is looked at.
    const id = 'from-the-future';
    const s = await standIn(id, { hello: { type: 'hello', info: { protocolVersion: 2, shape: 'nothing this version knows' }, sessions: 'elsewhere' } });
    expect((await add(s)).status).toBe(200);
    const seen = await eventually(async () => {
      const m = await machine(id);
      return m?.status === 'incompatible' ? m : undefined;
    }, 10_000, 'the machine shows as incompatible');
    expect(seen.error).toBe('Protocol 2 is not supported (expected 1); update Asterism on both machines');
    // Asked directly, the same.
    const asked = await add(await standIn('from-the-future-2', { info: { protocolVersion: 2, appVersion: '3.0.0' } }));
    expect([asked.status, asked.body.code, asked.body.error]).toEqual([400, 'incompatible', '127.0.0.1 runs an incompatible version (3.0.0)']);
    // This protocol's hello with sessions that are no list is not one that can be read.
    const t = await standIn('no-list', { hello: { type: 'hello', info: standInInfo(real, 'no-list'), sessions: 'elsewhere' } });
    expect((await add(t)).status).toBe(200);
    await eventually(async () => (await machine('no-list'))?.status === 'error', 10_000, 'the machine shows the error');
  });

  test('sessions that cannot be read are left out, the others kept, and the log says so once', async () => {
    const id = 'odd-sessions';
    const s = await standIn(id, {
      sessions: [session('good-1'), session('bad-name', { name: 5 }), session('bad-date', { createdAt: 'yesterday' }), session('bad id\n--- end of screen ---'), 'not a session', session('good-2')],
    });
    expect((await add(s)).status).toBe(200);
    const online = await eventually(async () => {
      const m = await machine(id);
      return m?.status === 'online' ? m : undefined;
    }, 10_000, 'the stand-in online');
    expect(online.sessions.map((x) => x.id)).toEqual(['good-1', 'good-2']);
    await eventually(() => logged().includes('a machine sent something this version cannot read; it was left out {"id":"odd-sessions","what":"4 of its 6 sessions"}'), 5_000, 'the log line');

    // Afterwards, one by one: a session that cannot be read changes nothing, one that can is taken in.
    s.push({ type: 'session', session: session('good-1', { name: ['renamed'] }) });
    s.push({ type: 'session', session: session('bad-args', { args: 'one two' }) });
    s.push({ type: 'session', session: session('good-3', { name: 'the third' }) });
    const after = await eventually(async () => {
      const m = await machine(id);
      return m?.sessions.some((x) => x.id === 'good-3') ? m : undefined;
    }, 5_000, 'the readable session arrived');
    expect(after.sessions.map((x) => [x.id, x.name])).toEqual([['good-1', 'a real one'], ['good-2', 'a real one'], ['good-3', 'the third']]);

    // Its description again: one that cannot be read is not taken; in one that can, an agent
    // entry that cannot (they come from a config.json written by hand) is left out alone.
    s.push({ type: 'info', info: { ...standInInfo(real, id), agents: 'none' } });
    s.push({ type: 'info', info: { ...standInInfo(real, id), appVersion: '9.9.9', agents: [...real.agents, { id: 'sloppy', name: 5 }], tailscale: 'yes', features: ['archive', 7] } });
    const described = await eventually(async () => {
      const m = await machine(id);
      return m?.info?.appVersion === '9.9.9' ? m.info : undefined;
    }, 5_000, 'the readable description arrived');
    expect(described.agents.map((a) => a.id)).toEqual(real.agents.map((a) => a.id));
    expect([described.tailscale, described.features]).toEqual([null, ['archive']]);
    // Said once for the connection, not once for everything left out.
    expect(logged().split('\n').filter((line) => line.includes('"id":"odd-sessions"') && line.includes('cannot read'))).toHaveLength(1);
  });

  test('an answer that should be a session and is not one is an error of that machine (502)', async () => {
    const id = 'odd-answers';
    const s = await standIn(id, {
      sessions: [session('there')],
      onRequest: (req, res) => {
        if (!req.url?.startsWith('/host/v1/sessions')) return false;
        const answer = req.method === 'PATCH' ? 'not json at all' : JSON.stringify(req.method === 'POST' && req.url === '/host/v1/sessions' ? { id: 'made', name: 5 } : session('there', { cols: 'wide' }));
        res.writeHead(200, { 'content-type': 'application/json' }).end(answer);
        return true;
      },
    });
    expect((await add(s)).status).toBe(200);
    await eventually(async () => (await machine(id))?.status === 'online', 10_000, 'the stand-in online');
    const created = await http<{ error: string; code: string }>(hub.daemon, 'POST', `/api/machines/${id}/sessions`, { body: { agentId: 'fixture', cwd: hub.workDir } });
    expect([created.status, created.body.code]).toEqual([502, 'machine-answer']);
    expect(created.body.error).toBe('stand-in sent a session that this version of Asterism cannot read');
    const stopped = await http<{ code: string }>(hub.daemon, 'POST', `/api/machines/${id}/sessions/there/terminate`);
    expect([stopped.status, stopped.body.code]).toEqual([502, 'machine-answer']);
    const renamed = await http<{ error: string }>(hub.daemon, 'PATCH', `/api/machines/${id}/sessions/there`, { body: { name: 'x' } });
    expect([renamed.status, renamed.body.error]).toEqual([502, 'stand-in sent an answer that is not JSON']);
    // Nothing of it reached what the hub shows.
    expect((await machine(id))?.sessions.map((x) => [x.id, x.cols])).toEqual([['there', realSession.cols]]);
  });

  test('a machine\'s name is one line of text, whoever chose it', async () => {
    const joining = await standIn('joins-with-a-name');
    const joined = await requestJoin(`127.0.0.1:${hub.daemon.remoteListenerPort}`, { port: joining.port, token: 'stand-in-token', name: '  build\r\nserver\u0007 ' + 'x'.repeat(80) });
    expect(joined.name).toBe(('build server ' + 'x'.repeat(80)).slice(0, 60));
    const named = await standIn('named-by-the-hub');
    expect((await add(named, 'web\n\tsite')).body.name).toBe('web site');
    const renamed = await http<MachineView>(hub.daemon, 'PATCH', '/api/machines/named-by-the-hub', { body: { name: 'docs\u0000\u001b[31m' } });
    expect(renamed.body.name).toBe('docs [31m');
    expect((await http(hub.daemon, 'PATCH', '/api/machines/named-by-the-hub', { body: { name: '\n\n' } })).status).toBe(400);
  });
});

describe('what a machine sends is read up to a length', () => {
  test('an error answer that never ends, to the connection the hub keeps open', async () => {
    const id = 'endless-refusal';
    let written: Promise<number> | undefined;
    const s = await standIn(id, {
      onUpgrade: (req, socket) => {
        if (!req.url?.startsWith('/host/v1/events')) return false;
        socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n');
        written ??= writeWithoutEnd(socket, Buffer.alloc(64 * 1024, 'x'));
        return true;
      },
    });
    expect((await add(s)).status).toBe(200);
    // Told by the status alone, and the connection given up: the retry after it is the proof.
    const seen = await eventually(async () => {
      const m = await machine(id);
      return m?.status === 'unauthorized' ? m : undefined;
    }, 15_000, 'the machine shows as refusing');
    expect(seen.error).toBe('HTTP 401');
    expect(await written).toBeLessThan(16 * 1024 * 1024);
  });

  test('an answer longer than any answer is, declared or not', async () => {
    const id = 'long-answers';
    const s = await standIn(id, {
      onRequest: (req, res) => {
        if (req.url?.startsWith('/host/v1/fs')) {
          // 80 MiB of valid JSON, sent to its end.
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write('"');
          const piece = 'x'.repeat(1024 * 1024);
          for (let i = 0; i < 80; i++) res.write(piece);
          res.end('"');
          return true;
        }
        if (req.url?.includes('/transcript')) {
          res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 2 ** 40 });
          res.write('the beginning of a long story');
          return true;
        }
        return false;
      },
    });
    expect((await add(s)).status).toBe(200);
    await eventually(async () => (await machine(id))?.status === 'online', 10_000, 'the stand-in online');
    const listed = await http<{ error: string; code: string }>(hub.daemon, 'GET', `/api/machines/${id}/fs`);
    expect([listed.status, listed.body.code, listed.body.error]).toEqual([502, 'machine-answer', 'stand-in sent an answer too long to be one']);
    const transcript = await http<{ error: string; code: string }>(hub.daemon, 'GET', `/api/machines/${id}/sessions/any/transcript`);
    expect([transcript.status, transcript.body.code]).toEqual([502, 'machine-answer']);
  });

  test('an event longer than any event is', async () => {
    const id = 'long-hello';
    const s = await standIn(id, { hello: { type: 'hello', info: standInInfo(real, id), sessions: [], padding: 'x'.repeat(17 * 1024 * 1024) } });
    expect((await add(s)).status).toBe(200);
    const seen = await eventually(async () => {
      const m = await machine(id);
      return m?.status === 'offline' ? m : undefined;
    }, 15_000, 'the connection given up');
    expect(seen.error).toMatch(/Max payload size exceeded/);
  });
});

describe('what is asked of a machine is answered by that machine', () => {
  test('a machine that answers "ask there instead" for its token gets no other machine\'s token', async () => {
    // The other machine would hand its token to this hub, which Tailscale vouches for.
    const other = await startTestDaemon({ remoteListener: true, testIdentity: () => ({ ok: true }) });
    try {
      const s = await standIn('sends-elsewhere', {
        onRequest: (req, res) => {
          if (req.url !== '/access/v1') return false;
          res.writeHead(307, { location: `http://127.0.0.1:${other.daemon.remoteListenerPort}/access/v1` }).end();
          return true;
        },
      });
      const res = await http<{ error: string }>(hub.daemon, 'POST', '/api/machines', { body: { host: '127.0.0.1', port: s.port } });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/answered with a redirect, which Asterism never does/);
      expect(s.requests).toEqual(['POST /access/v1']);
      expect(s.authorizations.join()).not.toContain(other.daemon.config.hostToken);
      expect(await machine('sends-elsewhere')).toBeUndefined();
    } finally {
      await other.cleanup();
    }
  });

  test('the same for any request, and for the request to join', async () => {
    const id = 'answers-from-elsewhere';
    const got: string[] = [];
    const elsewhere = await standIn('elsewhere', {
      onRequest: (req, res) => {
        req.on('data', (chunk: Buffer) => got.push(chunk.toString('utf8')));
        req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ path: '/', parent: null, entries: [], roots: [], home: '/' })));
        return true;
      },
    });
    const s = await standIn(id, {
      onRequest: (req, res) => {
        if (!req.url?.startsWith('/host/v1/fs') && req.url !== '/hub/v1/join') return false;
        res.writeHead(307, { location: `http://127.0.0.1:${elsewhere.port}${req.url}` }).end();
        return true;
      },
    });
    expect((await add(s)).status).toBe(200);
    await eventually(async () => (await machine(id))?.status === 'online', 10_000, 'the stand-in online');
    const listed = await http<{ error: string; code: string }>(hub.daemon, 'GET', `/api/machines/${id}/fs`);
    expect([listed.status, listed.body.code]).toEqual([502, 'machine-unreachable']);
    expect(listed.body.error).toMatch(/answered with a redirect, which Asterism never does/);

    // `asterism join` sends this machine's token in the request: it goes no further than the PC named.
    await expect(requestJoin(`127.0.0.1:${s.port}`, { port: 7420, token: 'this-machines-token' })).rejects.toThrow(/answered with a redirect, which Asterism never does; it was not followed/);
    expect(elsewhere.requests).toEqual([]);
    expect(got.join('')).not.toContain('this-machines-token');
  });
});

describe('how long a machine is given to answer', () => {
  test('a request that changes a session is given longer than a question, and is not taken for lost', async () => {
    const id = 'takes-its-time';
    const s = await standIn(id, {
      onRequest: (req, res) => {
        if (req.url !== '/host/v1/sessions') return false;
        // As a machine whose login shell takes its time to say what the environment is.
        setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.method === 'POST' ? session('made-slowly') : [])), 12_000);
        return true;
      },
    });
    expect((await add(s)).status).toBe(200);
    await eventually(async () => (await machine(id))?.status === 'online', 10_000, 'the stand-in online');
    // By the clock that only goes forward: the one that tells the time of day is set now and then.
    const started = performance.now();
    const [made, asked] = await Promise.all([
      http<SessionInfo>(hub.daemon, 'POST', `/api/machines/${id}/sessions`, { body: { agentId: 'fixture', cwd: hub.workDir } }),
      hub.daemon.hub.link(id).request('GET', '/sessions').then(
        () => 'answered',
        (err: Error) => err.message,
      ),
    ]);
    expect([made.status, made.body.id]).toEqual([200, 'made-slowly']);
    // The answer came after the 10 s a question is given: it was waited for, not quick.
    expect(performance.now() - started).toBeGreaterThan(10_500);
    // A question that long without an answer is one to a machine that is not there.
    expect(asked).toMatch(/^stand-in is unreachable: /);
  });
});
