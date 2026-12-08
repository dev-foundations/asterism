// `asterism join <pc>`: ask the PC you work from (the hub) to manage this machine. The hub
// accepts only callers that Tailscale identifies as an allowed user, then connects back to
// this machine's Tailscale address with the host token sent here.
import { DEFAULT_PORT, type JoinRequest, type MachineView } from '../shared/protocol.ts';

/** "davinci", "davinci:7421", "100.64.1.2", "[fd7a:115c:a1e0::1]:7420" -> host and port. */
export function parseHubAddress(target: string): { host: string; port: number } {
  const t = target.trim();
  const v6 = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/i.exec(t);
  const plain = /^([a-z0-9._-]+)(?::(\d{1,5}))?$/i.exec(t);
  const m = v6 ?? plain;
  const port = m?.[2] ? Number(m[2]) : DEFAULT_PORT;
  if (!m || port < 1 || port > 65535) throw new Error(`"${target}" is not a PC name or address (examples: davinci, davinci:7420, 100.64.1.2)`);
  return { host: m[1]!, port };
}

export async function requestJoin(target: string, body: JoinRequest): Promise<MachineView> {
  const { host, port } = parseHubAddress(target);
  const base = `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
  let res: Response;
  try {
    res = await fetch(`${base}/hub/v1/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
      // The body carries this machine's token: it goes to the PC that was named and no further.
      redirect: 'error',
    });
  } catch (err) {
    const e = err as { name?: string; cause?: { code?: string; message?: string } };
    if (e.cause?.message === 'unexpected redirect') throw new Error(`${host}:${port} answered with a redirect, which Asterism never does; it was not followed. Is that the PC you meant?`);
    const why = e.name === 'TimeoutError' ? 'timed out' : (e.cause?.code ?? 'no answer');
    throw new Error(`cannot reach ${host}:${port} (${why}). Is Asterism running there, and are both PCs signed in to Tailscale with the same account?`);
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  if (!res.ok) throw new Error((data as { error?: string } | undefined)?.error ?? `${host} answered HTTP ${res.status}`);
  return data as MachineView;
}
