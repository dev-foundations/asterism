// macOS specifics: the LaunchAgent that starts the service at login (written by
// install.sh) and the power assertion that keeps the Mac awake while sessions run.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Logger } from './logger.ts';

/** Must match LABEL in scripts/install.sh. */
export const LAUNCH_AGENT_LABEL = 'io.github.dev-foundations.asterism';

export function launchAgentPlist(home = os.homedir()): string {
  return path.posix.join(home, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
}

/**
 * Starts the service through launchd when install.sh set it up, so launchd keeps
 * managing it (restart after a crash, start at login). false: no LaunchAgent here.
 */
export function startWithLaunchd(): boolean {
  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') return false;
  const plist = launchAgentPlist();
  if (!fs.existsSync(plist)) return false;
  const domain = `gui/${process.getuid()}`;
  const loaded = spawnSync('/bin/launchctl', ['print', `${domain}/${LAUNCH_AGENT_LABEL}`], { stdio: 'ignore' }).status === 0;
  if (!loaded) spawnSync('/bin/launchctl', ['bootstrap', domain, plist], { stdio: 'ignore' });
  spawnSync('/bin/launchctl', ['kickstart', `${domain}/${LAUNCH_AGENT_LABEL}`], { stdio: 'ignore' });
  return true;
}

/**
 * Keeps the Mac from idle-sleeping while at least one session runs: a sleeping Mac drops
 * off Tailscale, so the PC you work from loses it and the agents pause. The display may
 * still sleep. `caffeinate -w` ends the assertion by itself if the service goes away.
 */
export class SleepGuard {
  private child?: ChildProcess;
  private readonly log: Logger;
  private readonly enabled: boolean;

  constructor(log: Logger, enabled = process.platform === 'darwin') {
    this.log = log;
    this.enabled = enabled && fs.existsSync('/usr/bin/caffeinate');
  }

  get active(): boolean {
    return !!this.child;
  }

  /** Call whenever the number of running sessions may have changed. */
  update(running: number): void {
    if (!this.enabled) return;
    if (running > 0 && !this.child) {
      const child = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
      child.on('error', (err) => {
        this.log.warn('cannot keep the Mac awake', { error: String(err) });
        if (this.child === child) this.child = undefined;
      });
      child.on('exit', () => {
        if (this.child === child) this.child = undefined;
      });
      this.child = child;
      this.log.info('keeping the Mac awake while sessions run', { sessions: running });
    } else if (running === 0 && this.child) {
      this.child.kill();
      this.child = undefined;
      this.log.info('no running sessions: the Mac may sleep again');
    }
  }

  stop(): void {
    this.child?.kill();
    this.child = undefined;
  }
}
