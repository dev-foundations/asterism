import { ArrowUp, Check, ChevronRight, Copy, FolderInput, FolderOpen, Home, KeyRound, Loader2, Monitor, Pencil, Play, Plus, RefreshCw, Trash2, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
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
  folderProject,
  machineById,
  newSessionPrefs,
  projectFolder,
  projectNames,
  reconnectMachine,
  recentFolders,
  removeMachine,
  renameSession,
  saveNewSessionPrefs,
  sessionByRef,
  toast,
  useStore,
  type Dialog,
} from '../lib/store.ts';
import { AgentMark, OsGlyph } from './icons.tsx';
import { MachinePill, Modal } from './ui.tsx';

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
  const [prefs] = useState(newSessionPrefs);
  const online = machines.filter((m) => m.status === 'online');
  // Explicit choices (a machine's "+", a project's "New session") beat what was used last time;
  // a remembered machine that is offline, or an agent that is not installed, is skipped.
  const [machineId, setMachineId] = useState(
    () => dialog.machineId ?? (online.find((m) => m.id === prefs.machineId) ?? online.find((m) => m.id === localId) ?? online[0])?.id ?? localId,
  );
  const machine = machineById(machineId, machines);
  const agents = machine?.info?.agents ?? [];
  const pickAgent = (list: AgentInfo[]) => {
    const usable = (id?: string) => (id ? list.find((a) => a.id === id && a.available)?.id : undefined);
    return usable(prefs.agentId) ?? usable('claude') ?? list.find((a) => a.available)?.id;
  };
  const [agentId, setAgentId] = useState(() => dialog.agentId ?? pickAgent(agents) ?? 'claude');
  const home = machine?.info?.homeDir;
  const [cwd, setCwd] = useState(dialog.cwd ?? recentFolders(machineId)[0] ?? home ?? '');
  const [name, setName] = useState('');
  // The project follows the folder (the project of that folder's newest session, else a new
  // one named after it) until it is chosen: then the folder follows the project instead.
  const projects = useMemo(() => projectNames(machines), [machines]);
  const [group, setGroup] = useState(() => dialog.group ?? folderProject(cwd, machineId) ?? '');
  const groupChosen = useRef(dialog.group !== undefined);
  const [args, setArgs] = useState('');
  const [persistent, setPersistent] = useState(true);
  const [background, setBackground] = useState(false);
  const [advanced, setAdvanced] = useState(prefs.advanced === true);
  const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  // Another machine: the chosen project's folder there, else its most recent folder (or home),
  // and an agent that exists there.
  const shownFor = useRef(machineId);
  useEffect(() => {
    if (shownFor.current === machineId) return;
    shownFor.current = machineId;
    setBrowsing(false);
    const projectDir = groupChosen.current && group ? projectFolder(group, machineId) : undefined;
    setCwd(projectDir ?? recentFolders(machineId)[0] ?? machineById(machineId)?.info?.homeDir ?? '');
  }, [machineId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!groupChosen.current) setGroup(folderProject(cwd, machineId) ?? '');
  }, [cwd, machineId]);
  // Only a project picked from the list brings its folder: a name being typed passes through
  // other names ("docs" on the way to "docs-site") and must leave the folder alone.
  const chooseProject = (value: string, picked: boolean) => {
    groupChosen.current = true;
    setGroup(value);
    const dir = picked && value ? projectFolder(value, machineId) : undefined;
    if (dir) {
      setCwd(dir);
      setBrowsing(false);
    }
  };
  // The machine's agents may arrive after the dialog opened.
  useEffect(() => {
    if (agentId === dialog.agentId || agents.length === 0 || agents.some((a) => a.id === agentId && a.available)) return;
    const next = pickAgent(agents);
    if (next) setAgentId(next);
  }, [machineId, agents.length]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!cwd && home) setCwd(home);
  }, [home]); // eslint-disable-line react-hooks/exhaustive-deps

  const agent = agents.find((a) => a.id === agentId);
  const placeholder = `${agent?.name ?? 'Session'} · ${cwd ? folderName(cwd) : 'folder'}`;
  const ordered = [...agents].sort((a, b) => Number(b.kind === 'agent') - Number(a.kind === 'agent') || Number(b.available) - Number(a.available));
  const recent = recentFolders(machineId);

  // What "Advanced options" hides that differs from the defaults, so a closed section never surprises.
  const summary = [
    name.trim() && `name “${name.trim()}”`,
    args.trim() && 'extra arguments',
    !persistent && 'temporary',
    background && 'in the background',
  ].filter(Boolean);

  const toggleAdvanced = () => {
    setAdvanced(!advanced);
    saveNewSessionPrefs({ advanced: !advanced });
  };

  const submit = async () => {
    if (busy) return; // Enter pressed again while the first create is still running
    setError(undefined);
    if (!machine || machine.status !== 'online') return setError('Choose a machine that is online.');
    if (!agent?.available) return setError(`${agent?.name ?? 'This agent'} is not installed on ${machine.name}.`);
    if (!cwd.trim()) return setError('Choose a folder for the session.');
    setBusy(true);
    try {
      await createSession(
        machineId,
        {
          agentId,
          cwd: cwd.trim(),
          name: name.trim() || undefined,
          group: group.trim() || undefined,
          args: splitArgs(args),
          persistent,
          cols: 120,
          rows: 32,
        },
        !background,
        dialog.target,
      );
      saveNewSessionPrefs({ agentId, machineId });
      closeDialog();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Agent chips behave like radio buttons: one tab stop, arrows move the choice.
  const enabled = ordered.filter((a) => a.available);
  const focusable = enabled.some((a) => a.id === agentId) ? agentId : enabled[0]?.id;
  const onChipKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!dir || enabled.length === 0) return;
    e.preventDefault();
    const idx = enabled.findIndex((a) => a.id === agentId);
    const next = enabled[(idx + dir + enabled.length) % enabled.length]!;
    setAgentId(next.id);
    e.currentTarget.querySelector<HTMLElement>(`[data-agent="${CSS.escape(next.id)}"]`)?.focus();
  };

  return (
    <Modal
      title="New session"
      icon={<Plus size={20} color="var(--accent-text)" />}
      onClose={closeDialog}
      size="compact"
      footer={
        <>
          <span className="grow" />
          <button className="btn" onClick={closeDialog}>
            Cancel
          </button>
          <button className="btn primary" data-testid="start-session" onClick={() => void submit()} disabled={busy}>
            {busy ? <Loader2 size={15} className="spin" /> : <Play size={15} />} Start session
          </button>
        </>
      }
    >
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <span className="form-label" id="ns-agent-label">
          Agent
        </span>
        <div className="agent-chips" role="radiogroup" aria-labelledby="ns-agent-label" onKeyDown={onChipKey}>
          {agents.length === 0 && <span className="faint">Waiting for {machine?.name ?? 'the machine'}…</span>}
          {ordered.map((a) => (
            <button
              key={a.id}
              type="button"
              role="radio"
              aria-checked={a.id === agentId}
              tabIndex={a.id === focusable ? 0 : -1}
              data-agent={a.id}
              className={`agent-chip ${a.id === agentId ? 'selected' : ''}`}
              disabled={!a.available}
              onClick={() => setAgentId(a.id)}
              title={a.available ? [a.name, a.version && `v${a.version}`, a.resolvedPath].filter(Boolean).join(' · ') : `${a.name} is not installed on ${machine?.name ?? 'this machine'}`}
            >
              <AgentMark agentId={a.id} kind={a.kind} size={16} />
              {a.name}
            </button>
          ))}
        </div>

        {machines.length > 1 && (
          <>
            <label className="form-label" htmlFor="ns-machine">
              Machine
            </label>
            <select id="ns-machine" className="select" value={machineId} onChange={(e) => setMachineId(e.target.value)}>
              {machines.map((m) => (
                <option key={m.id} value={m.id} disabled={m.status !== 'online'}>
                  {m.name}
                  {m.isLocal ? ' (this computer)' : ''}
                  {m.status !== 'online' ? ` — ${MACHINE_LABEL[m.status]}` : ''}
                </option>
              ))}
            </select>
          </>
        )}

        <label className="form-label" htmlFor="ns-project">
          Project
        </label>
        <ProjectField id="ns-project" value={group} folder={cwd ? folderName(cwd) : ''} projects={projects} onChange={chooseProject} />

        <label className="form-label" htmlFor="ns-folder">
          Folder
        </label>
        <div className="form-field">
          <div className="row">
            <div className="input-with-icon grow">
              <FolderOpen size={15} />
              <input
                id="ns-folder"
                className="input mono"
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                placeholder="C:\Projects\my-app"
                spellCheck={false}
                autoFocus
              />
            </div>
            <button type="button" className={`btn ${browsing ? 'pressed' : ''}`} aria-expanded={browsing} onClick={() => setBrowsing(!browsing)} disabled={!machine || machine.status !== 'online'}>
              Browse
            </button>
          </div>
          {recent.length > 0 && !browsing && (
            <div className="chips recent">
              {recent.slice(0, 5).map((p) => (
                <button type="button" key={p} className={`chip small ${p === cwd ? 'active' : ''}`} onClick={() => setCwd(p)} title={p}>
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

        <button type="button" className="disclosure" aria-expanded={advanced} aria-controls="ns-advanced" onClick={toggleAdvanced}>
          <ChevronRight size={15} className="chev" />
          Advanced options
          {!advanced && summary.length > 0 && <span className="faint"> · {summary.join(', ')}</span>}
        </button>
        {advanced && (
          <div className="form-grid nested" id="ns-advanced">
            <label className="form-label" htmlFor="ns-name">
              Name
            </label>
            <input id="ns-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={placeholder} maxLength={80} />
            <label className="form-label" htmlFor="ns-args">
              Arguments
            </label>
            <input
              id="ns-args"
              className="input mono"
              value={args}
              onChange={(e) => setArgs(e.target.value)}
              placeholder={agentId === 'claude' ? 'e.g. --continue' : agentId === 'codex' ? 'e.g. resume' : 'Passed to the program as typed'}
              spellCheck={false}
            />
            <span />
            <div className="form-field">
              <label className="checkbox-row" title="Off: the session ends shortly after the last window showing it closes">
                <input type="checkbox" checked={persistent} onChange={(e) => setPersistent(e.target.checked)} />
                Keep running when you close the window
              </label>
              <label className="checkbox-row">
                <input type="checkbox" checked={background} onChange={(e) => setBackground(e.target.checked)} />
                Start in the background (don't open it)
              </label>
            </div>
          </div>
        )}
        {error && (
          <div className="field-error row form-wide">
            <TriangleAlert size={15} /> {error}
          </div>
        )}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

const OTHER_NAME = '\u0001other';

/**
 * A session's project: one of the existing projects, a new one named after the folder (the
 * value ''), or a new name typed in. With no projects yet it is just a text field.
 */
function ProjectField({
  id,
  value,
  folder,
  projects,
  onChange,
  autoFocus,
}: {
  id: string;
  value: string;
  folder: string;
  projects: string[];
  /** `picked`: chosen from the list (not typed). */
  onChange: (value: string, picked: boolean) => void;
  autoFocus?: boolean;
}) {
  // The folder's name is offered as a new project only while no project has that name.
  const folderTaken = !!folder && projects.includes(folder);
  const current = value === '' && folderTaken ? folder : value;
  const [typing, setTyping] = useState(() => current !== '' && !projects.includes(current));
  if (projects.length === 0) {
    return (
      <input
        id={id}
        className="input"
        value={value}
        onChange={(e) => onChange(e.target.value, false)}
        placeholder={folder ? `${folder} (the folder's name)` : "The folder's name"}
        maxLength={80}
        autoFocus={autoFocus}
      />
    );
  }
  return (
    <div className="form-field">
      <select
        id={id}
        className="select"
        autoFocus={autoFocus}
        value={typing ? OTHER_NAME : current}
        onChange={(e) => {
          const next = e.target.value;
          setTyping(next === OTHER_NAME);
          onChange(next === OTHER_NAME ? '' : next, next !== OTHER_NAME);
        }}
      >
        {!folderTaken && <option value="">{folder ? `${folder} (new project)` : 'New project, named after the folder'}</option>}
        {projects.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
        <option value={OTHER_NAME}>New project with another name…</option>
      </select>
      {typing && (
        <input
          className="input"
          aria-label="New project name"
          value={value}
          onChange={(e) => onChange(e.target.value, false)}
          placeholder={folder ? `Project name (empty: ${folder})` : 'Project name'}
          maxLength={80}
          autoFocus
        />
      )}
    </div>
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

/** Rename a session or move it to another project ("Move to project…" opens it on the project). */
function RenameDialog({ dialog }: { dialog: Extract<Dialog, { kind: 'rename' }> }) {
  const session = sessionByRef(dialog.ref);
  const machines = useStore((s) => s.machines);
  const projects = useMemo(() => projectNames(machines), [machines]);
  const moving = dialog.focus === 'project';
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
      errorToast(moving ? 'Could not move the session' : 'Could not rename the session', err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={moving ? 'Move to project' : 'Rename session'}
      subtitle={moving ? session?.name : undefined}
      icon={moving ? <FolderInput size={20} color="var(--accent-text)" /> : <Pencil size={20} color="var(--accent-text)" />}
      onClose={closeDialog}
      size="narrow"
      footer={
        <>
          <span className="grow" />
          <button className="btn" onClick={closeDialog}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !name.trim()} onClick={() => void save()}>
            {moving ? 'Move' : 'Save'}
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
          <label className="field-label" htmlFor="rn-name">
            Name
          </label>
          <input id="rn-name" className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus={!moving} maxLength={80} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="rn-project">
            Project
          </label>
          <ProjectField id="rn-project" value={group} folder={session ? folderName(session.cwd) : ''} projects={projects} onChange={setGroup} autoFocus={moving} />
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
