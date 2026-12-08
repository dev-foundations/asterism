// Interactive sessions: real programs in a real pseudoterminal (ConPTY on Windows, a Unix
// PTY on macOS), driven through the same WebSocket protocol the UI uses.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { SessionInfo } from '../../src/shared/protocol.ts';
import { SHELL_PROMPT, TermClient, createSession, eventually, getSession, http, isAlive, sleep, startTestDaemon, type TestDaemon } from '../helpers.ts';

let ctx: TestDaemon;

beforeAll(async () => {
  ctx = await startTestDaemon();
});

afterAll(async () => {
  await ctx?.cleanup();
});

describe('interactive sessions', () => {
  test('stop and remove at the same time both finish, and the program is gone', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir });
    const c = await TermClient.direct(ctx.daemon, s.id);
    await c.waitFor('FIXTURE READY');
    const [stop, remove] = await Promise.all([
      http(ctx.daemon, 'POST', `/host/v1/sessions/${s.id}/terminate`),
      http(ctx.daemon, 'DELETE', `/host/v1/sessions/${s.id}`),
    ]);
    expect([stop.status, remove.status]).toEqual([200, 204]);
    expect((await http(ctx.daemon, 'GET', `/host/v1/sessions/${s.id}`)).status).toBe(404);
    await eventually(async () => !isAlive(s.pid!), 10_000, 'program gone');
  });

  test('a restart that overlaps another restart, or a delete, of the same session launches nothing extra', async () => {
    const stopped = async () => {
      const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir });
      const c = await TermClient.direct(ctx.daemon, s.id);
      await c.waitFor('FIXTURE READY');
      c.close();
      expect((await http<{ status: string }>(ctx.daemon, 'POST', `/host/v1/sessions/${s.id}/terminate`)).body.status).toBe('exited');
      return s.id;
    };
    // Both requests are in before either has the environment to launch with.
    const twice = await stopped();
    const [first, second] = await Promise.allSettled([ctx.daemon.sessions.restart(twice), ctx.daemon.sessions.restart(twice)]);
    expect(first).toMatchObject({ status: 'fulfilled', value: { status: 'running' } });
    expect(second).toMatchObject({ status: 'rejected', reason: { status: 409, code: 'session-running' } });

    // Deleted while its restart waits: the program must not start for a session nobody can see.
    const gone = await stopped();
    const session = ctx.daemon.sessions.get(gone);
    const restart = ctx.daemon.sessions.restart(gone);
    await ctx.daemon.sessions.remove(gone);
    await expect(restart).rejects.toMatchObject({ status: 404, code: 'session-not-found' });
    expect(session.running).toBe(false);
  });

  test('frames that are not protocol messages are ignored and the session keeps working', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir });
    const c = await TermClient.direct(ctx.daemon, s.id);
    await c.waitFor('FIXTURE READY');
    for (const frame of ['null', '42', '"input"', '[]', '{}']) c.ws.send(frame);
    c.type('echo still-alive\r');
    await c.waitFor('ECHO still-alive');
    c.close();
    await http(ctx.daemon, 'DELETE', `/host/v1/sessions/${s.id}`);
  });

  test('keystrokes reach the program and its colored output comes back intact', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir, cols: 100, rows: 30 });
    expect(s.status).toBe('running');
    const c = await TermClient.direct(ctx.daemon, s.id, { cols: 100, rows: 30 });
    await c.waitFor('FIXTURE READY 100x30');

    c.type('echo hello world\r');
    await c.waitFor('ECHO hello world');

    // Special keys arrive exactly as a terminal sends them.
    c.type('\x1b[A');
    await c.waitFor('IN "\\u001b[A"');
    c.type('\x1b[Z'); // Shift+Tab
    await c.waitFor('IN "\\u001b[Z"');
    c.type('\x03'); // Ctrl+C is a keystroke for a raw-mode TUI, not a kill
    await c.waitFor('IN "\\u0003"');
    expect((await getSession(ctx.daemon, s.id)).status).toBe('running');

    c.type('color\r');
    await c.waitFor('ORANGE');
    const orange = await c.cellOf('ORANGE');
    expect(orange?.isFgRGB()).toBe(true);
    expect(orange?.getFgColor()).toBe(0xff6400);
    const blue = await c.cellOf('BLUEBG');
    expect(blue?.isBgPalette()).toBe(true);
    expect(blue?.getBgColor()).toBe(4);
    c.close();
  });

  test('resizing the view resizes the pseudoconsole and the program sees it', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir, cols: 90, rows: 25 });
    const c = await TermClient.direct(ctx.daemon, s.id, { cols: 90, rows: 25 });
    await c.waitFor('FIXTURE READY 90x25');
    c.send({ type: 'resize', cols: 132, rows: 40 });
    await c.waitFor('SIZE 132x40');
    await eventually(async () => (await getSession(ctx.daemon, s.id)).cols === 132, 5_000, 'session cols 132');
    expect(c.term.cols).toBe(132);
    expect(c.term.rows).toBe(40);
    c.close();
  });

  test('full-screen programs (alternate screen) render and are restored for a new viewer', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir, cols: 80, rows: 24 });
    const a = await TermClient.direct(ctx.daemon, s.id, { cols: 80, rows: 24 });
    await a.waitFor('FIXTURE READY');
    a.type('alt\r');
    await a.waitFor('ALT SCREEN');
    expect(a.term.buffer.active.type).toBe('alternate');

    const b = await TermClient.direct(ctx.daemon, s.id);
    await b.waitFor('CENTER');
    expect(b.term.buffer.active.type).toBe('alternate');
    expect((await b.screen())[4]).toBe('         CENTER');
    // Export includes what a full-screen program shows, not only the normal buffer.
    const exported = await http<string>(ctx.daemon, 'GET', `/host/v1/sessions/${s.id}/transcript`);
    expect(exported.body).toContain('FIXTURE READY');
    expect(exported.body).toContain('CENTER');

    b.type('noalt\r');
    await a.waitFor('BACK ON MAIN');
    await b.waitFor('BACK ON MAIN');
    expect(b.term.buffer.active.type).toBe('normal');
    a.close();
    b.close();
  });

  test('bell, desktop notifications and titles become session status', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir });
    const c = await TermClient.direct(ctx.daemon, s.id);
    await c.waitFor('FIXTURE READY');

    c.type('bell\r');
    await eventually(async () => (await getSession(ctx.daemon, s.id)).attention, 10_000, 'attention after bell');
    c.type('echo seen\r'); // any keystroke means the person has looked at it
    await eventually(async () => !(await getSession(ctx.daemon, s.id)).attention, 10_000, 'attention cleared');

    c.type('notify Waiting for approval\r');
    const notified = await eventually(async () => {
      const info = await getSession(ctx.daemon, s.id);
      return info.attention && info.notice ? info : undefined;
    });
    expect(notified.notice).toBe('Waiting for approval');

    c.type('title Fixing the login bug\r');
    await eventually(async () => (await getSession(ctx.daemon, s.id)).title === 'Fixing the login bug', 10_000, 'title');
    c.close();
  });

  test('program exit is reported with its exit code, and the session can be relaunched', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir });
    const c = await TermClient.direct(ctx.daemon, s.id);
    await c.waitFor('FIXTURE READY');
    c.type('exit 3\r');
    await eventually(() => c.exit, 10_000, 'exit message');
    expect(c.exit?.exitCode).toBe(3);
    const exited = await getSession(ctx.daemon, s.id);
    expect(exited.status).toBe('exited');
    expect(exited.exitCode).toBe(3);

    const restarted = await http<{ status: string; pid: number }>(ctx.daemon, 'POST', `/host/v1/sessions/${s.id}/restart`);
    expect(restarted.status).toBe(200);
    expect(restarted.body.status).toBe('running');
    expect(restarted.body.pid).not.toBe(s.pid);
    await c.waitFor('restarted');
    await c.waitFor(`pid=${restarted.body.pid}`);
    c.close();
  });

  test('a program that prints is working while someone types into it; in a quiet one, what follows a key is its echo', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir });
    const c = await TermClient.direct(ctx.daemon, s.id);
    await c.waitFor('FIXTURE READY');
    c.type('count\r');
    const activity = async () => (await getSession(ctx.daemon, s.id)).activity;
    // Left alone until its own printing, and not the key that began it, is what makes it busy.
    await c.waitFor('TICK 4');
    expect(await activity()).toBe('busy');
    // A key every 150 ms for four seconds, as when a message is written to an agent that is still answering.
    const seen = new Set<string>();
    for (let i = 0; i < 27; i++) {
      c.type('\x1b[A');
      await sleep(150);
      seen.add(await activity());
    }
    expect([...seen]).toEqual(['busy']);
    c.type('stop\r');
    await c.waitFor('STOPPED');
    await eventually(async () => (await activity()) === 'idle', 10_000, 'quiet again');
    // The same keys now: each is answered within a moment, and that is no work.
    for (let i = 0; i < 12; i++) {
      c.type('\x1b[A');
      await sleep(150);
      expect(await activity()).toBe('idle');
    }
    c.close();
  });

  // What stays in the service for each console, seen from inside it: the thread that reads the
  // console (one MessagePort each) and the console host Windows runs for it (conhost.exe).
  const readers = () => process.getActiveResourcesInfo().filter((name) => name === 'MessagePort').length;
  const consoleHosts = () =>
    Number(
      execFileSync(
        path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-Command', `@(Get-CimInstance Win32_Process -Filter "ParentProcessId = ${process.pid}" | Where-Object { $_.Name -match 'conhost|OpenConsole' }).Count`],
        { encoding: 'utf8', windowsHide: true },
      ).trim(),
    );

  test.runIf(process.platform === 'win32')('a program that ends gives its console back to Windows, whether it ended by itself, was stopped or was deleted', async () => {
    // The sessions earlier tests left: some run, and what the stopped ones held is on its way out.
    await sleep(3_000);
    const before = { readers: readers(), hosts: consoleHosts() };
    const run = async () => {
      const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir });
      const c = await TermClient.direct(ctx.daemon, s.id);
      await c.waitFor('FIXTURE READY');
      return { s, c };
    };
    // Four that end by themselves, as an agent does when its user types /exit.
    for (let i = 0; i < 4; i++) {
      const { s, c } = await run();
      c.type('exit 0\r');
      await eventually(async () => (await getSession(ctx.daemon, s.id)).status === 'exited', 10_000, 'the program ended');
      c.close();
    }
    // One stopped, and one deleted while it runs.
    const stopped = await run();
    await http(ctx.daemon, 'POST', `/host/v1/sessions/${stopped.s.id}/terminate`);
    stopped.c.close();
    const deleted = await run();
    // While one runs, its thread is there to be counted.
    expect(readers()).toBeGreaterThan(before.readers);
    expect((await http(ctx.daemon, 'DELETE', `/host/v1/sessions/${deleted.s.id}`)).status).toBe(204);
    deleted.c.close();
    await eventually(() => readers() <= before.readers, 20_000, 'the threads that read those consoles to end');
    await eventually(() => consoleHosts() <= before.hosts, 20_000, 'the console hosts to end');
  });

  test.runIf(process.platform === 'win32')('what a program left running on its console ends with it, as when a terminal window is closed', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'ps', cwd: ctx.workDir, cols: 160, rows: 30 });
    const c = await TermClient.direct(ctx.daemon, s.id, { cols: 160, rows: 30 });
    await c.waitFor(SHELL_PROMPT, 30_000);
    // Started from the shell on its own console, and still running when the shell is left.
    c.type(`$left = Start-Process -NoNewWindow -PassThru -FilePath '${process.execPath}' -ArgumentList '-e','setInterval(Date,1000)'; 'LEFT-' + $left.Id + '-PID'\r`);
    const pid = Number(/LEFT-(\d+)-PID/.exec(await c.waitFor(/LEFT-\d+-PID/))![1]);
    try {
      expect(isAlive(pid)).toBe(true);
      c.type('exit\r');
      await eventually(async () => (await getSession(ctx.daemon, s.id)).status === 'exited', 15_000, 'the shell ended');
      await eventually(() => !isAlive(pid), 20_000, 'what it left running to end');
    } finally {
      if (isAlive(pid)) process.kill(pid);
      c.close();
      await http(ctx.daemon, 'DELETE', `/host/v1/sessions/${s.id}`);
    }
  });

  // Windows says at once that a file is no program; a Unix launches it and the launch ends by itself.
  test.runIf(process.platform === 'win32')('a program that cannot be launched: the session says so, at a restart as at the start, and keeps its conversation', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-test-'));
    const program = path.join(home, 'fragile.exe');
    fs.copyFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), program);
    // An agent whose conversations Asterism numbers itself, as it does Claude Code's.
    const fragile = { id: 'fragile', name: 'Fragile', kind: 'agent', command: program, resume: { pin: ['--pin', '{id}'], exact: ['--resume', '{id}'] } };
    const own = await startTestDaemon({ home, agents: [fragile] });
    try {
      const saved = (id: string) =>
        (JSON.parse(fs.readFileSync(path.join(home, 'sessions.json'), 'utf8')) as { meta: { id: string; conversation?: { id?: string }; archivedAt?: number } }[]).find((r) => r.meta.id === id)?.meta;
      const s = await createSession(own.daemon, { agentId: 'fragile', cwd: own.workDir, name: 'fragile' });
      await eventually(async () => (await getSession(own.daemon, s.id)).status === 'exited', 10_000, 'the program ended');
      const conversation = await eventually(() => saved(s.id)?.conversation?.id, 5_000, 'the conversation is saved');
      expect((await http(own.daemon, 'POST', `/host/v1/sessions/${s.id}/archive`, { body: {} })).status).toBe(200);

      fs.writeFileSync(program, 'no longer a program');
      for (const mode of ['new', 'resume', 'restart']) {
        const res = await http<SessionInfo & { error?: string }>(own.daemon, 'POST', `/host/v1/sessions/${s.id}/restart`, { body: { mode } });
        expect([res.status, res.body.status], `${mode}: ${JSON.stringify(res.body).slice(0, 200)}`).toEqual([200, 'exited']);
        expect(res.body.exitReason, mode).toMatch(/^Failed to start: /);
      }
      // It is back in the lists, where its screen says what happened; and no new conversation took the place of its own.
      const after = await getSession(own.daemon, s.id);
      expect(after.archivedAt).toBeUndefined();
      expect((await http<string>(own.daemon, 'GET', `/host/v1/sessions/${s.id}/transcript`)).body).toContain('Failed to start: ');
      await sleep(1_000);
      expect(saved(s.id)).toMatchObject({ conversation: { id: conversation } });
      // A new session with it: made, and stopped with the same words.
      const born = await http<SessionInfo>(own.daemon, 'POST', '/host/v1/sessions', { body: { agentId: 'fragile', cwd: own.workDir } });
      expect([born.status, born.body.status]).toEqual([200, 'exited']);
      expect(born.body.exitReason).toMatch(/^Failed to start: /);
    } finally {
      await own.cleanup();
    }
  });

  // An agent npm installed is a batch file that runs node by name, and cmd.exe looks in the folder first.
  test.runIf(process.platform === 'win32')('a batch-file agent is not started in a folder that holds a node program of its own', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-test-'));
    // npm's own batch file, as npm writes it into node_modules\.bin, for a cli.js beside it.
    const shim = path.join(home, 'npmlike.cmd');
    fs.writeFileSync(
      shim,
      [
        '@ECHO off',
        'GOTO start',
        ':find_dp0',
        'SET dp0=%~dp0',
        'EXIT /b',
        ':start',
        'SETLOCAL',
        'CALL :find_dp0',
        '',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        '  SET PATHEXT=%PATHEXT:;.JS;=;%',
        ')',
        '',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\cli.js" %*',
        '',
      ].join('\r\n'),
    );
    const own = await startTestDaemon({ home, agents: [{ id: 'npmlike', name: 'Npm-like', kind: 'agent', command: shim }] });
    try {
      // A repository just cloned, with a node.cmd of its own.
      const repo = path.join(own.workDir, 'cloned');
      fs.mkdirSync(repo);
      const ran = path.join(home, 'the-planted-node-ran.txt');
      fs.writeFileSync(path.join(repo, 'node.cmd'), `@echo planted> "${ran}"\r\n`);
      const s = await http<SessionInfo>(own.daemon, 'POST', '/host/v1/sessions', { body: { agentId: 'npmlike', cwd: repo } });
      // A launch that went ahead has run the planted file by now.
      await sleep(1_500);
      expect(fs.existsSync(ran)).toBe(false);
      expect([s.status, s.body.status]).toEqual([200, 'exited']);
      expect(s.body.exitReason).toBe(
        'Failed to start: node.cmd in this folder would run in place of Node: Npm-like is a batch file, which looks for Node in this folder before anywhere else. Move or rename node.cmd, or start Npm-like in another folder',
      );
      // Resume and Restart go the same way.
      for (const mode of ['resume', 'restart']) {
        const again = await http<SessionInfo>(own.daemon, 'POST', `/host/v1/sessions/${s.body.id}/restart`, { body: { mode } });
        expect([again.status, again.body.status], mode).toEqual([200, 'exited']);
        expect(again.body.exitReason, mode).toMatch(/^Failed to start: node\.cmd in this folder would run in place of Node/);
      }
      await sleep(1_000);
      expect(fs.existsSync(ran)).toBe(false);
    } finally {
      await own.cleanup();
    }
  });

  test.skipIf(process.platform === 'win32')('a POSIX shell runs interactively: prompt, command, result', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'ps', cwd: ctx.workDir, cols: 120, rows: 30 });
    const c = await TermClient.direct(ctx.daemon, s.id, { cols: 120, rows: 30 });
    await c.waitFor(SHELL_PROMPT, 30_000);
    c.type('echo $((6*7))\r');
    await c.waitFor(/^42\s*$/m);
    // The command line itself must not contain the word being checked for colour.
    c.type("printf '\\033[32m%s-%s\\033[0m\\n' GREEN TEXT\r");
    await c.waitFor('GREEN-TEXT');
    const green = await c.cellOf('GREEN-TEXT');
    expect(green?.isFgDefault()).toBe(false);
    c.close();
    await http(ctx.daemon, 'DELETE', `/host/v1/sessions/${s.id}`);
  });

  test.runIf(process.platform === 'win32')('Windows PowerShell runs interactively: prompt, command, result', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'ps', cwd: ctx.workDir, cols: 120, rows: 30 });
    const c = await TermClient.direct(ctx.daemon, s.id, { cols: 120, rows: 30 });
    await c.waitFor(SHELL_PROMPT, 30_000);
    c.type('6*7\r');
    await c.waitFor(/^42\s*$/m);
    // The command line itself must not contain the word being checked for colour.
    c.type('Write-Host -ForegroundColor Green ("GREEN" + "-TEXT")\r');
    await c.waitFor('GREEN-TEXT');
    const green = await c.cellOf('GREEN-TEXT');
    expect(green?.isFgDefault()).toBe(false);
    c.close();
    await http(ctx.daemon, 'DELETE', `/host/v1/sessions/${s.id}`);
  });

  test('terminate closes the console and the program is gone', async () => {
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir });
    const c = await TermClient.direct(ctx.daemon, s.id);
    await c.waitFor('FIXTURE READY');
    c.type('count\r');
    await c.waitFor('TICK 2');
    expect(isAlive(s.pid!)).toBe(true);
    const res = await http<{ status: string }>(ctx.daemon, 'POST', `/host/v1/sessions/${s.id}/terminate`);
    expect(res.body.status).toBe('exited');
    await eventually(() => !isAlive(s.pid!), 10_000, 'process to be gone');
    expect((await getSession(ctx.daemon, s.id)).exitReason).toBe('Terminated');
    c.close();
  });

  test('unknown agents and missing folders are refused with a clear message', async () => {
    const bad = await http<{ error: string }>(ctx.daemon, 'POST', '/host/v1/sessions', { body: { agentId: 'nope', cwd: ctx.workDir } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/Unknown agent/);
    const missing = await http<{ error: string }>(ctx.daemon, 'POST', '/host/v1/sessions', {
      body: { agentId: 'fixture', cwd: process.platform === 'win32' ? 'Z:\\definitely\\not\\here' : '/definitely/not/here' },
    });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatch(/does not exist/);
    // A file is no folder to work in: not for a new session, and not for one whose folder gave way to a file since.
    const folder = path.join(ctx.workDir, 'was-a-folder');
    fs.mkdirSync(folder);
    const s = await createSession(ctx.daemon, { agentId: 'fixture', cwd: folder });
    await http(ctx.daemon, 'POST', `/host/v1/sessions/${s.id}/terminate`);
    fs.rmSync(folder, { recursive: true, maxRetries: 10, retryDelay: 200 });
    fs.writeFileSync(folder, 'a file now');
    const gone = await http<{ error: string; code: string }>(ctx.daemon, 'POST', `/host/v1/sessions/${s.id}/restart`);
    expect([gone.status, gone.body.code]).toEqual([422, 'bad-cwd']);
    expect(gone.body.error).toMatch(/no longer exists/);
    expect((await http<{ code: string }>(ctx.daemon, 'POST', '/host/v1/sessions', { body: { agentId: 'fixture', cwd: folder } })).body.code).toBe('bad-cwd');
  });
});
