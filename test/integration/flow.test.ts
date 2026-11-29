// Flow control: a viewer whose connection is backed up must never slow the program down.
// It stops receiving live output and, once it has drained, gets a fresh snapshot.
import { describe, expect, test } from 'vitest';
import type { AttachServerMessage } from '../../src/shared/protocol.ts';
import { buildLaunch } from '../../src/daemon/agents.ts';
import { composeEnv } from '../../src/daemon/env.ts';
import { silentLogger } from '../../src/daemon/logger.ts';
import { Session, type SessionClient } from '../../src/daemon/session.ts';
import { FIXTURE, eventually, sleep } from '../helpers.ts';

describe('flow control', () => {
  test('a backed-up viewer is skipped, then resynced with a snapshot containing what it missed', async () => {
    const env = composeEnv(process.env, null);
    const session = new Session(
      { id: 'flow', name: 'flow', agentId: 'fixture', agentName: 'Fixture', agentKind: 'agent', cwd: process.cwd(), args: [], group: 'test', persistent: true, createdAt: Date.now() },
      { cols: 100, rows: 30 },
      { scrollback: 2_000, snapshotScrollback: 2_000, windowsBuild: 26200, log: silentLogger },
    );
    session.start(buildLaunch(process.execPath, [FIXTURE], env), env);

    let backlog = 0;
    const output: string[] = [];
    const control: AttachServerMessage[] = [];
    const viewer: SessionClient = {
      id: 'slow-viewer',
      sendControl: (m) => control.push(m),
      sendOutput: (d) => output.push(d),
      bufferedAmount: () => backlog,
      close: () => undefined,
    };
    const fast: string[] = [];
    const other: SessionClient = { id: 'fast-viewer', sendControl: () => undefined, sendOutput: (d) => fast.push(d), bufferedAmount: () => 0, close: () => undefined };

    try {
      session.attach(viewer);
      session.attach(other);
      await eventually(() => output.join('').includes('FIXTURE READY'), 15_000, 'first output');

      backlog = 10 * 1024 * 1024; // the slow viewer's socket is now 10 MB behind
      const mark = output.length;
      session.input('fast-viewer', 'echo produced-while-backed-up\r');
      await eventually(() => fast.join('').includes('ECHO produced-while-backed-up'), 10_000, 'fast viewer keeps getting output');
      await sleep(300);
      expect(output.slice(mark).join('')).not.toContain('ECHO produced-while-backed-up');
      expect(session.status).toBe('running');

      backlog = 0; // drained
      await eventually(() => control.some((m) => m.type === 'reset'), 5_000, 'reset for the slow viewer');
      await eventually(() => output.slice(mark).join('').includes('ECHO produced-while-backed-up'), 5_000, 'snapshot carries the missed output');
    } finally {
      await session.terminate();
      session.dispose();
    }
  });
});
