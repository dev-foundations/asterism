import { ArrowUp, Check, Copy, FolderOpen, Home, KeyRound, Loader2, Monitor, Pencil, Plus, RefreshCw, Trash2, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  DEFAULT_PORT,
  decodePairingCode,
  type AddMachineRequest,
  type AgentInfo,
  type FsListResponse,
  type LocalMachineDetails,
  type MachineView,
  type TailnetPeer,
} from '../../shared/protocol.ts';
import { api } from '../lib/api.ts';
import { copyText } from '../lib/desktop.ts';
import { MACHINE_LABEL, folderName, timeAgo } from '../lib/format.ts';
import {
  closeDialog,
  createSession,
  errorToast,
  machineById,
  reconnectMachine,
  recentFolders,
  removeMachine,
  renameSession,
  sessionByRef,
  toast,
  useStore,
  type Dialog,
} from '../lib/store.ts';
import { AgentMark, OsGlyph } from './icons.tsx';
import { MachinePill, Modal, Toggle } from './ui.tsx';

export function DialogHost() {
  const dialog = useStore((s) => s.dialog);
  if (!dialog) return null;
  switch (dialog.kind) {
    case 'new-session':
      return <NewSessionDialog dialog={dialog} />;
    case 'add-machine':
      return <AddMachineDialog />;
    case 'machine':
      return <MachineDialog machineId={dialog.machineId} />;
    case 'rename':
      return <RenameDialog dialog={dialog} />;
    case 'confirm':
      return <ConfirmDialog dialog={dialog} />;
  }
}

// ------------------------------------------------------------------ new session

/** Split "a b 'c d'" into arguments (simple quotes and double quotes). */
function splitArgs(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(text))) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

function NewSessionDialog({ dialog }: { dialog: Extract<Dialog, { kind: 'new-session' }> }) {
  const machines = useStore((s) => s.machines);
  const localId = useStore((s) => s.localMachineId);
  const online = machines.filter((m) => m.status === 'online');
  const [machineId, setMachineId] = useState(dialog.machineId ?? (online.find((m) => m.id === localId) ?? online[0])?.id ?? localId);
  const machine = machineById(machineId, machines);
  const agents = machine?.info?.agents ?? [];
  const firstAvailable = (agents.find((a) => a.id === 'claude' && a.available) ?? agents.find((a) => a.available))?.id;
  const [agentId, setAgentId] = useState(dialog.agentId ?? firstAvailable ?? 'claude');
  const [cwd, setCwd] = useState(dialog.cwd ?? recentFolders(machineId)[0] ?? machine?.info?.homeDir ?? '');
  const [name, setName] = useState('');
  const [args, setArgs] = useState('');
  const [persistent, setPersistent] = useState(true);
  const [openNow, setOpenNow] = useState(true);
  const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    // Switching machine: pick a sensible folder and an agent that exists there.
    if (dialog.cwd && machineId === dialog.machineId) return;
    setCwd(recentFolders(machineId)[0] ?? machine?.info?.homeDir ?? '');
    if (!agents.find((a) => a.id === agentId && a.available) && firstAvailable) setAgentId(firstAvailable);
  }, [machineId]); // eslint-disable-line react-hooks/exhaustive-deps

  const agent = agents.find((a) => a.id === agentId);
  const placeholder = `${agent?.name ?? 'Session'} · ${cwd ? folderName(cwd) : 'folder'}`;
  const ordered = [...agents].sort((a, b) => Number(b.kind === 'agent') - Number(a.kind === 'agent'));

  const submit = async () => {
    if (busy) return; // Enter pressed again while the first create is still running
    setError(undefined);
    if (!machine || machine.status !== 'online') return setError('Choose a machine that is online.');
    if (!agent?.available) return setError(`${agent?.name ?? 'This agent'} is not installed on ${machine.name}.`);
    if (!cwd.trim()) return setError('Choose a working directory.');
    setBusy(true);
    try {
      const size = { cols: 120, rows: 32 };
      await createSession(
        machineId,
        { agentId, cwd: cwd.trim(), name: name.trim() || undefined, args: splitArgs(args), persistent, ...size },
        openNow,
        dialog.target,
      );
      closeDialog();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="New session"
      subtitle="Start Claude Code, Codex or another CLI on this or a remote machine."
      icon={<Plus size={22} color="var(--accent-text)" />}
      onClose={closeDialog}
      size="wide"
      footer={
        <>
          <span className="faint grow">The CLI runs exactly as installed on {machine?.name ?? 'the machine'}, with your own login and settings.</span>
          <button className="btn" onClick={closeDialog}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => void submit()} disabled={busy}>
            {busy ? <Loader2 size={15} className="spin" /> : <Check size={15} />} Create session
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="field">
          <span className="field-label">Target machine</span>
          <select className="select" value={machineId} onChange={(e) => setMachineId(e.target.value)}>
            {machines.map((m) => (
              <option key={m.id} value={m.id} disabled={m.status !== 'online'}>
                {m.name}
                {m.isLocal ? ' (this computer)' : ''} — {MACHINE_LABEL[m.status]}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <span className="field-label">Agent</span>
          {agents.length === 0 && <div className="faint">Waiting for {machine?.name ?? 'the machine'}…</div>}
          <div className="agent-cards">
            {ordered.map((a) => (
              <AgentCard key={a.id} agent={a} selected={a.id === agentId} onSelect={() => setAgentId(a.id)} />
            ))}
          </div>
        </div>

        <div className="field">
          <span className="field-label">Working directory</span>
          <div className="row">
            <div className="input-with-icon grow">
              <FolderOpen size={15} />
              <input className="input mono" value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="C:\Projects\my-app" spellCheck={false} />
            </div>
            <button type="button" className="btn" onClick={() => setBrowsing(!browsing)} disabled={!machine || machine.status !== 'online'}>
              <FolderOpen size={15} /> Browse
            </button>
          </div>
          {recentFolders(machineId).length > 0 && !browsing && (
            <div className="chips">
              {recentFolders(machineId).map((p) => (
                <button type="button" key={p} className={`chip ${p === cwd ? 'active' : ''}`} onClick={() => setCwd(p)} title={p}>
                  {folderName(p)}
                </button>
              ))}
            </div>
          )}
          {browsing && machine && (
            <FolderBrowser
              machineId={machine.id}
              start={cwd}
              onPick={(p) => {
                setCwd(p);
                setBrowsing(false);
              }}
            />
          )}
        </div>

        <div className="row" style={{ gap: 14, alignItems: 'flex-start' }}>
          <div className="field grow">
            <span className="field-label">Session name</span>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={placeholder} maxLength={80} />
          </div>
          <div className="field grow">
            <span className="field-label">Extra arguments (optional)</span>
            <input className="input mono" value={args} onChange={(e) => setArgs(e.target.value)} placeholder={agentId === 'claude' ? '--continue' : agentId === 'codex' ? 'resume' : ''} spellCheck={false} />
          </div>
        </div>

        <div className="setting-row" style={{ paddingTop: 4 }}>
          <div className="text">
            <div className="label">Persistent session</div>
            <div className="desc">Keeps running on {machine?.name ?? 'the machine'} when you close this window or lose the connection; reconnect any time.</div>
          </div>
          <Toggle on={persistent} onChange={setPersistent} label="Persistent session" />
        </div>
        <label className="checkbox-row">
          <input type="checkbox" checked={openNow} onChange={(e) => setOpenNow(e.target.checked)} />
          Open it now (otherwise it starts in the background)
        </label>
        {error && (
          <div className="field-error row" style={{ marginTop: 10 }}>
            <TriangleAlert size={15} /> {error}
          </div>
        )}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function AgentCard({ agent, selected, onSelect }: { agent: AgentInfo; selected: boolean; onSelect: () => void }) {
  return (
    <button type="button" className={`agent-card ${selected ? 'selected' : ''}`} disabled={!agent.available} onClick={onSelect} title={agent.resolvedPath ?? `${agent.command} was not found on PATH`}>
      <AgentMark agentId={agent.id} kind={agent.kind} size={28} />
      <div className="titles">
        <div className="title">{agent.name}</div>
        <div className="sub">{agent.available ? [agent.vendor, agent.version && `v${agent.version}`].filter(Boolean).join(' · ') || agent.command : 'Not installed on this machine'}</div>
      </div>
      <span className="radio" />
    </button>
  );
}

function FolderBrowser({ machineId, start, onPick }: { machineId: string; start: string; onPick: (path: string) => void }) {
  const [listing, setListing] = useState<FsListResponse>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const load = async (p?: string) => {
    setLoading(true);
    setError(undefined);
    try {
      setListing(await api.listDir(machineId, p));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      if (!listing) setListing(await api.listDir(machineId).catch(() => undefined));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load(start || undefined);
  }, [machineId]); // eslint-disable-line react-hooks/exhaustive-deps

  const crumbs = useMemo(() => {
    if (!listing) return [];
    const parts = listing.path.split(/[\\/]/).filter(Boolean);
    const sep = listing.path.includes('\\') ? '\\' : '/';
    return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join(sep) + (i === 0 && sep === '\\' ? '\\' : '') }));
  }, [listing]);

  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div className="row">
        <button type="button" className="icon-btn bordered small" title="Up" disabled={!listing?.parent} onClick={() => void load(listing?.parent ?? undefined)}>
          <ArrowUp size={14} />
        </button>
        <button type="button" className="icon-btn bordered small" title="Home folder" onClick={() => void load(listing?.home)}>
          <Home size={14} />
        </button>
        <div className="breadcrumb grow">
          {crumbs.map((c, i) => (
            <span key={c.path}>
              {i > 0 && <span className="faint">›</span>}
              <button type="button" onClick={() => void load(c.path)}>
                {c.name}
              </button>
            </span>
          ))}
        </div>
        {listing?.roots.map((r) => (
          <button type="button" key={r} className="chip" onClick={() => void load(r)}>
            {r.replace(/\\$/, '')}
          </button>
        ))}
      </div>
      <div className="folder-list">
        {loading && !listing && <div className="empty faint">Loading…</div>}
        {error && <div className="field-error" style={{ padding: 10 }}>{error}</div>}
        {listing?.entries.length === 0 && <div className="empty faint">No subfolders</div>}
        {listing?.entries.map((e) => (
          <button type="button" key={e.path} className="folder-item" onClick={() => void load(e.path)} onDoubleClick={() => onPick(e.path)}>
            <FolderOpen size={15} color="var(--accent-text)" /> {e.name}
          </button>
        ))}
      </div>
      <div className="row">
        <span className="faint grow ellipsis mono" title={listing?.path}>
          {listing?.path}
        </span>
        <button type="button" className="btn primary small" disabled={!listing} onClick={() => listing && onPick(listing.path)}>
          <Check size={14} /> Use this folder
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ add machine

/** Is this tailnet device already in the machine list? (Added by IP, MagicDNS name or host name.) */
function isListed(peer: TailnetPeer, machines: MachineView[]): boolean {
  const names = [peer.ipv4, peer.hostName, peer.dnsName, peer.dnsName?.split('.')[0]].filter(Boolean).map((n) => n!.toLowerCase());
  return machines.some((m) => names.includes(m.host.toLowerCase()));
}

function AddMachineDialog() {
  const [mode, setMode] = useState<'devices' | 'code' | 'manual'>('devices');
  const machines = useStore((s) => s.machines);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState(String(DEFAULT_PORT));
  const [token, setToken] = useState('');
  const [peers, setPeers] = useState<TailnetPeer[]>();
  const [busy, setBusy] = useState<string | false>(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    void api
      .peers()
      .then(setPeers)
      .catch(() => setPeers([]));
  }, []);

  let preview: string | undefined;
  if (mode === 'code' && code.trim()) {
    try {
      const p = decodePairingCode(code);
      preview = `${p.name} — ${p.host}:${p.port}`;
    } catch (err) {
      preview = undefined;
      if (!error && code.trim().length > 10) preview = `⚠ ${(err as Error).message}`;
    }
  }

  // The hub's machine event announces each new machine (store.ts), however it was added.
  const add = async (key: string, req: AddMachineRequest, close: boolean) => {
    if (busy) return;
    setError(undefined);
    setBusy(key);
    try {
      await api.addMachine(req);
      if (close) closeDialog();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    if (mode === 'devices') return add('typed', { host: host.trim() }, true);
    if (mode === 'code') return add('code', { pairingCode: code.trim(), name: name.trim() || undefined }, true);
    return add('manual', { name: name.trim() || undefined, host: host.trim(), port: Number(port), token: token.trim() }, true);
  };

  const ready = mode === 'code' ? !!code.trim() : mode === 'manual' ? !!host.trim() && !!token.trim() : !!host.trim();
  const sorted = [...(peers ?? [])].sort(
    (a, b) => Number(!!b.asterism) - Number(!!a.asterism) || Number(b.online) - Number(a.online) || a.hostName.localeCompare(b.hostName),
  );

  return (
    <Modal
      title="Add machine"
      subtitle="Manage another computer on your Tailscale network."
      icon={<Monitor size={22} color="var(--accent-text)" />}
      onClose={closeDialog}
      footer={
        <>
          <span className="grow" />
          <button className="btn" onClick={closeDialog}>
            Close
          </button>
          <button className="btn primary" onClick={() => void submit()} disabled={!!busy || !ready}>
            {busy === 'typed' || busy === 'code' || busy === 'manual' ? <Loader2 size={15} className="spin" /> : <Plus size={15} />} Add
          </button>
        </>
      }
    >
      <div className="segmented" style={{ marginBottom: 14 }}>
        <button className={mode === 'devices' ? 'active' : ''} onClick={() => setMode('devices')}>
          Your devices
        </button>
        <button className={mode === 'code' ? 'active' : ''} onClick={() => setMode('code')}>
          Pairing code
        </button>
        <button className={mode === 'manual' ? 'active' : ''} onClick={() => setMode('manual')}>
          Address and token
        </button>
      </div>
      {mode === 'devices' ? (
        <>
          <div className="field">
            <span className="field-label">Machine name</span>
            <input
              className="input mono"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && host.trim() && void submit()}
              placeholder="its name in Tailscale, e.g. nestor"
              spellCheck={false}
            />
            <span className="field-hint">Install Asterism there first; no options needed. Only devices on your own Tailscale account can be added.</span>
          </div>
          <div className="field">
            <span className="field-label">Your Tailscale devices</span>
            {peers === undefined ? (
              <div className="faint row">
                <Loader2 size={15} className="spin" /> Looking for Asterism on your devices…
              </div>
            ) : sorted.length === 0 ? (
              <div className="faint">No other devices found. Is Tailscale connected on this computer?</div>
            ) : (
              <div className="device-list">
                {sorted.map((p) => {
                  const listed = isListed(p, machines);
                  return (
                    <div className="device-row" key={p.ipv4 ?? p.hostName}>
                      <span className={`dot ${p.online ? 'online' : 'offline'}`} />
                      <span className="device-name">{p.hostName}</span>
                      <span className="faint">{p.os}</span>
                      <span className="grow" />
                      {listed ? (
                        <span className="faint row">
                          <Check size={14} /> In your machines
                        </span>
                      ) : p.asterism ? (
                        <button className="btn small primary" disabled={!!busy} onClick={() => void add(p.hostName, { host: p.ipv4!, name: p.hostName }, false)}>
                          {busy === p.hostName ? <Loader2 size={14} className="spin" /> : <Plus size={14} />} Add
                        </button>
                      ) : p.legacy ? (
                        <span className="warning-text">Older version: install Asterism there</span>
                      ) : (
                        <span className="faint">{p.online ? 'Asterism not found' : 'Offline'}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      ) : mode === 'code' ? (
        <div className="field">
          <span className="field-label">Pairing code</span>
          <textarea className="textarea mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="AST1.eyJ2Ijox…" spellCheck={false} />
          {preview && <span className={preview.startsWith('⚠') ? 'field-error' : 'field-hint'}>{preview}</span>}
          <span className="field-hint">For a machine on another Tailscale account: run asterism pair there.</span>
        </div>
      ) : (
        <>
          <div className="row" style={{ gap: 12 }}>
            <div className="field grow">
              <span className="field-label">Tailscale address or MagicDNS name</span>
              <input className="input mono" value={host} onChange={(e) => setHost(e.target.value)} placeholder="100.x.y.z or build-pc" spellCheck={false} />
            </div>
            <div className="field" style={{ width: 110 }}>
              <span className="field-label">Port</span>
              <input className="input" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} />
            </div>
          </div>
          <div className="field">
            <span className="field-label">Access token</span>
            <input className="input mono" value={token} onChange={(e) => setToken(e.target.value)} placeholder="hostToken from the other machine's config.json" spellCheck={false} />
          </div>
        </>
      )}
      {mode !== 'devices' && (
        <div className="field">
          <span className="field-label">Display name (optional)</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Uses the machine's name" maxLength={60} />
        </div>
      )}
      {error && (
        <div className="field-error row">
          <TriangleAlert size={15} /> {error}
        </div>
      )}
    </Modal>
  );
}

// ------------------------------------------------------------------ machine details

function MachineDialog({ machineId }: { machineId: string }) {
  const machine = useStore((s) => machineById(machineId, s.machines));
  const [name, setName] = useState(machine?.name ?? '');
  const [token, setToken] = useState('');
  const [local, setLocal] = useState<LocalMachineDetails>();
  const [showCode, setShowCode] = useState(false);
  useEffect(() => {
    if (machine?.isLocal) void api.local().then(setLocal).catch(() => undefined);
  }, [machine?.isLocal]);
  if (!machine) return null;
  const info = machine.info;

  const save = async () => {
    try {
      await api.updateMachine(machine.id, { name: name.trim() || undefined, ...(token.trim() ? { token: token.trim() } : {}) });
      toast({ kind: 'success', title: 'Machine updated' }, 2_500);
      setToken('');
    } catch (err) {
      errorToast('Could not update the machine', err);
    }
  };

  return (
    <Modal
      title={machine.name}
      subtitle={machine.isLocal ? 'This computer' : `${machine.host}:${machine.port}`}
      icon={<OsGlyph platform={info?.os.platform} size={26} />}
      onClose={closeDialog}
      size="wide"
      footer={
        <>
          {!machine.isLocal && (
            <button className="btn danger" onClick={() => removeMachine(machine)}>
              <Trash2 size={15} /> Remove
            </button>
          )}
          <span className="grow" />
          <button className="btn" onClick={() => void reconnectMachine(machine.id)}>
            <RefreshCw size={15} /> Reconnect
          </button>
          <button className="btn primary" onClick={() => void save()}>
            <Check size={15} /> Save
          </button>
        </>
      }
    >
      <div className="row" style={{ gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
        <MachinePill machine={machine} />
        {machine.latencyMs !== undefined && machine.status === 'online' && <span className="pill">{machine.latencyMs} ms</span>}
        {info && <span className="pill">{info.os.name}</span>}
        {info && <span className="pill">Asterism {info.appVersion}</span>}
        {info?.tailscale?.ipv4 && <span className="pill accent">Tailscale {info.tailscale.ipv4}</span>}
        {machine.status !== 'online' && machine.lastSeen && <span className="pill">Last seen {timeAgo(machine.lastSeen)}</span>}
      </div>
      {machine.error && machine.status !== 'online' && (
        <div className="field-error row" style={{ marginBottom: 12 }}>
          <TriangleAlert size={15} /> {machine.error}
        </div>
      )}
      <div className="row" style={{ gap: 12, alignItems: 'flex-start' }}>
        <div className="field grow">
          <span className="field-label">Display name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
        </div>
        {!machine.isLocal && (
          <div className="field grow">
            <span className="field-label">Replace access token</span>
            <input className="input mono" value={token} onChange={(e) => setToken(e.target.value)} placeholder="Only if the other machine rotated it" />
          </div>
        )}
      </div>
      {info && (
        <div className="field">
          <span className="field-label">Agents on this machine</span>
          <table className="table panel" style={{ overflow: 'hidden' }}>
            <tbody>
              {info.agents.map((a) => (
                <tr key={a.id} style={{ cursor: 'default' }}>
                  <td style={{ width: 36 }}>
                    <AgentMark agentId={a.id} kind={a.kind} size={20} />
                  </td>
                  <td>
                    <strong>{a.name}</strong>
                    <div className="faint mono ellipsis" style={{ maxWidth: 420 }} title={a.resolvedPath}>
                      {a.resolvedPath ?? `${a.command} — not found on PATH`}
                    </div>
                  </td>
                  <td>{a.available ? <span className="pill success">{a.version ? `v${a.version}` : 'Installed'}</span> : <span className="pill">Not installed</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <span className="field-hint">
            Signed in on {info.hostname} as {info.user}. Sessions start with that user's own environment, logins and settings.
          </span>
        </div>
      )}
      {machine.isLocal && local && (
        <div className="field">
          <span className="field-label">
            <KeyRound size={14} /> Pairing code for other hubs
          </span>
          {local.pairingCode ? (
            <>
              {showCode ? <div className="code-box">{local.pairingCode}</div> : <div className="faint">Hidden — it grants terminal access to this computer.</div>}
              <div className="row">
                <button className="btn small" onClick={() => setShowCode(!showCode)}>
                  {showCode ? 'Hide' : 'Show'}
                </button>
                <button
                  className="btn small"
                  onClick={() => {
                    void copyText(local.pairingCode!);
                    toast({ kind: 'success', title: 'Pairing code copied' }, 2_500);
                  }}
                >
                  <Copy size={14} /> Copy
                </button>
              </div>
            </>
          ) : (
            <div className="faint">{local.pairingError}</div>
          )}
        </div>
      )}
    </Modal>
  );
}

// ------------------------------------------------------------------ rename & confirm

function RenameDialog({ dialog }: { dialog: Extract<Dialog, { kind: 'rename' }> }) {
  const session = sessionByRef(dialog.ref);
  const [name, setName] = useState(session?.name ?? '');
  const [group, setGroup] = useState(session?.group ?? '');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      await renameSession(dialog.ref, name.trim(), group.trim());
      closeDialog();
    } catch (err) {
      errorToast('Could not rename the session', err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Rename session"
      icon={<Pencil size={20} color="var(--accent-text)" />}
      onClose={closeDialog}
      size="narrow"
      footer={
        <>
          <span className="grow" />
          <button className="btn" onClick={closeDialog}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !name.trim()} onClick={() => void save()}>
            Save
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="field">
          <span className="field-label">Name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={80} />
        </div>
        <div className="field">
          <span className="field-label">Project</span>
          <input className="input" value={group} onChange={(e) => setGroup(e.target.value)} maxLength={80} placeholder="Groups sessions on the dashboard" />
        </div>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function ConfirmDialog({ dialog }: { dialog: Extract<Dialog, { kind: 'confirm' }> }) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      title={dialog.title}
      icon={<TriangleAlert size={20} color={dialog.danger ? 'var(--danger-text)' : 'var(--warning-text)'} />}
      onClose={closeDialog}
      size="narrow"
      footer={
        <>
          <span className="grow" />
          <button className="btn" onClick={closeDialog}>
            Cancel
          </button>
          <button
            className={`btn ${dialog.danger ? 'danger' : 'primary'}`}
            disabled={busy}
            autoFocus
            onClick={async () => {
              setBusy(true);
              try {
                await dialog.onConfirm();
              } finally {
                setBusy(false);
                if (useStore.getState().dialog === dialog) closeDialog();
              }
            }}
          >
            {busy && <Loader2 size={15} className="spin" />} {dialog.confirmLabel}
          </button>
        </>
      }
    >
      <p className="muted" style={{ margin: 0 }}>
        {dialog.text}
      </p>
    </Modal>
  );
}
