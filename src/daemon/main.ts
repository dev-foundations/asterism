#!/usr/bin/env node
// Asterism command line.
//   asterism serve         run the daemon in the foreground (what the sign-in task or service runs)
//   asterism start         start the daemon in the background if it is not running
//   asterism stop          stop the daemon (ends every session on this machine)
//   asterism status        show daemon, Tailscale and session status
//   asterism open          open the UI in the default browser (signs you in)
//   asterism pair          print this machine's pairing code for another hub
//   asterism rotate-token  invalidate the pairing code (remote hubs must pair again)
//   asterism url           print the sign-in URL
//   asterism join <pc>     let the PC you work from (its Tailscale name) manage this one
//   asterism mcp           the orchestrator's MCP server, for an agent to run (see docs/INSTALL.md)
//   asterism version       print the version
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HubState, LocalMachineDetails } from '../shared/protocol.ts';
import { defaultDataDir, loadConfig } from './config.ts';
import { APP_VERSION, AlreadyRunningError, startDaemon } from './daemon.ts';
import { requestJoin } from './join.ts';
import { startWithSystemd } from './linux.ts';
import { startWithLaunchd } from './macos.ts';
import { serveMcp } from './mcp.ts';
import { whoIsOnPort, type OnPort } from './ownService.ts';

const entry = fileURLToPath(import.meta.url);
const [command = 'help', ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith('--')));

function out(line = ''): void {
  process.stdout.write(line + '\n');
}

/** The command cannot go on: it ends with this line and exit code 1 (see the end of this file). */
function fail(message: string): never {
  throw new Error(message);
}

function local() {
  const dir = defaultDataDir();
  const config = loadConfig(dir);
  const base = `http://127.0.0.1:${config.port}`;
  return { dir, config, base };
}

/** Set when this command last found its own service on the port: api() signs in only then. */
let proven = false;

/** What answers on this account's port (ownService.ts). Nothing that signs in goes there before this says 'ours'. */
async function onPort(): Promise<OnPort> {
  const { config } = local();
  const found = await whoIsOnPort(config.port, config.uiToken);
  proven = found === 'ours';
  return found;
}

/** The command ends here: what answers on the port is not this account's service, and was sent nothing that signs in. */
function notOurs(found: Exclude<OnPort, 'ours' | 'none'>): never {
  const { dir, config } = local();
  const file = path.join(dir, 'config.json');
  if (found === 'other-asterism') {
    fail(`port ${config.port} answers as Asterism, but not as this account's: another account's Asterism on this computer, or one older than 0.9.0. Nothing that signs in was sent to it. Stop that one, or give this account a port of its own ("port" in ${file}).`);
  }
  fail(`port ${config.port} is used by another program; change "port" in ${file}`);
}

async function api<T>(method: string, pathname: string): Promise<T> {
  // The token is the sign-in: it goes only to a service that has just proved it holds it.
  if (!proven) throw new Error(`${pathname} was not asked: this account's service has not been found on its port`);
  const { config, base } = local();
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: { authorization: `Bearer ${config.uiToken}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`${pathname}: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

function onPath(command: string): boolean {
  return (process.env.PATH ?? '').split(':').some((d) => {
    try {
      fs.accessSync(path.join(d, command), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** false: there is no browser to open here (a Linux server without a desktop). */
function openInBrowser(url: string): boolean {
  if (process.platform === 'win32') {
    spawn(`${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\rundll32.exe`, ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return true;
  }
  if (process.platform !== 'darwin' && ((!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) || !onPath('xdg-open'))) return false;
  const child = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
  return true;
}

async function ensureRunning(): Promise<void> {
  const { dir } = local();
  const found = await onPort();
  if (found === 'ours') return;
  if (found !== 'none') notOurs(found);
  // Hand it to launchd (macOS) or systemd (Linux) when install.sh set the service up.
  if (!startWithLaunchd() && !startWithSystemd()) {
    const child = spawn(process.execPath, [...process.execArgv, entry, 'serve'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: dir,
    });
    child.unref();
  }
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const now = await onPort();
    if (now === 'ours') return;
    if (now !== 'none') notOurs(now);
  }
  fail(`the daemon did not start; see ${path.join(dir, 'logs', 'daemon.log')}`);
}

async function main(): Promise<void> {
  switch (command) {
    case 'serve': {
      let daemon;
      try {
        daemon = await startDaemon({
          dev: flags.has('--dev'),
          console: true,
          descriptor: { entry, args: ['serve'] },
        });
      } catch (err) {
        if (err instanceof AlreadyRunningError) {
          out(err.message);
          process.exit(0);
        }
        throw err;
      }
      out(`Asterism ${APP_VERSION} listening on http://127.0.0.1:${daemon.port}`);
      out(`Open the UI: asterism open   (data: ${daemon.dir})`);
      const stop = () => void daemon.close().finally(() => process.exit(0));
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      process.on('SIGBREAK', stop);
      process.on('uncaughtException', (err) => daemon.log.error('uncaught exception', { error: err.stack ?? String(err) }));
      process.on('unhandledRejection', (err) => daemon.log.error('unhandled rejection', { error: err instanceof Error ? (err.stack ?? err.message) : String(err) }));
      return;
    }
    case 'start':
      await ensureRunning();
      out(`Asterism is running on ${local().base}`);
      return;
    case 'stop': {
      const found = await onPort();
      if (found === 'none') return out('Asterism is not running');
      if (found !== 'ours') notOurs(found);
      await api('POST', '/api/admin/shutdown');
      for (let i = 0; i < 40 && (await onPort()) === 'ours'; i++) await new Promise((r) => setTimeout(r, 250));
      out('Asterism stopped');
      return;
    }
    case 'status': {
      const { base, dir } = local();
      const found = await onPort();
      if (found === 'none') {
        out(`Asterism is not running (data: ${dir})`);
        process.exitCode = 3;
        return;
      }
      if (found !== 'ours') notOurs(found);
      const [state, details] = await Promise.all([api<HubState>('GET', '/api/state'), api<LocalMachineDetails>('GET', '/api/local')]);
      out(`Asterism ${APP_VERSION} on ${base}`);
      out(`Tailscale: ${details.tailscale?.online ? `connected as ${details.tailscale.ipv4 ?? '?'}` : 'not connected'}; remote listener ${details.tailscaleListening ? 'on' : 'off'}`);
      for (const m of state.machines) {
        const running = m.sessions.filter((s) => s.status !== 'exited').length;
        out(`  ${m.isLocal ? '*' : ' '} ${m.name.padEnd(24)} ${m.status.padEnd(12)} ${running}/${m.sessions.length} sessions running${m.error ? `  (${m.error})` : ''}`);
      }
      return;
    }
    case 'open': {
      await ensureRunning();
      const { config, base } = local();
      if (!openInBrowser(`${base}/auth/login?token=${encodeURIComponent(config.uiToken)}&next=%2F`)) {
        out('There is no browser on this machine. Use Asterism from the computer you work at:');
        out('Machines > Add machine there, then this machine (its Tailscale name).');
        out('For a browser on this machine, `asterism url` prints the sign-in link.');
      }
      return;
    }
    case 'url': {
      // config.json is written here (by local()) before the port is looked at, whatever answers
      // there: the installers run this command to have it written, before the service starts.
      const { config, base } = local();
      // The link signs in. Printed when nothing answers on the port yet, or this account's service does.
      const found = await onPort();
      if (found !== 'ours' && found !== 'none') notOurs(found);
      out(`${base}/auth/login?token=${encodeURIComponent(config.uiToken)}&next=%2F`);
      return;
    }
    case 'pair': {
      await ensureRunning();
      const details = await api<LocalMachineDetails>('GET', '/api/local');
      if (!details.pairingCode) fail(details.pairingError ?? 'pairing is not available');
      out(`Machine:      ${details.hostname}`);
      out(`Tailscale IP: ${details.tailscale?.ipv4 ?? '?'}${details.tailscale?.dnsName ? `  (${details.tailscale.dnsName})` : ''}`);
      out(`Port:         ${details.port}`);
      out('');
      out('Pairing code (paste it into "Add machine" on the computer you work from):');
      out('');
      out(details.pairingCode);
      out('');
      out('Treat it like a password: it grants terminal access to this machine.');
      return;
    }
    case 'rotate-token': {
      const found = await onPort();
      if (found === 'none') fail('start the daemon first (asterism start)');
      if (found !== 'ours') notOurs(found);
      await api('POST', '/api/local/rotate-token');
      out('Host token rotated. Previously paired hubs are disconnected; pair them again with `asterism pair`.');
      return;
    }
    case 'join': {
      const target = rest.find((a) => !a.startsWith('--'));
      if (!target) fail('which PC should manage this one? Example: asterism join davinci (its name in Tailscale)');
      const { dir, config } = local();
      if (!config.bindTailscale) {
        // An installer run again without its local-only option keeps what config.json says, so
        // "reinstall" alone would not help. On Windows it is still the installer that lets
        // Tailscale addresses through the firewall, once the setting is on.
        const then = process.platform === 'win32' ? 'run install.ps1 again (it restarts the service and opens the firewall to Tailscale addresses)' : 'restart the service (asterism stop, then asterism start)';
        fail(`this PC does not accept connections from other machines: "bindTailscale" is false in ${path.join(dir, 'config.json')}. Set it to true there, then ${then}.`);
      }
      await ensureRunning();
      const machine = await requestJoin(target, { port: config.port, token: config.hostToken });
      out(`Joined ${target}: this PC is listed there as "${machine.name}".`);
      return;
    }
    case 'mcp': {
      // Run by an agent, not by a person: stdout carries the protocol and nothing else. It only
      // reads config.json (local() would also write it), and it does not start the service.
      const log = (line: string) => void process.stderr.write(`asterism mcp: ${line}\n`);
      process.on('uncaughtException', (err) => log(err.stack ?? String(err)));
      process.on('unhandledRejection', (err) => log(err instanceof Error ? (err.stack ?? err.message) : String(err)));
      await serveMcp({ dir: defaultDataDir(), version: APP_VERSION, input: process.stdin, output: process.stdout, log });
      // Once the last answer is written.
      process.stdout.write('', () => process.exit(0));
      return;
    }
    case 'version':
    case '--version':
      out(APP_VERSION);
      return;
    case 'help':
    case '--help':
    case '-h':
      {
        // The comment block at the top of this file is the help text.
        const lines = fs.readFileSync(entry, 'utf8').split(/\r?\n/).slice(1);
        const end = lines.findIndex((l) => !l.startsWith('//'));
        out(lines.slice(0, end < 0 ? lines.length : end).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
      }
      return;
    default:
      fail(`unknown command "${command}" (try: asterism help)`);
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`asterism: ${err instanceof Error ? err.message : String(err)}\n`);
  // The exit code is set and the command is left to end by itself. A process.exit() here, in
  // the moment after two requests to the service, makes Node on Windows end with an assertion
  // of its own ("!(handle->flags & UV_HANDLE_CLOSING)") and with its exit code, not this one.
  process.exitCode = 1;
  // Something still open (a service that failed half-way through its start) does not keep
  // the command waiting: it is ended, once that moment has passed.
  setTimeout(() => process.exit(1), 2_000).unref();
});
