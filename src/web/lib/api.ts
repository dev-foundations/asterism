import type {
  AddMachineRequest,
  CreateSessionRequest,
  FsListResponse,
  HideRequest,
  HubEvent,
  HubState,
  LocalMachineDetails,
  MachineView,
  OrchestratorView,
  PreviewInfo,
  RestartSessionRequest,
  SessionInfo,
  TailnetPeer,
  UpdateMachineRequest,
  UpdateSessionRequest,
} from '../../shared/protocol.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'The Asterism service is not reachable');
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // plain text body
  }
  if (!res.ok) {
    const err = data as { error?: string; code?: string };
    throw new ApiError(res.status, err?.error ?? `HTTP ${res.status}`, err?.code);
  }
  return data as T;
}

const m = (id: string) => `/api/machines/${encodeURIComponent(id)}`;
const s = (mid: string, sid: string) => `${m(mid)}/sessions/${encodeURIComponent(sid)}`;

export const api = {
  state: () => request<HubState>('GET', '/api/state'),
  addMachine: (req: AddMachineRequest) => request<MachineView>('POST', '/api/machines', req),
  updateMachine: (id: string, patch: UpdateMachineRequest) => request<MachineView>('PATCH', m(id), patch),
  removeMachine: (id: string) => request<void>('DELETE', m(id)),
  reconnectMachine: (id: string) => request<MachineView>('POST', `${m(id)}/reconnect`),
  preview: (id: string, candidates: string[]) => request<PreviewInfo>('POST', `${m(id)}/previews`, { candidates }),
  listDir: (id: string, path?: string) => request<FsListResponse>('GET', `${m(id)}/fs${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  createSession: (mid: string, req: CreateSessionRequest) => request<SessionInfo>('POST', `${m(mid)}/sessions`, req),
  updateSession: (mid: string, sid: string, patch: UpdateSessionRequest) => request<SessionInfo>('PATCH', s(mid, sid), patch),
  /** `resume` / `new` need a host with the `resume` feature; without a mode the program is launched again. */
  restartSession: (mid: string, sid: string, mode?: RestartSessionRequest['mode']) =>
    request<SessionInfo>('POST', `${s(mid, sid)}/restart`, mode ? ({ mode } satisfies RestartSessionRequest) : undefined),
  terminateSession: (mid: string, sid: string) => request<SessionInfo>('POST', `${s(mid, sid)}/terminate`),
  archiveSession: (mid: string, sid: string, force: boolean) => request<SessionInfo>('POST', `${s(mid, sid)}/archive`, { force }),
  restoreSession: (mid: string, sid: string) => request<SessionInfo>('POST', `${s(mid, sid)}/restore`),
  deleteSession: (mid: string, sid: string) => request<void>('DELETE', s(mid, sid)),
  transcript: (mid: string, sid: string) => request<string>('GET', `${s(mid, sid)}/transcript`),
  local: () => request<LocalMachineDetails>('GET', '/api/local'),
  rotateToken: () => request<LocalMachineDetails>('POST', '/api/local/rotate-token'),
  peers: () => request<TailnetPeer[]>('GET', '/api/tailscale/peers'),
  getWorkspace: () => request<unknown>('GET', '/api/workspace'),
  /** A session or a whole project is kept out of the orchestrator's sight, or shown to it again. */
  hideFromOrchestrator: (req: HideRequest) => request<OrchestratorView>('PUT', '/api/orchestrator/hidden', req),
};

export function wsUrl(path: string): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`;
}

export function attachPath(machineId: string, sessionId: string, size?: { cols: number; rows: number }): string {
  return `${s(machineId, sessionId)}/attach${size ? `?cols=${size.cols}&rows=${size.rows}` : ''}`;
}

export type HubConnection = 'connecting' | 'online' | 'offline' | 'signed-out';

/** Live hub state over a WebSocket, reconnecting forever with backoff. */
export function connectEvents(onEvent: (e: HubEvent) => void, onStatus: (s: HubConnection) => void): () => void {
  let ws: WebSocket | undefined;
  let stopped = false;
  let attempt = 0;
  let timer: number | undefined;

  const open = () => {
    if (stopped) return;
    onStatus('connecting');
    const sock = new WebSocket(wsUrl('/api/events'));
    ws = sock;
    sock.onopen = () => {
      attempt = 0;
      onStatus('online');
    };
    sock.onmessage = (ev) => {
      try {
        onEvent(JSON.parse(ev.data as string) as HubEvent);
      } catch {
        // ignore malformed frames
      }
    };
    sock.onclose = async () => {
      if (stopped || ws !== sock) return;
      // Browsers hide the HTTP status of a refused WebSocket: ask the API why.
      try {
        await api.state();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onStatus('signed-out');
          timer = window.setTimeout(open, 5_000);
          return;
        }
      }
      onStatus('offline');
      timer = window.setTimeout(open, Math.min(8_000, 400 * 2 ** attempt++));
    };
  };
  open();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    ws?.close();
  };
}
