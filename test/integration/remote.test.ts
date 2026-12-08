// The remote path: a hub (the computer you sit at) managing a second daemon (a remote
// machine) with token authentication, plus the listener and UI security checks.
import fs from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { UI_SOCKET_PROTOCOL, encodePairingCode, uiSocketCredential, type HostInfo, type HubState, type MachineView, type SessionInfo } from '../../src/shared/protocol.ts';
import { requestJoin } from '../../src/daemon/join.ts';
import { serviceProof } from '../../src/daemon/ownService.ts';
import { TermClient, createSession, eventually, getSession, http, isAlive, sleep, startTestDaemon, type TestDaemon } from '../helpers.ts';
import { standInInfo, startStandInHost } from '../standInHost.ts';

let hub: TestDaemon;
let remote: TestDaemon;
let remotePort: number;

beforeAll(async () => {
  hub = await startTestDaemon();
  remote = await startTestDaemon({ remoteListener: true });
  remotePort = remote.daemon.port;
});

afterAll(async () => {
  await hub?.cleanup();
  await remote?.cleanup();
});

async function machine(id: string): Promise<MachineView | undefined> {
  return (await http<HubState>(hub.daemon, 'GET', '/api/state')).body.machines.find((m) => m.id === id);
}

function pairingCode(token = remote.daemon.config.hostToken): string {
  return encodePairingCode({ name: 'remote-pc', host: '127.0.0.1', port: remotePort, token });
}

describe('remote machines', () => {
  test('a wrong token is rejected, both when adding and when calling the host directly', async () => {
    const add = await http<{ error: string; code: string }>(hub.daemon, 'POST', '/api/machines', { body: { pairingCode: pairingCode('not-the-token') } });
    expect(add.status).toBe(400);
    expect(add.body.code).toBe('machine-unauthorized');
    const direct = await http(remote.daemon, 'GET', '/host/v1/info', { token: 'not-the-token' });
    expect(direct.status).toBe(401);
    const none = await http(remote.daemon, 'GET', '/host/v1/sessions', { token: null });
    expect(none.status).toBe(401);
  });

  test('the hub adds a machine from its pairing code and sees it online', async () => {
    const add = await http<MachineView>(hub.daemon, 'POST', '/api/machines', { body: { pairingCode: pairingCode() } });
    expect(add.status).toBe(200);
    expect(add.body.id).toBe(remote.daemon.config.machineId);
    expect(add.body.name).toBe('remote-pc');
    // Online first; the latency arrives with the first ping, a moment later.
    const online = await eventually(async () => {
      const m = await machine(remote.daemon.config.machineId);
      return m?.status === 'online' && m.latencyMs !== undefined ? m : undefined;
    });
    expect(online.info?.agents.find((a) => a.id === 'fixture')?.available).toBe(true);
    expect(online.latencyMs).toBeGreaterThanOrEqual(0);

    const dup = await http<{ code: string }>(hub.daemon, 'POST', '/api/machines', { body: { pairingCode: pairingCode() } });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('duplicate');
  });

  test('sessions on the remote machine are created, driven and listed through the hub', async () => {
    const mid = remote.daemon.config.machineId;
    const created = await http<SessionInfo>(hub.daemon, 'POST', `/api/machines/${mid}/sessions`, {
      // Created at the viewer's size: the program prints its size once, when it starts, and
      // the viewer's resize would otherwise have to arrive before that.
      body: { agentId: 'fixture', cwd: remote.workDir, name: 'remote-session', cols: 110, rows: 30 },
    });
    expect(created.status).toBe(200);
    expect(remote.daemon.sessions.find(created.body.id)).toBeDefined();
    expect(hub.daemon.sessions.find(created.body.id)).toBeUndefined();

    const c = await TermClient.viaHub(hub.daemon, mid, created.body.id, { cols: 110, rows: 30 });
    await c.waitFor('FIXTURE READY 110x30');
    c.type('echo over-the-wire\r');
    await c.waitFor('ECHO over-the-wire');

    await eventually(async () => (await machine(mid))?.sessions.some((s) => s.id === created.body.id && s.clients === 1), 10_000, 'hub sees the viewer');

    const renamed = await http<SessionInfo>(hub.daemon, 'PATCH', `/api/machines/${mid}/sessions/${created.body.id}`, { body: { name: 'renamed' } });
    expect(renamed.body.name).toBe('renamed');
    await eventually(async () => (await machine(mid))?.sessions.some((s) => s.name === 'renamed'), 10_000, 'rename propagated');

    const transcript = await http<string>(hub.daemon, 'GET', `/api/machines/${mid}/sessions/${created.body.id}/transcript`);
    expect(transcript.body).toContain('ECHO over-the-wire');

    const folders = await http<{ entries: { name: string }[] }>(hub.daemon, 'GET', `/api/machines/${mid}/fs?path=${encodeURIComponent(remote.home)}`);
    expect(folders.body.entries.map((e) => e.name)).toContain('work');
    c.close();
  });

  test('a terminal opened for a session, or a machine, that is not there is told so (4404)', async () => {
    const mid = remote.daemon.config.machineId;
    // The machine refuses the connection the hub opens for it; the hub passes that on and goes on.
    await expect(TermClient.viaHub(hub.daemon, mid, 'no-such-session')).rejects.toThrow('closed before attach (4404)');
    await expect(TermClient.viaHub(hub.daemon, 'no-such-machine', 'no-such-session')).rejects.toThrow('closed before attach (4404)');
  });

  test('the remote session survives the hub losing its connection, and the hub reconnects', async () => {
    const mid = remote.daemon.config.machineId;
    const created = await http<SessionInfo>(hub.daemon, 'POST', `/api/machines/${mid}/sessions`, { body: { agentId: 'fixture', cwd: remote.workDir } });
    const c = await TermClient.viaHub(hub.daemon, mid, created.body.id);
    await c.waitFor('FIXTURE READY');
    c.type('count\r');
    await c.waitFor('TICK 2');

    // Simulate the network dropping between the two machines.
    c.kill();
    hub.daemon.hub.link(mid).reconnectNow();
    // The hub hears of a change made on the machine after that, so its new link works
    // ("online" alone proves nothing: the status never leaves it during a reconnect).
    const direct = await http<SessionInfo>(remote.daemon, 'PATCH', `/host/v1/sessions/${created.body.id}`, { body: { name: 'after-reconnect' } });
    expect(direct.status).toBe(200);
    await eventually(async () => (await machine(mid))?.sessions.some((s) => s.name === 'after-reconnect'), 15_000, 'the hub hears from the machine again');
    expect(remote.daemon.sessions.find(created.body.id)?.status).toBe('running');
    expect(isAlive(created.body.pid!)).toBe(true);
    expect((await machine(mid))?.status).toBe('online');
    const again = await TermClient.viaHub(hub.daemon, mid, created.body.id);
    await again.waitFor(/TICK (1\d|[2-9]\d)/);
    again.close();
  });

  test('the machine shows offline while its daemon is down and online when it returns', async () => {
    const mid = remote.daemon.config.machineId;
    await remote.close();
    const offline = await eventually(async () => {
      const m = await machine(mid);
      return m?.status === 'offline' ? m : undefined;
    }, 15_000);
    expect(offline.error).toBeTruthy();
    // A terminal opened meanwhile is told to try again later (4502), which the page then does by itself.
    await expect(TermClient.viaHub(hub.daemon, mid, 'any-session')).rejects.toThrow('closed before attach (4502)');

    remote = await startTestDaemon({ home: remote.home, port: remotePort, remoteListener: true });
    await eventually(async () => (await machine(mid))?.status === 'online', 40_000, 'machine back online');
  });

  test('a token or host that cannot form a request is refused and the machine is left as it was', async () => {
    const mid = remote.daemon.config.machineId;
    const find = async () => (await http<HubState>(hub.daemon, 'GET', '/api/state')).body.machines.find((m) => m.id === mid)!;
    const before = await find();
    // A zero-width space pasted along with the token cannot travel in an HTTP header.
    const token = await http(hub.daemon, 'PATCH', `/api/machines/${mid}`, { body: { name: 'renamed', token: `${remote.daemon.config.hostToken}\u200B` } });
    expect(token.status).toBe(400);
    const host = await http(hub.daemon, 'PATCH', `/api/machines/${mid}`, { body: { host: '1.2.3.4.5' } });
    expect(host.status).toBe(400);
    const after = await find();
    expect([after.name, after.host, after.status]).toEqual([before.name, before.host, 'online']);
  });

  test('the Tailscale-facing listener refuses callers outside the tailnet even with the right token', async () => {
    const port = remote.daemon.remoteListenerPort!;
    const res = await fetch(`http://127.0.0.1:${port}/host/v1/info`, { headers: { authorization: `Bearer ${remote.daemon.config.hostToken}` } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/Only Tailscale peers/);
    // The UI is never served on that listener.
    const ui = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { authorization: `Bearer ${remote.daemon.config.uiToken}` } });
    expect(ui.status).toBe(403);
    // Refused before the request is looked at: a target that cannot be parsed is no exception.
    expect(await rawStatus(port, '//')).toBe(403);
  });

  test('a removed machine disappears from the hub, and its open terminals with it', async () => {
    const mid = remote.daemon.config.machineId;
    const created = await http<SessionInfo>(hub.daemon, 'POST', `/api/machines/${mid}/sessions`, { body: { agentId: 'fixture', cwd: remote.workDir } });
    const viewer = await TermClient.viaHub(hub.daemon, mid, created.body.id);
    await viewer.waitFor('FIXTURE READY');

    const del = await http(hub.daemon, 'DELETE', `/api/machines/${mid}`);
    expect(del.status).toBe(204);
    expect(await machine(mid)).toBeUndefined();
    // 4404: the page has nothing to come back to. The session goes on, on its machine, with nobody watching.
    await eventually(() => viewer.closeCode === 4404, 5_000, 'the terminal of the removed machine closed');
    await eventually(async () => (await getSession(remote.daemon, created.body.id)).clients === 0, 5_000, 'the hub left the session');
    expect((await getSession(remote.daemon, created.body.id)).status).toBe('running');
    const local = await http(hub.daemon, 'DELETE', `/api/machines/${hub.daemon.config.machineId}`);
    expect(local.status).toBe(400);
  });
});

describe('open terminals and the way to their machine', () => {
  const view = async (hubD: TestDaemon, id: string) => (await http<HubState>(hubD.daemon, 'GET', '/api/state')).body.machines.find((m) => m.id === id);

  test('changing how a machine is reached ends the terminals opened the old way; renaming it does not', async () => {
    const hubD = await startTestDaemon();
    // One machine, two ways to it: its own port and its Tailscale-facing listener.
    const two = await startTestDaemon({ remoteListener: true, testIdentity: () => ({ ok: true }) });
    try {
      const mid = two.daemon.config.machineId;
      const code = encodePairingCode({ name: 'two-ways', host: '127.0.0.1', port: two.daemon.port, token: two.daemon.config.hostToken });
      expect((await http(hubD.daemon, 'POST', '/api/machines', { body: { pairingCode: code } })).status).toBe(200);
      await eventually(async () => (await view(hubD, mid))?.status === 'online', 10_000, 'machine online');
      const created = await http<SessionInfo>(hubD.daemon, 'POST', `/api/machines/${mid}/sessions`, { body: { agentId: 'fixture', cwd: two.workDir } });
      const viewer = await TermClient.viaHub(hubD.daemon, mid, created.body.id);
      await viewer.waitFor('FIXTURE READY');

      // Its name, and the address it already has: nothing about the way there changed.
      const renamed = await http<MachineView>(hubD.daemon, 'PATCH', `/api/machines/${mid}`, { body: { name: 'renamed', host: '127.0.0.1', port: two.daemon.port } });
      expect([renamed.status, renamed.body.name]).toEqual([200, 'renamed']);
      viewer.type('echo still-here\r');
      await viewer.waitFor('ECHO still-here');
      expect(viewer.closeCode).toBeUndefined();

      const moved = await http<MachineView>(hubD.daemon, 'PATCH', `/api/machines/${mid}`, { body: { port: two.daemon.remoteListenerPort } });
      expect([moved.status, moved.body.port]).toEqual([200, two.daemon.remoteListenerPort]);
      // 4502: the page opens it again by itself, the new way.
      await eventually(() => viewer.closeCode === 4502, 5_000, 'the terminal opened the old way closed');
      const again = await TermClient.viaHub(hubD.daemon, mid, created.body.id);
      again.type('echo the-new-way\r');
      await again.waitFor('ECHO the-new-way');
      again.close();
    } finally {
      await hubD.cleanup();
      await two.cleanup();
    }
  });

  test('a machine that stops answering has its terminals closed, so that the page tries again', async () => {
    const hubD = await startTestDaemon();
    // Like a laptop that went to sleep: its connections stay open and nothing comes back on them.
    const own = (await http<HostInfo>(hubD.daemon, 'GET', '/host/v1/info')).body;
    const silent = await startStandInHost({ info: standInInfo(own, 'silent-machine'), pongs: false });
    try {
      const code = encodePairingCode({ name: 'silent', host: '127.0.0.1', port: silent.port, token: 'stand-in-token' });
      expect((await http(hubD.daemon, 'POST', '/api/machines', { body: { pairingCode: code } })).status).toBe(200);
      await eventually(async () => (await view(hubD, 'silent-machine'))?.status === 'online', 10_000, 'the stand-in online');
      const viewer = await TermClient.viaHub(hubD.daemon, 'silent-machine', 'any-session');
      // Nothing ends the terminal's own connection. The hub's link to the machine notices the
      // silence at its second ping (one every 10 s), and the terminals follow it.
      await eventually(() => viewer.closeCode === 4502, 30_000, 'the terminal of the silent machine closed');
    } finally {
      await hubD.cleanup();
      await silent.close();
    }
  });
});

describe('token rotation', () => {
  test('rotating the host token locks out the old token and keeps this computer online', async () => {
    const own = await startTestDaemon();
    try {
      const old = own.daemon.config.hostToken;
      // A viewer that connected with the old token must not keep its terminal.
      const s = await createSession(own.daemon, { agentId: 'fixture', cwd: own.workDir });
      const viewer = await TermClient.direct(own.daemon, s.id);
      await viewer.waitFor('FIXTURE READY');
      const rotated = await http<{ pairingError?: string }>(own.daemon, 'POST', '/api/local/rotate-token');
      expect(rotated.status).toBe(200);
      expect(own.daemon.config.hostToken).not.toBe(old);
      expect(await eventually(async () => viewer.closeCode, 5_000, 'old-token viewer disconnected')).toBe(4401);
      expect((await http(own.daemon, 'GET', '/host/v1/info', { token: old })).status).toBe(401);
      expect((await http(own.daemon, 'GET', '/host/v1/info')).status).toBe(200);
      await sleep(500);
      const local = await eventually(async () => {
        const m = (await http<HubState>(own.daemon, 'GET', '/api/state')).body.machines.find((x) => x.isLocal);
        return m?.status === 'online' ? m : undefined;
      }, 10_000, 'local machine online after rotation');
      expect(local.status).toBe('online');
    } finally {
      await own.cleanup();
    }
  });

  test('a rotation that cannot be saved changes nothing: the token in use stays the one on disk', async () => {
    const own = await startTestDaemon();
    const file = path.join(own.home, 'config.json');
    const saved = fs.readFileSync(file);
    try {
      const old = own.daemon.config.hostToken;
      // The file in the middle of an edit by hand, a comma short: it is not written over, and the page is told why.
      const halfEdited = saved.toString('utf8').replace(',', ' ');
      fs.writeFileSync(file, halfEdited);
      const editing = await http<{ error: string; code: string }>(own.daemon, 'POST', '/api/local/rotate-token');
      expect([editing.status, editing.body.code]).toEqual([409, 'config-unreadable']);
      expect(editing.body.error).toBe(`${file} cannot be read as it is now (is it valid JSON?), so it was not written over. Correct it and try again.`);
      expect(fs.readFileSync(file, 'utf8')).toBe(halfEdited);
      expect(own.daemon.config.hostToken).toBe(old);
      // A folder where the file was: the same answer, and nothing is put in its place.
      fs.rmSync(file);
      fs.mkdirSync(file);
      const rotated = await http<{ code: string }>(own.daemon, 'POST', '/api/local/rotate-token');
      expect([rotated.status, rotated.body.code]).toEqual([409, 'config-unreadable']);
      expect(own.daemon.config.hostToken).toBe(old);
      expect((await http(own.daemon, 'GET', '/host/v1/info', { token: old })).status).toBe(200);
      // This computer still answers its own hub, whose link holds the token that was in use.
      const made = await http<SessionInfo>(own.daemon, 'POST', `/api/machines/${own.daemon.config.machineId}/sessions`, { body: { agentId: 'fixture', cwd: own.workDir } });
      expect(made.status).toBe(200);
      // And the save that failed left no temporary file behind.
      expect(fs.readdirSync(own.home).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      fs.rmSync(file, { recursive: true, force: true });
      fs.writeFileSync(file, saved);
      await own.cleanup();
    }
  });
});

/** Sends a request whose target goes out as written (fetch would rewrite "//") and returns the status. */
function rawStatus(port: number, target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: target }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

/** A request with the headers as given (fetch would not send a Host or an Origin of the caller's choosing). */
function rawRequest(port: number, method: string, target: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path: target, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** A raw WebSocket upgrade with these headers: its HTTP status, and the subprotocol the answer names. */
function upgradeWith(port: number, target: string, headers: Record<string, string>): Promise<{ status: string; protocol?: string }> {
  return new Promise((resolve) => {
    let data = '';
    const sock = connect(port, '127.0.0.1', () => {
      sock.write(
        `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          Object.entries(headers)
            .map(([k, v]) => `${k}: ${v}\r\n`)
            .join('') +
          'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      );
    });
    const done = (result: { status: string; protocol?: string }) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done({ status: 'no answer' }), 3_000);
    sock.on('data', (chunk) => {
      data += chunk.toString();
      const end = data.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = data.slice(0, end);
      const status = /^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 'unreadable';
      const protocol = /^sec-websocket-protocol:[ \t]*(.*)$/im.exec(head)?.[1]?.trim();
      done(protocol === undefined ? { status } : { status, protocol });
    });
    sock.on('error', () => done({ status: 'socket error' }));
    sock.on('close', () => done({ status: 'closed without an answer' }));
  });
}

/** Sends a raw WebSocket upgrade request and returns the HTTP status code (or what happened instead). */
function rawUpgrade(port: number, target: string, token?: string, origin?: string): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    const sock = connect(port, '127.0.0.1', () => {
      sock.write(
        `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          (token ? `Authorization: Bearer ${token}\r\n` : '') +
          (origin ? `Origin: ${origin}\r\n` : '') +
          'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      );
    });
    const done = (result: string) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done('no answer'), 3_000);
    sock.on('data', (chunk) => {
      data += chunk.toString();
      const m = /^HTTP\/1\.1 (\d{3})/.exec(data);
      if (m) done(m[1]!);
    });
    sock.on('error', () => done('socket error'));
    sock.on('close', () => done('closed without an answer'));
  });
}

describe('local UI security', () => {
  test('a malformed WebSocket request is answered 400 and the service keeps working', async () => {
    expect(await rawUpgrade(hub.daemon.port, '//')).toBe('400');
    expect(await rawUpgrade(hub.daemon.port, '/host/v1/sessions/%E0%A4%A/attach', hub.daemon.config.hostToken)).toBe('400');
    expect((await http(hub.daemon, 'GET', '/api/state')).status).toBe(200);
    // The same at the door other machines use, for a caller it lets in...
    const open = await startTestDaemon({ remoteListener: true, testIdentity: () => ({ ok: true }) });
    try {
      const door = open.daemon.remoteListenerPort!;
      expect(await rawUpgrade(door, '//')).toBe('400');
      expect(await rawUpgrade(door, '/host/v1/sessions/%E0%A4%A/attach', open.daemon.config.hostToken)).toBe('400');
      const after = await fetch(`http://127.0.0.1:${door}/host/v1/info`, { headers: { authorization: `Bearer ${open.daemon.config.hostToken}` } });
      expect(after.status).toBe(200);
    } finally {
      await open.cleanup();
    }
    // ...and one it does not let in is refused before the request is looked at.
    expect(await rawUpgrade(remote.daemon.remoteListenerPort!, '//', remote.daemon.config.hostToken)).toBe('403');
  });

  test('/healthz proves this service holds the UI token, at this computer’s address only', async () => {
    const challenge = '0123456789abcdef0123456789abcdef';
    const health = async (port: number, query = '') => (await (await fetch(`http://127.0.0.1:${port}/healthz${query}`)).json()) as { app: string; proof?: string };
    expect((await health(hub.daemon.port, `?challenge=${challenge}`)).proof).toBe(serviceProof(hub.daemon.config.uiToken, challenge));
    // No challenge, or something that is not one: no proof.
    expect(await health(hub.daemon.port)).not.toHaveProperty('proof');
    expect(await health(hub.daemon.port, '?challenge=short')).not.toHaveProperty('proof');
    // The door other machines use says what it is, and never makes a proof.
    const open = await startTestDaemon({ remoteListener: true, testIdentity: () => ({ ok: true }) });
    try {
      const there = await health(open.daemon.remoteListenerPort!, `?challenge=${challenge}`);
      expect(there.app).toBe('asterism');
      expect(there).not.toHaveProperty('proof');
    } finally {
      await open.cleanup();
    }
  });

  test('the hub API requires the UI token', async () => {
    expect((await http(hub.daemon, 'GET', '/api/state', { token: null })).status).toBe(401);
    expect((await http(hub.daemon, 'GET', '/api/state', { token: hub.daemon.config.hostToken })).status).toBe(401);
    expect((await http(hub.daemon, 'GET', '/api/state')).status).toBe(200);
  });

  test('sign-in hands the token to the page and sets no cookie; the cookie of 0.8 and earlier signs nothing in', async () => {
    const base = `http://127.0.0.1:${hub.daemon.port}`;
    const token = hub.daemon.config.uiToken;
    expect((await fetch(`${base}/auth/login?token=wrong`, { redirect: 'manual' })).status).toBe(401);
    // A right link is answered with the page itself, which keeps the token (the page tests follow it).
    const good = await fetch(hub.daemon.loginUrl('/sessions'), { redirect: 'manual' });
    expect(good.status).toBe(200);
    expect(good.headers.get('content-type')).toMatch(/^text\/html/);
    expect(good.headers.get('cache-control')).toBe('no-store');
    expect(await good.text()).toContain('<div id="root">');
    // The one cookie set anywhere is the deletion of the one older versions signed in with.
    const deletion = `asterism_ui_${hub.daemon.port}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
    expect(good.headers.get('set-cookie')).toBe(deletion);
    expect((await fetch(`${base}/`)).headers.get('set-cookie')).toBe(deletion);
    // That cookie no longer signs in, over HTTP or WebSocket; the token in a header or a subprotocol does.
    const cookie = `asterism_ui_${hub.daemon.port}=${encodeURIComponent(token)}`;
    expect((await fetch(`${base}/api/state`, { headers: { cookie } })).status).toBe(401);
    expect((await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    const events = (headers: Record<string, string>) => upgradeWith(hub.daemon.port, '/api/events', { Origin: base, ...headers });
    expect(await events({ Cookie: cookie, 'Sec-WebSocket-Protocol': UI_SOCKET_PROTOCOL })).toEqual({ status: '401' });
    expect(await events({ 'Sec-WebSocket-Protocol': `${UI_SOCKET_PROTOCOL}, ${uiSocketCredential('not-the-token-0123456789abcdefghijkl')}` })).toEqual({ status: '401' });
    expect(await events({ 'Sec-WebSocket-Protocol': `${UI_SOCKET_PROTOCOL}, ${uiSocketCredential(token)}` })).toEqual({ status: '101', protocol: UI_SOCKET_PROTOCOL });
    // The answer names that protocol only, never the token, even when the token is all that is offered.
    expect(await events({ 'Sec-WebSocket-Protocol': uiSocketCredential(token) })).toEqual({ status: '101' });
  });

  test('malformed requests get 400, not an internal error', async () => {
    const port = hub.daemon.port;
    expect((await fetch(`http://127.0.0.1:${port}/host/v1/sessions/%E0%A4%A`, { headers: { authorization: `Bearer ${hub.daemon.config.hostToken}` } })).status).toBe(400);
    const nullBody = await fetch(`http://127.0.0.1:${port}/api/machines`, {
      method: 'POST',
      headers: { authorization: `Bearer ${hub.daemon.config.uiToken}`, 'content-type': 'application/json' },
      body: 'null',
    });
    expect(nullBody.status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${port}/%00`)).status).toBe(400);
    // A target the URL parser rejects outright.
    expect(await rawStatus(port, '//')).toBe(400);
    expect((await http(hub.daemon, 'GET', '/api/state')).status).toBe(200);
  });

  test('cross-site pages and DNS-rebinding hosts are refused', async () => {
    const base = `http://127.0.0.1:${hub.daemon.port}`;
    const auth = { authorization: `Bearer ${hub.daemon.config.uiToken}` };
    // fetch() never sends a custom Host header, so use node:http like a rebinding page would.
    const rebinding = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: hub.daemon.port, path: '/api/state', headers: { ...auth, host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(rebinding).toBe(421);
    const csrf = await fetch(`${base}/api/machines`, {
      method: 'POST',
      headers: { ...auth, origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(csrf.status).toBe(403);
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hub.daemon.port}/api/events`, { headers: { ...auth, origin: 'https://evil.example' } });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => {
        ws.close();
        resolve(101);
      });
      ws.on('error', reject);
    });
    expect(status).toBe(403);
  });
});

describe('joining a hub (asterism join)', () => {
  const machineIn = async (hubD: TestDaemon, id: string) => (await http<HubState>(hubD.daemon, 'GET', '/api/state')).body.machines.filter((m) => m.id === id);

  test('a machine Tailscale vouches for joins with one request, and joins again after its token changes', async () => {
    const hubD = await startTestDaemon({ remoteListener: true, testIdentity: () => ({ ok: true }) });
    const machine = await startTestDaemon();
    try {
      const target = `127.0.0.1:${hubD.daemon.remoteListenerPort}`;
      const joined = await requestJoin(target, { port: machine.daemon.port, token: machine.daemon.config.hostToken });
      expect(joined.id).toBe(machine.daemon.config.machineId);
      await eventually(async () => (await machineIn(hubD, joined.id))[0]?.status === 'online', 10_000, 'joined machine online');
      // The same listener, for a caller it accepts: a target that cannot be parsed is its mistake (400).
      const listener = hubD.daemon.remoteListenerPort!;
      expect(await rawStatus(listener, '//')).toBe(400);
      // Also for such a caller it serves neither the UI nor the hub API, and its host API
      // still wants the host token.
      const get = (pathname: string, token?: string) => fetch(`http://127.0.0.1:${listener}${pathname}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
      expect((await get('/')).status).toBe(404);
      expect((await get('/api/state', hubD.daemon.config.uiToken)).status).toBe(404);
      expect((await get('/host/v1/info')).status).toBe(401);
      expect((await get('/host/v1/info', hubD.daemon.config.uiToken)).status).toBe(401);
      expect((await get('/host/v1/info', hubD.daemon.config.hostToken)).status).toBe(200);
      expect(await rawUpgrade(listener, '/host/v1/events')).toBe('401');
      expect(await rawUpgrade(listener, '/api/events', hubD.daemon.config.uiToken)).toBe('404');

      // Reinstalled or rotated: joining again updates the same entry instead of adding a second one.
      await http(machine.daemon, 'POST', '/api/local/rotate-token');
      const again = await requestJoin(target, { port: machine.daemon.port, token: machine.daemon.config.hostToken });
      expect(again.id).toBe(joined.id);
      expect(await machineIn(hubD, joined.id)).toHaveLength(1);
      await eventually(async () => (await machineIn(hubD, joined.id))[0]?.status === 'online', 10_000, 'online again with the new token');
    } finally {
      await machine.cleanup();
      await hubD.cleanup();
    }
  });

  test('joining is refused without a Tailscale identity, with identity checks off, or with a wrong token', async () => {
    const refusing = await startTestDaemon({ remoteListener: true, testIdentity: () => ({ ok: false, reason: 'Tailscale user someone@else is not allowed on this machine' }) });
    const accepting = await startTestDaemon({ remoteListener: true, testIdentity: () => ({ ok: true }) });
    const machine = await startTestDaemon();
    try {
      const body = { port: machine.daemon.port, token: machine.daemon.config.hostToken };
      await expect(requestJoin(`127.0.0.1:${refusing.daemon.remoteListenerPort}`, body)).rejects.toThrow(/not allowed/);
      await expect(requestJoin(`127.0.0.1:${accepting.daemon.remoteListenerPort}`, { ...body, token: 'x'.repeat(43) })).rejects.toThrow(/rejected the connection/);
      accepting.daemon.config.tailscale.identityCheck = 'off';
      await expect(requestJoin(`127.0.0.1:${accepting.daemon.remoteListenerPort}`, body)).rejects.toThrow(/does not accept joins/);
      expect(await machineIn(refusing, machine.daemon.config.machineId)).toHaveLength(0);
      expect(await machineIn(accepting, machine.daemon.config.machineId)).toHaveLength(0);
    } finally {
      await machine.cleanup();
      await accepting.cleanup();
      await refusing.cleanup();
    }
  });
});
describe('adding a machine by name (Tailscale vouches, no code)', () => {
  const machineIn = async (hubD: TestDaemon, id: string) => (await http<HubState>(hubD.daemon, 'GET', '/api/state')).body.machines.filter((m) => m.id === id);

  test('the hub gets the token from the machine itself, and adding again refreshes the entry', async () => {
    const machine = await startTestDaemon({ remoteListener: true, testIdentity: () => ({ ok: true }) });
    const hubD = await startTestDaemon();
    try {
      const id = machine.daemon.config.machineId;
      // "127.0.0.1 + port" stands in for "nestor": the request reaches the machine's Tailscale listener.
      const added = await http<MachineView>(hubD.daemon, 'POST', '/api/machines', { body: { host: '127.0.0.1', port: machine.daemon.remoteListenerPort } });
      expect(added.status).toBe(200);
      expect(added.body.id).toBe(id);
      await eventually(async () => (await machineIn(hubD, id))[0]?.status === 'online', 10_000, 'machine online');

      await http(machine.daemon, 'POST', '/api/local/rotate-token');
      const again = await http<MachineView>(hubD.daemon, 'POST', '/api/machines', { body: { host: '127.0.0.1', port: machine.daemon.remoteListenerPort } });
      expect(again.status).toBe(200);
      expect(await machineIn(hubD, id)).toHaveLength(1);
      await eventually(async () => (await machineIn(hubD, id))[0]?.status === 'online', 10_000, 'online again with the new token');
    } finally {
      await hubD.cleanup();
      await machine.cleanup();
    }
  });

  test('a machine does not hand its token to a caller Tailscale does not vouch for, nor with identity checks off', async () => {
    const refusing = await startTestDaemon({ remoteListener: true, testIdentity: () => ({ ok: false, reason: 'Tailscale user someone@else is not allowed on this machine' }) });
    const open = await startTestDaemon({ remoteListener: true, testIdentity: () => ({ ok: true }) });
    open.daemon.config.tailscale.identityCheck = 'off';
    const hubD = await startTestDaemon();
    try {
      const a = await http<{ error: string }>(hubD.daemon, 'POST', '/api/machines', { body: { host: '127.0.0.1', port: refusing.daemon.remoteListenerPort } });
      expect([a.status, a.body.error]).toEqual([400, 'Tailscale user someone@else is not allowed on this machine']);
      const b = await http<{ error: string }>(hubD.daemon, 'POST', '/api/machines', { body: { host: '127.0.0.1', port: open.daemon.remoteListenerPort } });
      expect(b.status).toBe(400);
      expect(b.body.error).toMatch(/pairing code/);
      expect((await http<HubState>(hubD.daemon, 'GET', '/api/state')).body.machines).toHaveLength(1);
    } finally {
      await hubD.cleanup();
      await open.cleanup();
      await refusing.cleanup();
    }
  });

  test('a program on the same computer gets neither the token nor a join on its address alone; with the token it is served', async () => {
    // Tailscale answers for the device and its user. On a PC with several accounts, a program of
    // any of them calls from the PC's own address.
    const pc = await startTestDaemon({ remoteListener: true, testIdentity: () => ({ ok: true, sameMachine: true }) });
    const other = await startTestDaemon();
    try {
      const listener = pc.daemon.remoteListenerPort!;
      const token = pc.daemon.config.hostToken;
      const asked = await rawRequest(listener, 'POST', '/access/v1');
      expect(asked.status).toBe(403);
      expect(asked.body).toContain('same-machine');
      expect(asked.body).not.toContain(token);
      // The same through a hub: adding it by name.
      const byName = await http<{ error: string }>(other.daemon, 'POST', '/api/machines', { body: { host: '127.0.0.1', port: listener } });
      expect(byName.status).toBe(400);
      expect(byName.body.error).toMatch(/this same computer.*pairing code/);

      await expect(requestJoin(`127.0.0.1:${listener}`, { port: other.daemon.port, token: other.daemon.config.hostToken })).rejects.toThrow(/this same computer.*pairing code/);
      expect(await machineIn(pc, other.daemon.config.machineId)).toHaveLength(0);

      // The token is what a program on this computer is known by, here as on 127.0.0.1.
      expect((await rawRequest(listener, 'GET', '/host/v1/info')).status).toBe(401);
      expect((await rawRequest(listener, 'GET', '/host/v1/info', { authorization: `Bearer ${token}` })).status).toBe(200);
      expect(await rawUpgrade(listener, '/host/v1/events', token)).toBe('101');
      // Which is how the other account's hub adds it: with the pairing code.
      const code = encodePairingCode({ name: 'the-other-account', host: '127.0.0.1', port: listener, token });
      const added = await http<MachineView>(other.daemon, 'POST', '/api/machines', { body: { pairingCode: code } });
      expect([added.status, added.body.id]).toEqual([200, pc.daemon.config.machineId]);
      await eventually(async () => (await machineIn(other, added.body.id))[0]?.status === 'online', 10_000, 'added with its pairing code');
    } finally {
      await other.cleanup();
      await pc.cleanup();
    }
  });

  test('a web page gets nothing from that listener, also on a device Tailscale vouches for', async () => {
    const machine = await startTestDaemon({ remoteListener: true, testIdentity: () => ({ ok: true }) });
    try {
      const port = machine.daemon.remoteListenerPort!;
      const token = machine.daemon.config.hostToken;
      const page = 'http://pages.example:7420';
      // What a hub sends carries no Origin, and it is handed the token.
      const hub = await rawRequest(port, 'POST', '/access/v1');
      expect(hub.status).toBe(200);
      expect(hub.body).toContain(token);
      // A browser adds Origin to every POST: the page's own, or "null" for a page that hides it.
      // Host is the page's too when its name has been pointed at this address.
      for (const origin of [page, 'null']) {
        const asked = await rawRequest(port, 'POST', '/access/v1', { host: 'pages.example:7420', origin });
        expect(asked.status).toBe(403);
        expect(asked.body).not.toContain(token);
      }
      // The same for a join, for the host API with the right token, and for a WebSocket.
      const join = await rawRequest(port, 'POST', '/hub/v1/join', { origin: page, 'content-type': 'text/plain' }, JSON.stringify({ port: 1, token }));
      expect(join.status).toBe(403);
      expect((await rawRequest(port, 'GET', '/host/v1/info', { authorization: `Bearer ${token}`, origin: page })).status).toBe(403);
      expect((await rawRequest(port, 'GET', '/host/v1/info', { authorization: `Bearer ${token}` })).status).toBe(200);
      expect(await rawUpgrade(port, '/host/v1/events', token, page)).toBe('403');
      expect(await rawUpgrade(port, '/host/v1/events', token)).toBe('101');
    } finally {
      await machine.cleanup();
    }
  });
});
