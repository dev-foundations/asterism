// What another machine says about itself and its sessions, read before the hub keeps it or
// passes it on. A machine is someone else's computer, or an older version of this program
// with a config.json written by hand, and the UI trusts what the hub gives it: a text that
// is not a text there is a page that shows nothing. A machine applies the same reading to the
// session records it restores (sessionManager.ts), so that it runs no session a hub cannot list.
import type { AgentInfo, HostInfo, OsInfo, SessionInfo, TailscaleSelf } from '../shared/protocol.ts';

type Check = (value: unknown) => boolean;
/** One check for each field of T: a field added to the protocol does not compile until it has one. */
type Shape<T> = { [K in keyof Required<T>]: Check };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text: Check = (v) => typeof v === 'string';
const filled: Check = (v) => typeof v === 'string' && v !== '';
const number: Check = (v) => typeof v === 'number' && Number.isFinite(v);
const flag: Check = (v) => typeof v === 'boolean';
const listOf = (item: Check): Check => (v) => Array.isArray(v) && v.every(item);
const optional = (check: Check): Check => (v) => v === undefined || check(v);
const shaped = <T>(shape: Shape<T>): Check => (v) => isRecord(v) && Object.entries<Check>(shape).every(([key, check]) => check(v[key]));

const OS: Shape<OsInfo> = { platform: text, arch: text, release: text, build: number, name: text };

const AGENT: Shape<AgentInfo> = {
  id: filled,
  name: text,
  vendor: optional(text),
  kind: text,
  command: text,
  args: listOf(text),
  available: flag,
  resolvedPath: optional(text),
  version: optional(text),
  prompt: optional(flag),
};

const TAILSCALE: Shape<TailscaleSelf> = {
  online: flag,
  backendState: optional(text),
  ipv4: optional(text),
  ipv6: optional(text),
  dnsName: optional(text),
  hostName: optional(text),
  tailnet: optional(text),
  login: optional(text),
  tagged: optional(flag),
};

/** What the program itself fills in. `agents` and `tailscale` are read apart: see readHostInfo. */
const HOST: Shape<Omit<HostInfo, 'agents' | 'tailscale' | 'features'>> = {
  app: text,
  protocolVersion: number,
  appVersion: text,
  machineId: filled,
  hostname: text,
  user: text,
  homeDir: text,
  os: shaped(OS),
  startedAt: number,
};

const SESSION: Shape<SessionInfo> = {
  // Every version made its ids of these characters (base64url at first, then UUIDs).
  id: (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v),
  name: text,
  agentId: text,
  agentName: text,
  agentKind: text,
  cwd: text,
  args: listOf(text),
  group: text,
  persistent: flag,
  status: text,
  activity: text,
  attention: flag,
  notice: optional(text),
  title: text,
  pid: optional(number),
  exitCode: optional(number),
  exitReason: optional(text),
  cols: number,
  rows: number,
  clients: number,
  createdAt: number,
  startedAt: optional(number),
  exitedAt: optional(number),
  lastOutputAt: optional(number),
  lastInputAt: optional(number),
  archivedAt: optional(number),
  resume: optional(text),
  resumeFailedAt: optional(number),
  prompt: optional(text),
};

const isHostCore = shaped(HOST);
const isAgentInfo = shaped(AGENT);
const isTailscaleSelf = shaped(TAILSCALE);

export const isSessionInfo = shaped(SESSION) as (value: unknown) => value is SessionInfo;

/**
 * A machine's description of itself, or undefined when it cannot be read. What the program
 * fills in must be right. Its agents come from that machine's config.json, written by hand:
 * an entry that cannot be read is left out, not the whole machine.
 */
export function readHostInfo(value: unknown): HostInfo | undefined {
  if (!isHostCore(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.agents)) return undefined;
  return {
    ...(raw as unknown as HostInfo),
    agents: raw.agents.filter(isAgentInfo) as AgentInfo[],
    tailscale: isTailscaleSelf(raw.tailscale) ? (raw.tailscale as TailscaleSelf) : null,
    features: Array.isArray(raw.features) ? raw.features.filter(text) : undefined,
  };
}
