// Linux specifics: the systemd user service that runs Asterism (written by install.sh,
// with lingering so it runs at boot without anyone logged in) and the distribution's name.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Must match UNIT in scripts/install-linux.sh. */
export const SYSTEMD_UNIT = 'asterism.service';

/** Where install.sh writes the unit: $XDG_CONFIG_HOME/systemd/user (default ~/.config). */
export function systemdUnitPath(home = os.homedir(), env: Record<string, string | undefined> = process.env): string {
  const configHome = env.XDG_CONFIG_HOME && path.posix.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.posix.join(home, '.config');
  return path.posix.join(configHome, 'systemd', 'user', SYSTEMD_UNIT);
}

/**
 * `systemctl --user` talks to the user's service manager over a socket in the user's
 * runtime folder. A shell reached with `su -` or `sudo -iu` has no XDG_RUNTIME_DIR, but the
 * folder is there while that manager runs (lingering keeps it running), so point at it.
 */
export function userBusEnv(env: NodeJS.ProcessEnv = process.env, uid = process.getuid?.(), exists: (p: string) => boolean = fs.existsSync): NodeJS.ProcessEnv {
  if (env.XDG_RUNTIME_DIR || uid === undefined) return env;
  const dir = `/run/user/${uid}`;
  return exists(path.posix.join(dir, 'bus')) ? { ...env, XDG_RUNTIME_DIR: dir } : env;
}

/**
 * Starts the service through systemd when install.sh set it up, so systemd keeps managing
 * it (restart after a crash, start at boot). false: no unit here, or systemd could not
 * start it (the caller then starts the service itself).
 *
 * A service that failed to start 5 times in a minute (the unit's start limit) is refused
 * every start until its failed state is cleared, also once the cause is fixed: `asterism
 * start` is how the user asks again, so it clears it first.
 */
export function startWithSystemd(
  platform: NodeJS.Platform = process.platform,
  unitExists: () => boolean = () => fs.existsSync(systemdUnitPath()),
  systemctl: (verb: string) => number | null = (verb) =>
    spawnSync('systemctl', ['--user', verb, SYSTEMD_UNIT], { stdio: 'ignore', env: userBusEnv(), timeout: 30_000 }).status,
): boolean {
  if (platform !== 'linux' || !unitExists()) return false;
  systemctl('reset-failed');
  return systemctl('start') === 0;
}

/** The distribution's own name from os-release, e.g. "Ubuntu 24.04.1 LTS". */
export function parseOsRelease(text: string): string | undefined {
  const vars: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    let value = m[2]!.trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) value = value.slice(1, -1).replace(/\\(["'$`\\])/g, '$1');
    vars[m[1]!] = value;
  }
  const name = (vars.PRETTY_NAME || [vars.NAME, vars.VERSION_ID].filter(Boolean).join(' ')).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return name ? name.slice(0, 80) : undefined;
}

/** "Ubuntu 24.04.1 LTS", or the kernel ("Linux 6.8.0-51-generic") without an os-release. */
export function linuxOsName(): string {
  for (const file of ['/etc/os-release', '/usr/lib/os-release']) {
    try {
      const name = parseOsRelease(fs.readFileSync(file, 'utf8'));
      if (name) return name;
    } catch {
      // try the next one
    }
  }
  return `Linux ${os.release()}`;
}
