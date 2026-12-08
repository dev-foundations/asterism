import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TailnetPeer, TailscaleSelf } from '../shared/protocol.ts';
import type { DaemonConfig } from './config.ts';

/** 100.64.0.0/10 (Tailscale IPv4) or fd7a:115c:a1e0::/48 (Tailscale IPv6). */
export function isTailnetAddress(address: string | undefined): boolean {
  if (!address) return false;
  const a = address.toLowerCase().replace(/^::ffff:/, '');
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(a);
  if (v4) {
    const first = Number(v4[1]);
    const second = Number(v4[2]);
    return first === 100 && second >= 64 && second <= 127;
  }
  return a.startsWith('fd7a:115c:a1e0:');
}

/** An address as a socket reports its caller's and as an interface lists its own: one spelling for both. */
const plainAddress = (address: string) => address.toLowerCase().replace(/^::ffff:/, '').replace(/%.*$/, '');

/** Every address of this computer's network interfaces. */
export function ownAddresses(): string[] {
  return Object.values(os.networkInterfaces()).flatMap((addrs) => (addrs ?? []).map((a) => plainAddress(a.address)));
}

/** This machine's Tailscale addresses, read from the network interfaces (no CLI call). */
export function localTailscaleAddresses(): { ipv4?: string; ipv6?: string } {
  const out: { ipv4?: string; ipv6?: string } = {};
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.internal || !isTailnetAddress(a.address)) continue;
      if (a.family === 'IPv4') out.ipv4 ??= a.address;
      else out.ipv6 ??= a.address;
    }
  }
  return out;
}

/**
 * Where the Tailscale CLI may be, in order. A service started by launchd only has
 * /usr/bin:/bin:/usr/sbin:/sbin on PATH, so the usual macOS places are listed explicitly:
 * the CLI the app installs, Homebrew's, and the app itself (its binary is also the CLI).
 */
export function tailscaleCliCandidates(platform: NodeJS.Platform = process.platform, envPath = process.env.PATH ?? '', programFiles = process.env.ProgramFiles): string[] {
  if (platform === 'win32') {
    return [
      ...envPath.split(';').filter((d) => d.trim()).map((d) => path.win32.join(d.trim(), 'tailscale.exe')),
      path.win32.join(programFiles ?? 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
    ];
  }
  const fromPath = envPath.split(':').filter(Boolean).map((d) => path.posix.join(d, 'tailscale'));
  const known = platform === 'darwin' ? ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'] : ['/usr/bin/tailscale', '/usr/local/bin/tailscale'];
  return [...new Set([...fromPath, ...known])];
}

/**
 * Looks for the CLI among the candidates. Only a hit is remembered: Tailscale may be
 * installed after the service started, and a remembered miss would refuse every caller
 * from another machine ("whois failed") until the service is restarted.
 */
export function cliFinder(candidates: () => string[], exists: (file: string) => boolean = fs.existsSync): () => string | null {
  let found: string | undefined;
  return () => (found ??= candidates().find((c) => exists(c))) ?? null;
}

const tailscaleCli = cliFinder(() => tailscaleCliCandidates());

/**
 * The macOS app's binary acts as the CLI only when it looks started from a shell (it
 * checks TERM/SHLVL); a service has neither and would get "The Tailscale GUI failed to
 * start". TAILSCALE_BE_CLI asks for the CLI explicitly.
 */
export function tailscaleCliEnv(platform: NodeJS.Platform = process.platform, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return platform === 'darwin' ? { ...base, TAILSCALE_BE_CLI: '1' } : base;
}

function runCli(args: string[], timeoutMs = 6_000): Promise<string> {
  const cli = tailscaleCli();
  if (!cli) return Promise.reject(new Error('Tailscale CLI not found'));
  return new Promise((resolve, reject) => {
    execFile(cli, args, { env: tailscaleCliEnv(), windowsHide: true, timeout: timeoutMs, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout);
    });
  });
}

interface RawNode {
  HostName?: string;
  DNSName?: string;
  OS?: string;
  TailscaleIPs?: string[];
  Online?: boolean;
  LastSeen?: string;
  UserID?: number;
  Tags?: string[];
}

export interface RawStatus {
  BackendState?: string;
  Self?: RawNode;
  Peer?: Record<string, RawNode>;
  User?: Record<string, { LoginName?: string }>;
  CurrentTailnet?: { Name?: string; MagicDNSSuffix?: string };
}

export interface TailscaleStatus {
  self: TailscaleSelf;
  peers: TailnetPeer[];
}

let statusCache: { at: number; value: TailscaleStatus | null } | undefined;
let statusInflight: Promise<TailscaleStatus | null> | undefined;

export async function tailscaleStatus(maxAgeMs = 15_000): Promise<TailscaleStatus | null> {
  if (statusCache && Date.now() - statusCache.at < maxAgeMs) return statusCache.value;
  statusInflight ??= runCli(['status', '--json'])
    .then((out) => parseStatus(JSON.parse(out) as RawStatus))
    .catch(() => {
      const local = localTailscaleAddresses();
      return local.ipv4 ? { self: { online: true, ipv4: local.ipv4, ipv6: local.ipv6 }, peers: [] } : null;
    })
    .then((value) => {
      statusCache = { at: Date.now(), value };
      statusInflight = undefined;
      return value;
    });
  return statusInflight;
}

export function cachedTailscaleSelf(): TailscaleSelf | null {
  return statusCache?.value?.self ?? null;
}

export function parseStatus(raw: RawStatus): TailscaleStatus {
  const selfNode = raw.Self ?? {};
  const login = selfNode.UserID !== undefined ? raw.User?.[String(selfNode.UserID)]?.LoginName : undefined;
  const ips = selfNode.TailscaleIPs ?? [];
  const self: TailscaleSelf = {
    online: raw.BackendState === 'Running',
    backendState: raw.BackendState,
    ipv4: ips.find((ip) => ip.includes('.')),
    ipv6: ips.find((ip) => ip.includes(':')),
    dnsName: selfNode.DNSName?.replace(/\.$/, ''),
    hostName: selfNode.HostName,
    tailnet: raw.CurrentTailnet?.Name,
    login,
    ...((selfNode.Tags?.length ?? 0) > 0 ? { tagged: true } : {}),
  };
  const peers: TailnetPeer[] = Object.values(raw.Peer ?? {}).map((p) => ({
    hostName: p.HostName ?? p.DNSName?.split('.')[0] ?? '?',
    dnsName: p.DNSName?.replace(/\.$/, ''),
    ipv4: (p.TailscaleIPs ?? []).find((ip) => ip.includes('.')),
    os: p.OS,
    online: !!p.Online,
    lastSeen: p.LastSeen,
    self: false,
  }));
  peers.sort((a, b) => Number(b.online) - Number(a.online) || a.hostName.localeCompare(b.hostName));
  return { self, peers };
}

export interface WhoIs {
  login?: string;
  node?: string;
  tagged: boolean;
}

const whoisCache = new Map<string, { at: number; value: WhoIs | null }>();

/** Ask the local tailscaled who owns a tailnet address. Cached for a minute. */
export async function whois(address: string): Promise<WhoIs | null> {
  const ip = address.replace(/^::ffff:/, '');
  const hit = whoisCache.get(ip);
  if (hit && Date.now() - hit.at < 60_000) return hit.value;
  let value: WhoIs | null = null;
  try {
    const raw = JSON.parse(await runCli(['whois', '--json', ip])) as {
      Node?: { Name?: string; Tags?: string[] };
      UserProfile?: { LoginName?: string };
    };
    const tagged = (raw.Node?.Tags?.length ?? 0) > 0;
    value = { login: tagged ? undefined : raw.UserProfile?.LoginName, node: raw.Node?.Name?.replace(/\.$/, ''), tagged };
  } catch {
    value = null;
  }
  whoisCache.set(ip, { at: Date.now(), value });
  return value;
}

// ---------------------------------------------------------------- who is calling

export interface CallerIdentity {
  ok: boolean;
  /** Why not, for the caller and for the log. */
  reason?: string;
  /**
   * The caller is a program on this same computer. Tailscale vouches for a device and its
   * user, not for which of the computer's accounts is calling: such a caller is let in to
   * show its token, and is never given anything on its identity alone.
   */
  sameMachine?: boolean;
}

/** What the decision asks of this computer and of Tailscale (tests give their own). */
export interface IdentitySources {
  ownAddresses(): string[];
  whois(address: string): Promise<WhoIs | null>;
  self(): Promise<TailscaleSelf | undefined>;
}

// Reading the interfaces takes about 2 ms on Windows, and every request from another machine asks.
let ownAddressesRead: { at: number; value: string[] } | undefined;
const recentOwnAddresses = () => {
  if (!ownAddressesRead || Date.now() - ownAddressesRead.at > 5_000) ownAddressesRead = { at: Date.now(), value: ownAddresses() };
  return ownAddressesRead.value;
};

const liveSources: IdentitySources = { ownAddresses: recentOwnAddresses, whois, self: async () => (await tailscaleStatus())?.self };

/**
 * May the caller at this address use the listener other machines reach (see SECURITY.md,
 * "Remote hosts")? The host token is checked after this, by the listener.
 */
export async function callerIdentity(address: string | undefined, rules: DaemonConfig['tailscale'], sources: IdentitySources = liveSources): Promise<CallerIdentity> {
  if (!isTailnetAddress(address)) return { ok: false, reason: 'Only Tailscale peers may connect to this port' };
  // Asked before Tailscale is: whois of this computer's own address names its Tailscale user,
  // whichever account is calling.
  if (sources.ownAddresses().includes(plainAddress(address!))) return { ok: true, sameMachine: true };
  if (rules.identityCheck === 'off') return { ok: true };
  const who = await sources.whois(address!);
  if (!who) return { ok: false, reason: 'Could not verify the caller with Tailscale (whois failed)' };
  const allowList = rules.allowedLogins.map((l) => l.toLowerCase());
  if (who.login && allowList.includes(who.login.toLowerCase())) return { ok: true };
  if (rules.identityCheck === 'allowlist') return { ok: false, reason: `Tailscale identity ${who.login ?? who.node ?? 'unknown'} is not in tailscale.allowedLogins` };
  if (who.tagged) {
    return { ok: false, reason: `${who.node ?? 'The calling device'} is a tagged Tailscale device: it has no Tailscale user, so this machine accepts it only with tailscale.identityCheck "off" in its config.json` };
  }
  const self = await sources.self();
  if (self?.tagged) {
    return { ok: false, reason: 'This machine is a tagged Tailscale device, so there is no Tailscale user to compare with: list the logins that may manage it in tailscale.allowedLogins in its config.json' };
  }
  if (!self?.login) return { ok: false, reason: 'Could not determine the Tailscale user of this machine' };
  if (who.login?.toLowerCase() === self.login.toLowerCase()) return { ok: true };
  return { ok: false, reason: `Tailscale user ${who.login ?? 'unknown'} is not allowed on this machine` };
}
