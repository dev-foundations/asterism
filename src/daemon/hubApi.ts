import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  APP_ID,
  DEFAULT_PORT,
  encodePairingCode,
  type AddMachineRequest,
  type ArchiveSessionRequest,
  type CreateSessionRequest,
  type HideRequest,
  type HubEvent,
  type HubState,
  type LocalMachineDetails,
  type MachineView,
  type PreviewInfo,
  type PreviewRequest,
  type ResolvedFile,
  type RestartSessionRequest,
  previewKind,
  type TailnetPeer,
  UI_SOCKET_PROTOCOL,
  type UpdateMachineRequest,
  type UpdateSessionRequest,
} from '../shared/protocol.ts';
import { readJson, writeJsonAtomic, type DaemonConfig } from './config.ts';
import { HttpError, Router, readJsonBody } from './http.ts';
import type { PreviewGrants, PreviewServer } from './previews.ts';
import type { Hub } from './hub.ts';
import type { Logger } from './logger.ts';
import { Orchestrator } from './orchestrator.ts';
import { localTailscaleAddresses, tailscaleStatus } from './tailscale.ts';

export interface HubApiDeps {
  dir: string;
  config: DaemonConfig;
  hub: Hub;
  log: Logger;
  port: () => number;
  tailscaleListening: () => boolean;
  rotateHostToken: () => string;
  shutdown: () => void;
  previews: { grants: PreviewGrants; server: PreviewServer };
}

const PROXY_HIGH_WATER = 4 * 1024 * 1024;
const WORKSPACE_MAX_BYTES = 256 * 1024;

export function createHubApi(deps: HubApiDeps) {
  const { hub, log } = deps;
  const workspaceFile = path.join(deps.dir, 'workspace.json');

  /** One sender per open window of the UI. */
  const windows = new Set<(e: HubEvent) => void>();
  const orchestrator = new Orchestrator({
    dir: deps.dir,
    hub,
    log,
    broadcast: (e) => {
      for (const send of windows) send(e);
      return windows.size;
    },
  });
  const state = (): HubState => ({ ...hub.state(), orchestrator: orchestrator.view() });

  function localDetails(): LocalMachineDetails {
    const ts = localTailscaleAddresses();
    let pairingCode: string | null = null;
    let pairingError: string | undefined;
    if (!deps.config.bindTailscale) pairingError = 'Remote access is turned off in config.json (bindTailscale: false)';
    else if (!ts.ipv4) pairingError = 'Tailscale is not connected on this computer';
    else if (!deps.tailscaleListening()) pairingError = 'Waiting to listen on the Tailscale address';
    else {
      pairingCode = encodePairingCode({
        name: os.hostname(),
        host: ts.ipv4,
        port: deps.config.port,
        token: deps.config.hostToken,
      });
    }
    return {
      machineId: deps.config.machineId,
      hostname: os.hostname(),
      port: deps.config.port,
      pairingCode,
      pairingError,
      tailscale: null,
      tailscaleListening: deps.tailscaleListening(),
      identityCheck: deps.config.tailscale.identityCheck,
      dataDir: deps.dir,
    };
  }

  const router = new Router()
    .add('GET', '/api/state', () => state())
    // ---------------------------------------------------------------- machines
    .add('POST', '/api/machines', async ({ req }) => hub.add(await readJsonBody<AddMachineRequest>(req)))
    .add('PATCH', '/api/machines/:mid', async ({ req, params }) => hub.update(params.mid!, await readJsonBody<UpdateMachineRequest>(req)))
    .add('DELETE', '/api/machines/:mid', ({ params }) => {
      hub.remove(params.mid!);
    })
    .add('POST', '/api/machines/:mid/reconnect', ({ params }) => hub.reconnect(params.mid!))
    .add('GET', '/api/machines/:mid/fs', ({ params, url }) => {
      const p = url.searchParams.get('path');
      return hub.link(params.mid!).request('GET', `/fs${p ? `?path=${encodeURIComponent(p)}` : ''}`);
    })
    // ---------------------------------------------------------------- previews
    .add('POST', '/api/machines/:mid/previews', async ({ req, params }): Promise<PreviewInfo> => {
      const body = await readJsonBody<PreviewRequest>(req);
      const link = hub.link(params.mid!);
      if (!Array.isArray(body.candidates) || body.candidates.length === 0) throw new HttpError(400, 'candidates must be a list of paths');
      if (link.info && !link.info.features?.includes('files')) {
        throw new HttpError(409, `Update Asterism on ${link.record.name} to preview its files (it runs ${link.info.appVersion})`, 'host-too-old');
      }
      const { server, grants } = deps.previews;
      if (!server.port) throw new HttpError(503, 'Previews are not available right now: their port is in use. See the log.', 'previews-unavailable');
      const file = await link.request<ResolvedFile>('POST', '/files/resolve', { candidates: body.candidates.slice(0, 8) });
      const label = grants.activate(link.record.id, file);
      return { machineId: link.record.id, path: file.path, name: file.name, kind: previewKind(file.name), size: file.size, scope: file.scope, url: server.url(label, file.name) };
    })
    // ---------------------------------------------------------------- sessions
    .add('POST', '/api/machines/:mid/sessions', async ({ req, params }) =>
      hub.link(params.mid!).requestSession('POST', '/sessions', await readJsonBody<CreateSessionRequest>(req)),
    )
    .add('PATCH', '/api/machines/:mid/sessions/:sid', async ({ req, params }) =>
      hub.link(params.mid!).requestSession('PATCH', `/sessions/${encodeURIComponent(params.sid!)}`, await readJsonBody<UpdateSessionRequest>(req)),
    )
    .add('POST', '/api/machines/:mid/sessions/:sid/restart', async ({ req, params }) => {
      const body = req.headers['content-type'] ? await readJsonBody<RestartSessionRequest>(req) : {};
      const mode = body.mode === 'resume' || body.mode === 'new' ? body.mode : undefined;
      return hub.link(params.mid!).requestSession('POST', `/sessions/${encodeURIComponent(params.sid!)}/restart`, mode ? { mode } : undefined);
    })
    .add('POST', '/api/machines/:mid/sessions/:sid/terminate', ({ params }) =>
      hub.link(params.mid!).requestSession('POST', `/sessions/${encodeURIComponent(params.sid!)}/terminate`),
    )
    .add('POST', '/api/machines/:mid/sessions/:sid/archive', async ({ req, params }) => {
      const body = await readJsonBody<ArchiveSessionRequest>(req);
      return hub.link(params.mid!).requestSession('POST', `/sessions/${encodeURIComponent(params.sid!)}/archive`, { force: body.force === true });
    })
    .add('POST', '/api/machines/:mid/sessions/:sid/restore', ({ params }) =>
      hub.link(params.mid!).requestSession('POST', `/sessions/${encodeURIComponent(params.sid!)}/restore`),
    )
    .add('DELETE', '/api/machines/:mid/sessions/:sid', async ({ params }) => {
      await hub.link(params.mid!).request('DELETE', `/sessions/${encodeURIComponent(params.sid!)}`);
    })
    .add('GET', '/api/machines/:mid/sessions/:sid/transcript', async ({ params, res }) => {
      const text = await hub.link(params.mid!).requestText(`/sessions/${encodeURIComponent(params.sid!)}/transcript`);
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(text);
    })
    // ---------------------------------------------------------------- this computer
    .add('GET', '/api/local', async () => {
      const details = localDetails();
      details.tailscale = (await tailscaleStatus().catch(() => null))?.self ?? null;
      return details;
    })
    .add('POST', '/api/local/rotate-token', () => {
      deps.rotateHostToken();
      return localDetails();
    })
    .add('GET', '/api/tailscale/peers', async (): Promise<TailnetPeer[]> => {
      const peers = (await tailscaleStatus(5_000).catch(() => null))?.peers ?? [];
      return Promise.all(peers.map(detectAsterism));
    })
    // ---------------------------------------------------------------- UI layout
    .add('GET', '/api/workspace', () => readJson<unknown>(workspaceFile) ?? {})
    .add('PUT', '/api/workspace', async ({ req }) => {
      const body = await readJsonBody<unknown>(req, WORKSPACE_MAX_BYTES);
      writeJsonAtomic(workspaceFile, body);
    })
    .add('POST', '/api/admin/shutdown', () => {
      setTimeout(() => deps.shutdown(), 50);
      return { ok: true };
    })
    // ---------------------------------------------------------------- orchestrator
    // What `asterism mcp` calls, and all it calls: one tool of the fixed list at a time.
    .add('POST', '/api/orchestrator/tools/:name', async ({ req, res, params }) => {
      const body = await readJsonBody<{ arguments?: unknown; client?: unknown }>(req);
      // A wait can last minutes; it ends when the caller goes away.
      const gone = new AbortController();
      res.on('close', () => gone.abort());
      return orchestrator.call(params.name!, body, gone.signal);
    })
    // The UI's own: what the user keeps out of the orchestrator's sight.
    .add('PUT', '/api/orchestrator/hidden', async ({ req }) => orchestrator.setHidden(await readJsonBody<HideRequest>(req)));

  // ------------------------------------------------------------------ websockets

  // The page offers the UI token as a second subprotocol (UI_SOCKET_PROTOCOL): the answer names
  // only the first, so the token is never sent back.
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 4 * 1024 * 1024,
    handleProtocols: (offered) => (offered.has(UI_SOCKET_PROTOCOL) ? UI_SOCKET_PROTOCOL : false),
  });

  function handleEvents(ws: WebSocket): void {
    const send = (e: HubEvent) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(e));
    };
    send({ type: 'state', state: state() });
    const onMachine = (machine: MachineView) => send({ type: 'machine', machine });
    const onRemoved = (id: string) => send({ type: 'machine-removed', id });
    hub.on('machine', onMachine);
    hub.on('removed', onRemoved);
    windows.add(send);
    const ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.ping(), 20_000);
    ws.on('close', () => {
      clearInterval(ping);
      windows.delete(send);
      hub.off('machine', onMachine);
      hub.off('removed', onRemoved);
    });
    ws.on('error', () => undefined);
  }

  /**
   * The open terminal proxies of each machine, as the function that ends one. A terminal's own
   * connection says nothing when its machine goes to sleep or drops off the network, and the
   * page only tries again once its socket closes. So the proxies end when the machine's link
   * (which pings, and so does notice) stops being online, when the machine is reached another
   * way from then on, and when its entry is removed.
   */
  const proxies = new Map<string, Set<(code: number, reason: string) => void>>();
  const reachable = new Set<string>();
  const endProxies = (machineId: string, code: number, reason: string) => {
    for (const end of [...(proxies.get(machineId) ?? [])]) end(code, reason);
  };
  // 4502: the page keeps trying, and is back by itself when the machine is. 4404: nothing to come back to.
  const onMachineChanged = (machine: MachineView) => {
    if (machine.status === 'online') reachable.add(machine.id);
    else if (reachable.delete(machine.id)) endProxies(machine.id, 4502, 'Machine unreachable');
  };
  const onMachineReaddressed = (id: string) => endProxies(id, 4502, 'Machine address changed');
  const onMachineRemoved = (id: string) => {
    reachable.delete(id);
    endProxies(id, 4404, 'Machine removed');
  };
  hub.on('machine', onMachineChanged);
  hub.on('readdressed', onMachineReaddressed);
  hub.on('removed', onMachineRemoved);

  /**
   * Pipe a browser terminal socket to the host's attach socket. Frames are forwarded
   * untouched; backpressure from a slow browser propagates to the host, which then
   * resyncs that viewer instead of slowing the program down.
   */
  function proxyAttach(down: WebSocket, machineId: string, sessionId: string, search: string): void {
    let up: WebSocket;
    try {
      up = hub.link(machineId).openAttach(sessionId, search);
    } catch (err) {
      down.close(4404, (err as Error).message.slice(0, 120));
      return;
    }
    const pending: { data: RawData; isBinary: boolean }[] = [];
    let resumeTimer: NodeJS.Timeout | undefined;

    const closeBoth = (code: number, reason: string) => {
      if (resumeTimer) clearInterval(resumeTimer);
      const ofMachine = proxies.get(machineId);
      if (ofMachine?.delete(closeBoth) && !ofMachine.size) proxies.delete(machineId);
      // A socket still held back never reads the host's answer to the close, and would stay
      // attached to the session there until ws gives up waiting (30 s). Only one that opened:
      // on one whose connection failed, ws's resume() throws.
      if (up.readyState === WebSocket.OPEN) up.resume();
      const safeCode = code >= 4000 && code < 5000 ? code : code === 1000 ? 1000 : 4500;
      if (down.readyState === WebSocket.OPEN || down.readyState === WebSocket.CONNECTING) down.close(safeCode, reason.slice(0, 120));
      if (up.readyState === WebSocket.OPEN) up.close(1000, 'viewer left');
      else if (up.readyState === WebSocket.CONNECTING) up.terminate();
    };
    if (!proxies.has(machineId)) proxies.set(machineId, new Set());
    proxies.get(machineId)!.add(closeBoth);

    up.on('open', () => {
      for (const m of pending.splice(0)) up.send(m.data, { binary: m.isBinary });
    });
    up.on('message', (data, isBinary) => {
      if (down.readyState !== WebSocket.OPEN) return;
      down.send(data, { binary: isBinary });
      if (down.bufferedAmount > PROXY_HIGH_WATER && !resumeTimer) {
        up.pause();
        resumeTimer = setInterval(() => {
          if (down.readyState !== WebSocket.OPEN || down.bufferedAmount < PROXY_HIGH_WATER / 4) {
            clearInterval(resumeTimer);
            resumeTimer = undefined;
            up.resume();
          }
        }, 50);
      }
    });
    up.on('unexpected-response', (_req, res) => {
      closeBoth(res.statusCode === 404 ? 4404 : 4502, res.statusCode === 404 ? 'Session not found' : `Host answered HTTP ${res.statusCode}`);
    });
    up.on('close', (code, reason) => closeBoth(code === 1006 ? 4502 : code, reason.toString() || 'Host connection closed'));
    up.on('error', (err) => {
      log.debug('attach upstream error', { machineId, error: err.message });
      closeBoth(4502, 'Machine unreachable');
    });

    down.on('message', (data, isBinary) => {
      if (up.readyState === WebSocket.OPEN) up.send(data, { binary: isBinary });
      else if (up.readyState === WebSocket.CONNECTING && pending.length < 256) pending.push({ data, isBinary });
    });
    down.on('close', () => closeBoth(1000, 'viewer left'));
    down.on('error', () => undefined);
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean {
    if (url.pathname === '/api/events') {
      wss.handleUpgrade(req, socket, head, (ws) => handleEvents(ws));
      return true;
    }
    const m = /^\/api\/machines\/([^/]+)\/sessions\/([^/]+)\/attach$/.exec(url.pathname);
    if (!m) return false;
    const machineId = decodeURIComponent(m[1]!);
    const sessionId = decodeURIComponent(m[2]!);
    const cols = url.searchParams.get('cols');
    const rows = url.searchParams.get('rows');
    const search = cols && rows ? `?cols=${encodeURIComponent(cols)}&rows=${encodeURIComponent(rows)}` : '';
    wss.handleUpgrade(req, socket, head, (ws) => proxyAttach(ws, machineId, sessionId, search));
    return true;
  }

  function close(): void {
    hub.off('machine', onMachineChanged);
    hub.off('readdressed', onMachineReaddressed);
    hub.off('removed', onMachineRemoved);
    orchestrator.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  }

  return { router, handleUpgrade, close, localDetails };
}

/** Does this Tailscale device run Asterism on the default port? (Short probe, run in parallel.) */
async function detectAsterism(peer: TailnetPeer): Promise<TailnetPeer> {
  if (!peer.online || !peer.ipv4) return peer;
  try {
    const res = await fetch(`http://${peer.ipv4}:${DEFAULT_PORT}/healthz`, { signal: AbortSignal.timeout(1_500) });
    const body = (await res.json()) as { app?: string; version?: string };
    if (body.app === APP_ID) return { ...peer, asterism: body.version ?? '?' };
    if (body.app === 'agent-control-center') return { ...peer, legacy: true };
  } catch {
    // nothing there, or not reachable
  }
  return peer;
}
