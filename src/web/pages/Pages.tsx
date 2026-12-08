import {
  Archive,
  ArchiveRestore,
  Bot,
  Boxes,
  Ellipsis,
  ExternalLink,
  Eye,
  EyeOff,
  Folder,
  FolderKanban,
  Keyboard,
  Monitor,
  MousePointerClick,
  Network,
  Plus,
  RotateCw,
  Search,
  Settings2,
  Square,
  SquareTerminal,
  Sun,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import type { LocalMachineDetails, MachineView, OrchestratorLevel, SessionInfo } from '../../shared/protocol.ts';
import { AgentMark, OsGlyph, WindowsGlyph } from '../components/icons.tsx';
import { SessionList, textMatch } from '../components/Lists.tsx';
import { DetailsPanel, SessionTree, SessionTreeActions, SidePanel } from '../components/Panels.tsx';
import { sessionMenuItems } from '../components/sessionMenu.tsx';
import { TerminalView } from '../components/TerminalView.tsx';
import { Workspace } from '../components/Workspace.tsx';
import { Empty, MachinePill, OrchestratorMarks, SessionPill, Toggle, useMenu, useNow } from '../components/ui.tsx';
import { APP_NAME } from '../../shared/protocol.ts';
import { api } from '../lib/api.ts';
import { copyText, isDesktop } from '../lib/desktop.ts';
import { MACHINE_LABEL, exitLabel, shortPath, timeAgo } from '../lib/format.ts';
import { closePanel, fittedWidths, useLayout, useNarrow, useViewportWidth } from '../lib/layout.ts';
import { DEFAULT_FONT } from '../lib/settings.ts';
import { SHORTCUT_HELP } from '../lib/shortcuts.ts';
import {
  allSessions,
  archivedSessions,
  confirmAction,
  deleteAllArchived,
  deleteSession,
  errorToast,
  focusActivePaneSoon,
  hideFromOrchestrator,
  machineById,
  openSession,
  projectOf,
  offersResume,
  refOfSessionKey,
  restartSession,
  resumeTitle,
  restoreSession,
  sessionByRef,
  showDialog,
  terminateSession,
  toast,
  updateSettings,
  useStore,
  visibleSessions,
} from '../lib/store.ts';
import { refKey } from '../lib/workspace.ts';

// ------------------------------------------------------------------ dashboard

export function DashboardPage() {
  const machines = useStore((s) => s.machines);
  const selected = useStore((s) => s.selected);
  const items = allSessions(machines);
  const running = items.filter((x) => x.session.status !== 'exited');
  const idle = running.filter((x) => x.session.activity === 'idle' && !x.session.attention).length;
  const attention = running.filter((x) => x.session.attention).length;
  const stopped = items.length - running.length;
  const online = machines.filter((m) => m.status === 'online').length;
  const projects = new Set(items.map((x) => projectOf(x.session))).size;
  const ts = machines.find((m) => m.isLocal)?.info?.tailscale;

  // No automatic pick: showing a session here makes this view its size (each resize makes the
  // agent redraw), so the preview starts only when a session is chosen.
  const session = sessionByRef(selected, machines);
  const machine = selected ? machineById(selected.machineId, machines) : undefined;

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1 className="page-title">Dashboard</h1>
          <p className="page-subtitle">Your Claude Code and Codex sessions across your machines.</p>
        </div>
        <div className="actions">
          <button className="btn primary" onClick={() => showDialog({ kind: 'new-session', target: { kind: 'tab' } })}>
            <Plus size={16} /> New session
          </button>
        </div>
      </div>
      <div className="stat-grid">
        <StatCard icon={<Monitor size={22} />} label="Machines" value={machines.length} sub={<><span className={`dot ${online === machines.length ? 'online' : 'connecting'}`} />{online === machines.length ? 'All online' : `${online} online`}</>} />
        <StatCard
          icon={<SquareTerminal size={22} />}
          label="Sessions"
          value={items.length}
          sub={<>{running.length} running · {idle} idle{attention ? ` · ${attention} need you` : ''} · {stopped} stopped</>}
        />
        <StatCard icon={<Boxes size={22} />} label="Projects" value={projects} sub="Grouped by working folder" />
        <StatCard
          icon={<Network size={22} />}
          label="Network"
          value={<span style={{ fontSize: 18 }}>Tailscale</span>}
          sub={<><span className={`dot ${ts?.online ? 'online' : 'offline'}`} />{ts?.online ? `Connected · ${ts.tailnet ?? 'private'}` : 'Not connected'}</>}
        />
      </div>
      <div className="dashboard-grid">
        <div className="panel">
          <SessionList selected={selected} />
        </div>
        <div className="panel preview" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          {session && selected ? (
            <>
              <div className="pane-header preview-header">
                <AgentMark agentId={session.agentId} kind={session.agentKind} size={15} />
                <span className="pane-title">{session.name}</span>
                <SessionPill session={session} machine={machine} compact />
                <span className="pane-meta">
                  <span className="where">
                    {session.agentName} · {machine?.name}
                    {machine?.isLocal ? ' (local)' : ''}
                  </span>
                  <span className="cwd" title={session.cwd}>
                    <Folder size={11} />
                    {shortPath(session.cwd, 48)}
                  </span>
                </span>
                <button className="btn small" onClick={() => openSession(selected)}>
                  <ExternalLink size={14} /> Open in workspace
                </button>
                {session.status === 'exited' && offersResume(session, machine) ? (
                  <button className="btn small ghost" onClick={() => void restartSession(selected, 'resume')} disabled={machine?.status !== 'online'} title={resumeTitle(session)}>
                    <RotateCw size={14} /> Resume
                  </button>
                ) : session.status === 'exited' ? (
                  <button className="btn small ghost" onClick={() => void restartSession(selected)} disabled={machine?.status !== 'online'}>
                    <RotateCw size={14} /> Restart
                  </button>
                ) : (
                  <button className="btn small ghost" onClick={() => terminateSession(selected)} disabled={machine?.status !== 'online'}>
                    <Square size={14} /> Stop
                  </button>
                )}
              </div>
              <TerminalView sessionRef={selected} />
              {session.status === 'exited' && (
                <div className="pane-banner">
                  <span className="dot exited" /> {exitLabel(session)}
                </div>
              )}
            </>
          ) : items.length > 0 ? (
            <Empty icon={<MousePointerClick size={26} />} title="Pick a session to preview it">
              <div className="muted">Click a session in the list to see its screen here; double-click opens it in the workspace.</div>
            </Empty>
          ) : (
            <Empty icon={<SquareTerminal size={26} />} title="No sessions yet">
              <div className="muted">Start Claude Code or Codex on this computer or on a machine in your tailnet.</div>
              <div className="row">
                <button className="btn primary" onClick={() => showDialog({ kind: 'new-session', agentId: 'claude', target: { kind: 'tab' } })}>
                  <AgentMark agentId="claude" size={16} /> Claude Code
                </button>
                <button className="btn" onClick={() => showDialog({ kind: 'new-session', agentId: 'codex', target: { kind: 'tab' } })}>
                  <AgentMark agentId="codex" size={16} /> Codex CLI
                </button>
              </div>
            </Empty>
          )}
        </div>
      </div>
    </div>
  );
}

function StatCard({ icon, label, value, sub }: { icon: React.ReactNode; label: string; value: React.ReactNode; sub: React.ReactNode }) {
  return (
    <div className="stat-card">
      <div className="stat-icon">{icon}</div>
      <div style={{ minWidth: 0 }}>
        <div className="stat-label">{label}</div>
        <div className="stat-value">{value}</div>
        <div className="stat-sub">{sub}</div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ sessions (workspace)

export function SessionsPage() {
  const layout = useLayout();
  const narrow = useNarrow();
  const viewport = useViewportWidth();
  const fitted = fittedWidths(layout, viewport);
  const leftShown = narrow ? layout.overlay === 'left' : layout.left.open;
  const rightShown = narrow ? layout.overlay === 'right' : layout.right.open;
  // Docked panels take room from the workspace; in a narrow window they float over it.
  const style = {
    '--left-w': `${narrow ? layout.left.width : fitted.left}px`,
    '--right-w': `${narrow ? layout.right.width : fitted.right}px`,
  } as CSSProperties;
  return (
    <div className={`sessions-page ${narrow ? 'narrow' : ''}`} style={style}>
      {leftShown && (
        <SidePanel side="left" title="Sessions" actions={<SessionTreeActions />}>
          <SessionTree />
        </SidePanel>
      )}
      <Workspace />
      {rightShown && (
        <SidePanel side="right" title="Details">
          <DetailsPanel />
        </SidePanel>
      )}
      {narrow && layout.overlay && (
        <div
          className="panel-scrim"
          onMouseDown={() => {
            closePanel(layout.overlay!);
            focusActivePaneSoon();
          }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ machines

export function MachinesPage() {
  const machines = useStore((s) => s.machines);
  const [q, setQ] = useState('');
  const [os, setOs] = useState<'all' | 'win32' | 'linux' | 'darwin'>('all');
  const countOs = (p: string) => machines.filter((m) => (m.info?.os.platform ?? 'win32') === p).length;
  const kinds = (['win32', 'linux', 'darwin'] as const).filter((k) => countOs(k) > 0);
  const list = machines.filter(
    (m) => (os === 'all' || (m.info?.os.platform ?? 'win32') === os) && `${m.name} ${m.host} ${m.info?.hostname ?? ''}`.toLowerCase().includes(q.toLowerCase()),
  );
  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1 className="page-title">Machines</h1>
          <p className="page-subtitle">This computer and the machines it manages through Tailscale.</p>
        </div>
        <div className="actions">
          <button className="btn primary" onClick={() => showDialog({ kind: 'add-machine' })}>
            <Plus size={16} /> Add machine
          </button>
        </div>
      </div>
      <div className="panel">
        <div className="panel-header">
          {kinds.length > 1 ? (
            <div className="chips">
              {(
                [
                  ['all', `All ${machines.length}`],
                  ['win32', `Windows ${countOs('win32')}`],
                  ['linux', `Linux ${countOs('linux')}`],
                  ['darwin', `macOS ${countOs('darwin')}`],
                ] as const
              )
                .filter(([id]) => id === 'all' || countOs(id) > 0)
                .map(([id, label]) => (
                  <button key={id} className={`chip ${os === id ? 'active' : ''}`} onClick={() => setOs(id)}>
                    {id === 'win32' && <WindowsGlyph size={13} color={os === id ? '#fff' : '#3b9cff'} />}
                    {id === 'darwin' && <OsGlyph platform="darwin" size={13} />}
                    {id === 'linux' && <OsGlyph platform="linux" size={13} />}
                    {label}
                  </button>
                ))}
            </div>
          ) : (
            <span className="panel-title">{machines.length === 1 ? '1 machine' : `${machines.length} machines`}</span>
          )}
          <span className="grow" />
          <div className="input-with-icon" style={{ width: 260 }}>
            <Search size={15} />
            <input className="input" placeholder="Search machines…" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
        </div>
        <table className="table">
          <thead>
            <tr>
              <th>Machine</th>
              <th>Status</th>
              <th>Tailscale</th>
              <th>Agents</th>
              <th>Sessions</th>
              <th style={{ width: 230 }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.map((m) => (
              <MachineRow key={m.id} machine={m} />
            ))}
          </tbody>
        </table>
        {list.length === 0 && <div className="empty faint">No machines match.</div>}
      </div>
    </div>
  );
}

function MachineRow({ machine }: { machine: MachineView }) {
  const sessions = visibleSessions(machine);
  const archived = machine.sessions.length - sessions.length;
  const running = sessions.filter((s) => s.status !== 'exited').length;
  const agents = machine.info?.agents.filter((a) => a.kind === 'agent' && a.available) ?? [];
  const ts = machine.isLocal ? machine.info?.tailscale?.ipv4 : machine.host;
  return (
    <tr onClick={() => showDialog({ kind: 'machine', machineId: machine.id })}>
      <td>
        <div className="row" style={{ gap: 12 }}>
          <OsGlyph platform={machine.info?.os.platform} size={26} />
          <div style={{ minWidth: 0 }}>
            <div className="row">
              <strong>{machine.name}</strong>
              {machine.isLocal && <span className="pill accent">Local</span>}
            </div>
            <div className="faint">{machine.info ? `${machine.info.os.name}${machine.isLocal ? ' · This device' : ''}` : machine.isLocal ? 'This device' : `${machine.host}:${machine.port}`}</div>
          </div>
        </div>
      </td>
      <td>
        <MachinePill machine={machine} />
        <div className="faint" style={{ marginTop: 3, fontSize: 12 }}>
          {machine.status === 'online' ? (machine.latencyMs !== undefined && !machine.isLocal ? `${machine.latencyMs} ms` : running ? 'Running' : 'Idle') : machine.lastSeen ? `Last seen ${timeAgo(machine.lastSeen)}` : machine.error ?? ''}
        </div>
      </td>
      <td>
        {ts ? (
          <span className="mono">{ts}</span>
        ) : (
          <span className="faint">{machine.isLocal ? 'Not connected' : '—'}</span>
        )}
      </td>
      <td>
        <div className="row" style={{ gap: 6 }}>
          {agents.map((a) => (
            <span key={a.id} title={`${a.name} ${a.version ?? ''}`}>
              <AgentMark agentId={a.id} kind={a.kind} size={18} />
            </span>
          ))}
          {machine.info && agents.length === 0 && <span className="faint">None found</span>}
        </div>
      </td>
      <td>
        <span className="count-badge" title={`${running} running${archived ? ` · ${archived} archived` : ''}`}>
          {sessions.length}
        </span>
      </td>
      <td onClick={(e) => e.stopPropagation()}>
        <div className="row">
          <button className="btn small" disabled={machine.status !== 'online'} onClick={() => showDialog({ kind: 'new-session', machineId: machine.id, target: { kind: 'tab' } })}>
            <Plus size={14} /> Session
          </button>
          {machine.status !== 'online' ? (
            <button className="btn small" onClick={() => void api.reconnectMachine(machine.id).catch((err) => errorToast('Reconnect failed', err))}>
              <RotateCw size={14} /> Reconnect
            </button>
          ) : (
            <button className="btn small ghost" onClick={() => showDialog({ kind: 'machine', machineId: machine.id })}>
              <Settings2 size={14} /> Details
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

// ------------------------------------------------------------------ projects

export function ProjectsPage() {
  const machines = useStore((s) => s.machines);
  const orchestrator = useStore((s) => s.orchestrator);
  const projects = useMemo(() => {
    const map = new Map<string, { machine: MachineView; session: SessionInfo }[]>();
    for (const it of allSessions(machines)) {
      const key = projectOf(it.session);
      map.set(key, [...(map.get(key) ?? []), it]);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }));
  }, [machines]);
  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1 className="page-title">Projects</h1>
          <p className="page-subtitle">Sessions grouped by project: the one chosen when they were started or moved, or else their folder's name.</p>
        </div>
      </div>
      {projects.length === 0 && (
        <Empty icon={<FolderKanban size={26} />} title="No projects yet">
          <div className="muted">Projects appear as soon as you start sessions in a folder.</div>
        </Empty>
      )}
      <div className="project-grid">
        {projects.map(([name, list]) => {
          const latest = [...list].sort((a, b) => b.session.createdAt - a.session.createdAt)[0]!;
          const running = list.filter((x) => x.session.status !== 'exited').length;
          const hidden = orchestrator.hiddenProjects.includes(name);
          return (
            <div className="panel" key={name} data-project={name}>
              <div className="panel-header">
                <FolderKanban size={18} color="var(--accent-text)" />
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="panel-title ellipsis">{name}</div>
                  <div className="faint mono ellipsis" title={latest.session.cwd}>
                    {latest.session.cwd}
                  </div>
                </div>
                <span className="pill">{running} running</span>
                {/* Like the eye of a password field: it shows whether the orchestrator sees the project, and a click changes it. */}
                {(hidden || orchestrator.level !== 'off') && (
                  <button
                    className={`icon-btn small ${hidden ? 'orch-hidden' : ''}`}
                    aria-pressed={hidden}
                    aria-label={`Hide ${name} from the orchestrator`}
                    title={
                      hidden
                        ? 'Hidden from the orchestrator: it neither lists these sessions, reads their screens nor changes them. Click to show the project to it again.'
                        : 'The orchestrator can see this project. Click to hide it, with the sessions started in it later.'
                    }
                    onClick={() => void hideFromOrchestrator({ project: name, hidden: !hidden }, name)}
                  >
                    {hidden ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                )}
              </div>
              <div className="panel-body" style={{ display: 'grid', gap: 6 }}>
                {list.map(({ machine, session }) => (
                  <button key={`${machine.id}/${session.id}`} className="session-row" onClick={() => openSession({ machineId: machine.id, sessionId: session.id })}>
                    <AgentMark agentId={session.agentId} kind={session.agentKind} />
                    <div className="meta">
                      <div className="name">{session.name}</div>
                      <div className="sub">
                        {session.agentName} · {machine.name}
                      </div>
                    </div>
                    <OrchestratorMarks machineId={machine.id} session={session} />
                    <SessionPill session={session} machine={machine} />
                  </button>
                ))}
                <button
                  className="btn small ghost"
                  style={{ justifySelf: 'start' }}
                  onClick={() => showDialog({ kind: 'new-session', machineId: latest.machine.id, cwd: latest.session.cwd, group: name, target: { kind: 'tab' } })}
                >
                  <Plus size={14} /> New session in this project
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ archive

/** Archived sessions, the most recently archived first: restore them, or delete them for good. */
export function ArchivePage() {
  const machines = useStore((s) => s.machines);
  const [q, setQ] = useState('');
  const menu = useMenu();
  useNow(60_000);
  const all = archivedSessions(machines);
  const list = all.filter(({ machine, session }) => textMatch(q, session, machine));
  const reachable = all.some(({ machine }) => machine.status === 'online');
  const multiMachine = machines.length > 1;
  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1 className="page-title">Archive</h1>
          <p className="page-subtitle">Archived sessions are stopped and out of your lists. Restore brings one back, stopped; Delete removes it for good.</p>
        </div>
        {all.length > 0 && (
          <div className="actions">
            <button className="btn danger" disabled={!reachable} title={reachable ? undefined : 'Their machines cannot be reached now'} onClick={deleteAllArchived}>
              <Trash2 size={15} /> Delete all…
            </button>
          </div>
        )}
      </div>
      {all.length === 0 ? (
        <Empty icon={<Archive size={26} />} title="Nothing archived">
          <div className="muted">Archive a session from the Sessions panel or its menu. It stops, and waits here until you restore or delete it.</div>
        </Empty>
      ) : (
        <div className="panel">
          <div className="panel-header">
            <span className="panel-title">{all.length === 1 ? '1 archived session' : `${all.length} archived sessions`}</span>
            <span className="grow" />
            <div className="input-with-icon" style={{ width: 260 }}>
              <Search size={15} />
              <input
                className="input"
                placeholder="Search the archive…"
                aria-label="Search the archive"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && q) {
                    e.stopPropagation();
                    setQ('');
                  }
                }}
              />
            </div>
          </div>
          {/* Fixed columns: a long name or folder is cut with an ellipsis instead of pushing the buttons out. */}
          <table className="table static" style={{ tableLayout: 'fixed' }}>
            <thead>
              <tr>
                <th>Session</th>
                <th style={{ width: '22%' }}>Project</th>
                {multiMachine && <th style={{ width: '14%' }}>Machine</th>}
                <th style={{ width: 120 }}>Archived</th>
                <th style={{ width: 184 }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {list.map(({ machine, session }) => {
                const ref = { machineId: machine.id, sessionId: session.id };
                const online = machine.status === 'online';
                const offline = online ? undefined : `${machine.name} is ${MACHINE_LABEL[machine.status].toLowerCase()}`;
                return (
                  <tr key={refKey(ref)} data-session={session.id} onContextMenu={(e) => menu.open(e, sessionMenuItems(ref, session, machine))}>
                    <td>
                      <div className="row" style={{ gap: 10 }}>
                        <span title={session.agentName} style={{ display: 'inline-flex', flex: 'none' }}>
                          <AgentMark agentId={session.agentId} kind={session.agentKind} size={20} />
                        </span>
                        <div className="grow">
                          <div className="ellipsis" title={session.name}>
                            <strong>{session.name}</strong>
                          </div>
                          <div className="faint mono ellipsis" title={session.cwd}>
                            {shortPath(session.cwd)}
                          </div>
                        </div>
                        <OrchestratorMarks machineId={machine.id} session={session} />
                      </div>
                    </td>
                    <td>
                      <div className="ellipsis" title={projectOf(session)}>
                        {projectOf(session)}
                      </div>
                    </td>
                    {multiMachine && (
                      <td>
                        <div className="ellipsis" title={machine.name}>
                          {machine.name}
                        </div>
                      </td>
                    )}
                    <td className="ellipsis" title={session.archivedAt ? new Date(session.archivedAt).toLocaleString() : undefined}>
                      {timeAgo(session.archivedAt)}
                    </td>
                    <td>
                      <div className="row" style={{ gap: 4 }}>
                        <button className="btn small" aria-label={`Restore ${session.name}`} title={offline ?? 'Back to the Sessions list, stopped'} disabled={!online} onClick={() => void restoreSession(ref)}>
                          <ArchiveRestore size={14} /> Restore
                        </button>
                        <button className="icon-btn small danger" aria-label={`Delete ${session.name}`} title={offline ?? 'Delete…'} disabled={!online} onClick={() => deleteSession(ref)}>
                          <Trash2 size={15} />
                        </button>
                        <button className="icon-btn small" aria-label={`More for ${session.name}`} title="More" onClick={(e) => menu.open(e, sessionMenuItems(ref, session, machine), true)}>
                          <Ellipsis size={15} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {list.length === 0 && <div className="empty faint">No archived sessions match.</div>}
        </div>
      )}
      {menu.element}
    </div>
  );
}

// ------------------------------------------------------------------ settings

/** Applied on Enter or when leaving the field: each change re-renders every terminal. */
function FontField({ value }: { value: string }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => {
    const next = text.trim() || DEFAULT_FONT;
    if (next !== value) updateSettings({ fontFamily: next });
    else setText(value);
  };
  return (
    <div className="row">
      <input
        className="input mono"
        style={{ width: 300 }}
        value={text}
        aria-label="Terminal font"
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && commit()}
        spellCheck={false}
      />
      <button className="btn small ghost" disabled={value === DEFAULT_FONT} onClick={() => updateSettings({ fontFamily: DEFAULT_FONT })}>
        Default
      </button>
    </div>
  );
}

const LEVEL_PILL: Record<OrchestratorLevel, { label: string; cls: string }> = {
  off: { label: 'Off', cls: '' },
  read: { label: 'Read only', cls: 'accent' },
  manage: { label: 'Read and manage', cls: 'warning' },
};

/**
 * What an agent the person runs may do to their sessions through `asterism mcp`, and what is
 * kept out of its sight. The level itself is set in config.json (see docs/SECURITY.md).
 */
function OrchestratorSection({ dataDir }: { dataDir?: string }) {
  const view = useStore((s) => s.orchestrator);
  const machines = useStore((s) => s.machines);
  const sep = dataDir?.includes('\\') ? '\\' : '/';
  const file = (name: string) => (dataDir ? `${dataDir}${sep}${name}` : name);
  // As the service matches them: by id, or by name whatever its case.
  const startOn = view.createOn.map((x) => machines.find((m) => m.id === x || m.name.toLowerCase() === x.toLowerCase())?.name ?? `${x} (not one of your machines)`);
  const hidden = view.hiddenSessions.map((key) => {
    const ref = refOfSessionKey(key);
    return { key, ref, session: sessionByRef(ref, machines), machine: machineById(ref.machineId, machines) };
  });
  const nothingHidden = hidden.length === 0 && view.hiddenProjects.length === 0;
  return (
    <section className="panel" data-testid="orchestrator-settings">
      <div className="panel-header">
        <Bot size={18} />
        <span className="panel-title">Orchestrator</span>
      </div>
      <div className="panel-body">
        <div className="setting-row" style={{ alignItems: 'flex-start' }}>
          <div className="text">
            <div className="label">What an agent may do with your sessions</div>
            <div className="desc">
              {view.level === 'off' && <>No agent can see or change your sessions through {APP_NAME}. </>}
              {view.problem && (
                <span style={{ color: 'var(--warning-text)' }} data-testid="orchestrator-problem">
                  {view.problem}{' '}
                </span>
              )}
              {view.level === 'read' && <>An agent that runs <span className="mono">asterism mcp</span> on this computer can list your sessions on every machine and read their screens. It cannot change them. </>}
              {view.level === 'manage' && (
                <>
                  An agent that runs <span className="mono">asterism mcp</span> on this computer can list your sessions on every machine and read their screens, and also start, rename, stop, archive, resume and delete them. It never types into a
                  running session.{' '}
                </>
              )}
              The level is <span className="mono">orchestrator.level</span> (<span className="mono">off</span>, <span className="mono">read</span> or <span className="mono">manage</span>) in{' '}
              <span className="mono">{file('config.json')}</span>; a change applies at once, without a restart.
            </div>
          </div>
          <span className={`pill ${LEVEL_PILL[view.level].cls}`} data-testid="orchestrator-level">
            {LEVEL_PILL[view.level].label}
          </span>
        </div>
        {view.level === 'manage' && (
          <div className="setting-row">
            <div className="text">
              <div className="label">Where it may start sessions</div>
              <div className="desc">
                {startOn.length > 0 ? startOn.join(', ') : 'Nowhere'}. Only agents, never a shell. The machines are <span className="mono">orchestrator.createOn</span> in the same file.
              </div>
            </div>
          </div>
        )}
        <div className="setting-row" style={{ alignItems: 'flex-start' }}>
          <div className="text">
            <div className="label">Hidden from it</div>
            <div className="desc">
              What a session shows on screen is sent to the orchestrating agent's AI provider when it reads it. A hidden session or project is neither listed, read nor changed by it.
              {nothingHidden && (view.level === 'off' ? ' Once it is on, hide one from its menu (right-click it), or a project on the Projects page.' : ' Nothing is hidden: hide a session from its menu (right-click it), or a project on the Projects page.')}
            </div>
            {!nothingHidden && (
              <div className="hidden-list">
                {view.hiddenProjects.map((name) => (
                  <div className="hidden-item" key={`p:${name}`}>
                    <FolderKanban size={15} />
                    <span className="grow ellipsis" title={name}>
                      {name} <span className="faint">· project</span>
                    </span>
                    <button className="btn small ghost" aria-label={`Show ${name} to the orchestrator`} onClick={() => void hideFromOrchestrator({ project: name, hidden: false }, name)}>
                      <Eye size={14} /> Show again
                    </button>
                  </div>
                ))}
                {hidden.map(({ key, ref, session, machine }) => (
                  <div className="hidden-item" key={`s:${key}`}>
                    {session ? <AgentMark agentId={session.agentId} kind={session.agentKind} size={15} /> : <SquareTerminal size={15} />}
                    <span className="grow ellipsis" title={session?.name}>
                      {session?.name ?? 'A session'} <span className="faint">· {machine?.name ?? 'a machine that is not connected'}</span>
                    </span>
                    <button
                      className="btn small ghost"
                      aria-label={`Show ${session?.name ?? 'this session'} to the orchestrator`}
                      onClick={() => void hideFromOrchestrator({ ...ref, hidden: false }, session?.name ?? 'This session')}
                    >
                      <Eye size={14} /> Show again
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
        {view.level !== 'off' && (
          <div className="setting-row">
            <div className="text">
              <div className="label">What it did</div>
              <div className="desc">
                Every call is written to <span className="mono">{file(`logs${sep}orchestrator.log`)}</span> with its arguments, never with what a screen showed. Sessions it started, stopped or archived carry a{' '}
                <Bot size={13} style={{ verticalAlign: '-2px' }} aria-label="robot" /> mark in your lists.
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

export function SettingsPage() {
  const settings = useStore((s) => s.settings);
  const localInfo = useStore((s) => s.machines.find((m) => m.isLocal)?.info);
  const [local, setLocal] = useState<LocalMachineDetails>();
  const [showCode, setShowCode] = useState(false);
  useEffect(() => {
    void api.local().then(setLocal).catch(() => undefined);
  }, []);
  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1 className="page-title">Settings</h1>
          <p className="page-subtitle">Appearance and terminal preferences are stored in this window; machine settings live in the service.</p>
        </div>
      </div>
      <div className="settings-grid">
        <section className="panel">
          <div className="panel-header">
            <Sun size={18} />
            <span className="panel-title">Appearance</span>
          </div>
          <div className="panel-body">
            <div className="setting-row">
              <div className="text">
                <div className="label">Theme</div>
                <div className="desc">System follows the light or dark mode of your computer.</div>
              </div>
              <div className="segmented" role="radiogroup" aria-label="Theme">
                {(['system', 'light', 'dark'] as const).map((t) => (
                  <button key={t} role="radio" aria-checked={settings.theme === t} className={settings.theme === t ? 'active' : ''} onClick={() => updateSettings({ theme: t })}>
                    {t[0]!.toUpperCase() + t.slice(1)}
                  </button>
                ))}
              </div>
            </div>
            <div className="setting-row">
              <div className="text">
                <div className="label">Terminal colours</div>
                <div className="desc">The CLIs pick their own palette; dark matches their defaults.</div>
              </div>
              <div className="segmented" role="radiogroup" aria-label="Terminal colours">
                {(['dark', 'light'] as const).map((t) => (
                  <button key={t} role="radio" aria-checked={settings.terminalTheme === t} className={settings.terminalTheme === t ? 'active' : ''} onClick={() => updateSettings({ terminalTheme: t })}>
                    {t[0]!.toUpperCase() + t.slice(1)}
                  </button>
                ))}
              </div>
            </div>
            <div className="setting-row">
              <div className="text">
                <div className="label">Terminal font size</div>
                <div className="desc">Also Ctrl+mouse wheel over a terminal.</div>
              </div>
              <div className="row">
                <button className="btn small" aria-label="Smaller" onClick={() => updateSettings({ fontSize: settings.fontSize - 1 })}>
                  −
                </button>
                <span style={{ width: 34, textAlign: 'center' }} aria-live="polite" data-testid="font-size">
                  {settings.fontSize}
                </span>
                <button className="btn small" aria-label="Larger" onClick={() => updateSettings({ fontSize: settings.fontSize + 1 })}>
                  +
                </button>
              </div>
            </div>
            <div className="setting-row">
              <div className="text">
                <div className="label">Terminal font</div>
                <div className="desc">Any monospace font installed on this computer.</div>
              </div>
              <FontField value={settings.fontFamily} />
            </div>
            <div className="setting-row">
              <div className="text">
                <div className="label">Blinking cursor</div>
              </div>
              <Toggle on={settings.cursorBlink} onChange={(v) => updateSettings({ cursorBlink: v })} label="Blinking cursor" />
            </div>
            <div className="setting-row">
              <div className="text">
                <div className="label">Desktop notifications</div>
                <div className="desc">When a session rings the bell or asks for attention while this window is in the background.</div>
              </div>
              <Toggle on={settings.notifications} onChange={(v) => updateSettings({ notifications: v })} label="Desktop notifications" />
            </div>
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <Monitor size={18} />
            <span className="panel-title">This computer</span>
          </div>
          <div className="panel-body">
            {!local && <div className="faint">Loading…</div>}
            {local && (
              <>
                <div className="setting-row">
                  <div className="text">
                    <div className="label">{local.hostname}</div>
                    <div className="desc">
                      {APP_NAME} {localInfo?.appVersion ?? ''} · {localInfo?.os.name ?? 'Windows'} ({localInfo?.os.arch ?? 'x64'}) · port {local.port} · data in{' '}
                      <span className="mono">{local.dataDir}</span>
                    </div>
                  </div>
                  <span className={`pill ${local.tailscaleListening ? 'success' : ''}`}>{local.tailscaleListening ? 'Reachable over Tailscale' : 'Local only'}</span>
                </div>
                <div className="setting-row" style={{ alignItems: 'flex-start' }}>
                  <div className="text">
                    <div className="label">Pairing code</div>
                    <div className="desc">Paste it into “Add machine” on another computer to manage this one from there. It works like a password.</div>
                    {local.pairingCode ? showCode && <div className="code-box" style={{ marginTop: 8 }}>{local.pairingCode}</div> : <div className="field-error">{local.pairingError}</div>}
                  </div>
                  {local.pairingCode && (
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
                        Copy
                      </button>
                      <button
                        className="btn small danger"
                        onClick={() =>
                          confirmAction({
                            title: 'Rotate the access token?',
                            text: 'Every computer that manages this one is disconnected until you pair it again with the new code.',
                            confirmLabel: 'Rotate token',
                            danger: true,
                            onConfirm: async () => {
                              try {
                                setLocal(await api.rotateToken());
                              } catch (err) {
                                errorToast('The token was not rotated', err);
                              }
                            },
                          })
                        }
                      >
                        Rotate
                      </button>
                    </div>
                  )}
                </div>
                <div className="setting-row">
                  <div className="text">
                    <div className="label">Remote identity check</div>
                    <div className="desc">
                      Besides the token, callers must be <strong>{local.identityCheck === 'same-user' ? 'your own Tailscale user' : local.identityCheck === 'allowlist' ? 'in the allow-list' : 'any tailnet device'}</strong>. Change
                      it in <span className="mono">config.json</span> (tailscale.identityCheck).
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        </section>

        <OrchestratorSection dataDir={local?.dataDir} />

        <section className="panel">
          <div className="panel-header">
            <Keyboard size={18} />
            <span className="panel-title">Keyboard</span>
          </div>
          <div className="panel-body">
            <div className="muted" style={{ marginBottom: 8 }}>
              Every other key goes to the CLI unchanged.{' '}
              {isDesktop ? 'You are in the desktop app, so browser shortcuts such as Ctrl+W and Ctrl+T reach the terminal too.' : 'In a browser tab, Ctrl+W, Ctrl+T and Ctrl+N stay with the browser; use the desktop app to send them to the CLI.'}
            </div>
            {SHORTCUT_HELP.map((s) => (
              <div className="setting-row" key={s.keys}>
                <div className="text">{s.what}</div>
                <span className="kbd">{s.keys}</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
