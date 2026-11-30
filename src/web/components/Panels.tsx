import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Copy,
  Download,
  Ellipsis,
  FolderClosed,
  Monitor,
  PanelLeftClose,
  PanelRightClose,
  Pencil,
  Play,
  Plus,
  Search,
  Square,
  Trash2,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import type { MachineView, SessionInfo } from '../../shared/protocol.ts';
import { MACHINE_LABEL, exitLabel, shortPath, timeAgo } from '../lib/format.ts';
import {
  MIN_WORKSPACE,
  PANEL_WIDTH,
  RAIL_WIDTH,
  closePanel,
  fittedWidths,
  isNarrow,
  setGrouping,
  setPanelWidth,
  useLayout,
  useNarrow,
  type PanelSide,
} from '../lib/layout.ts';
import {
  activeRef,
  allSessions,
  archiveBlocker,
  archiveSession,
  archiveStopped,
  archivedSessions,
  copySessionPath,
  deleteAllArchived,
  deleteSession,
  exportTranscript,
  focusActivePaneSoon,
  machineById,
  openSession,
  projectOf,
  restartSession,
  restoreSession,
  sessionByRef,
  showDialog,
  stoppedArchivable,
  terminateSession,
  useStore,
  visibleSessions,
  type ActivityItem,
  type SessionItem,
} from '../lib/store.ts';
import { beginLayoutDrag, endLayoutDrag } from '../lib/terminal.ts';
import { leaves, refKey, sameRef, type SessionRef } from '../lib/workspace.ts';
import { AgentMark, OsGlyph } from './icons.tsx';
import { textMatch } from './Lists.tsx';
import { sessionMenuItems } from './sessionMenu.tsx';
import { SessionDot, SessionPill, useMenu, useNow, type MenuItem } from './ui.tsx';

// ------------------------------------------------------------------ panel frame

/**
 * A side panel of the Sessions page: a header with a hide button, and an edge that resizes
 * it (drag, or arrow keys when focused; double-click restores the default width).
 */
export function SidePanel({ side, title, actions, children }: { side: PanelSide; title: string; actions?: ReactNode; children: ReactNode }) {
  const narrow = useNarrow();
  const ref = useRef<HTMLElement>(null);
  // A floating panel (narrow window) takes the keyboard when it opens; a docked one never does.
  useEffect(() => {
    if (!narrow) return;
    const el = ref.current;
    (el?.querySelector<HTMLElement>('.side-panel-body input') ?? el?.querySelector<HTMLElement>('.side-panel-header button'))?.focus();
  }, [narrow]);
  return (
    <aside
      ref={ref}
      className={`side-panel side-${side}`}
      aria-label={title}
      data-testid={`panel-${side}`}
      // Escape closes a floating panel, but only when the keyboard is in it: in a terminal,
      // Escape belongs to the agent (it interrupts Claude Code, for example).
      onKeyDown={(e) => {
        if (narrow && e.key === 'Escape' && !e.defaultPrevented) {
          e.stopPropagation();
          closePanel(side);
          focusActivePaneSoon();
        }
      }}
    >
      <div className="side-panel-header">
        <h2 className="side-panel-title">{title}</h2>
        <div className="side-panel-actions">
          {actions}
          <button
            className="icon-btn small"
            aria-label={`Hide ${title.toLowerCase()} panel`}
            title={side === 'left' ? 'Hide this panel (Ctrl+Shift+B)' : 'Hide this panel'}
            onClick={() => {
              closePanel(side);
              focusActivePaneSoon();
            }}
          >
            {side === 'left' ? <PanelLeftClose size={15} /> : <PanelRightClose size={15} />}
          </button>
        </div>
      </div>
      <div className="side-panel-body">{children}</div>
      {!narrow && <PanelResizer side={side} label={title} />}
    </aside>
  );
}

/** Widest this panel may get while the workspace keeps its minimum width. */
function widthLimits(side: PanelSide): { min: number; max: number } {
  const s = useLayout.getState();
  const other: PanelSide = side === 'left' ? 'right' : 'left';
  const otherWidth = s[other].open ? fittedWidths(s, window.innerWidth)[other] : 0;
  const room = window.innerWidth - RAIL_WIDTH - MIN_WORKSPACE - otherWidth;
  const { min, max } = PANEL_WIDTH[side];
  return { min, max: Math.max(min, Math.min(max, room)) };
}

function PanelResizer({ side, label }: { side: PanelSide; label: string }) {
  const width = useLayout((s) => s[side].width);
  const { min, max } = PANEL_WIDTH[side];

  // While dragging, only a CSS variable changes; the terminals are fitted once at the end.
  const onMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const page = handle.closest<HTMLElement>('.sessions-page');
    const panel = handle.parentElement;
    if (!page || !panel) return;
    const limits = widthLimits(side);
    const startX = e.clientX;
    const startWidth = panel.getBoundingClientRect().width;
    let next = startWidth;
    handle.classList.add('dragging');
    beginLayoutDrag('col-resize');
    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX;
      next = Math.round(Math.min(limits.max, Math.max(limits.min, side === 'left' ? startWidth + dx : startWidth - dx)));
      page.style.setProperty(`--${side}-w`, `${next}px`);
    };
    // Also on blur: after Alt+Tab mid-drag the mouseup never arrives.
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
      handle.classList.remove('dragging');
      setPanelWidth(side, next);
      endLayoutDrag();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
  };

  // Keyboard: each press changes the width; the terminals refit when the key is released.
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const limits = widthLimits(side);
    const step = e.shiftKey ? 64 : 16;
    const grow = side === 'left' ? 'ArrowRight' : 'ArrowLeft';
    const shrink = side === 'left' ? 'ArrowLeft' : 'ArrowRight';
    let target: number | undefined;
    if (e.key === grow) target = width + step;
    else if (e.key === shrink) target = width - step;
    else if (e.key === 'Home') target = limits.min;
    else if (e.key === 'End') target = limits.max;
    if (target === undefined) return;
    e.preventDefault();
    beginLayoutDrag();
    setPanelWidth(side, Math.min(limits.max, Math.max(limits.min, target)));
  };

  return (
    <div
      className="panel-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize the ${label.toLowerCase()} panel`}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize · double-click for the default width"
      onMouseDown={onMouseDown}
      onKeyDown={onKeyDown}
      onKeyUp={() => endLayoutDrag()}
      onBlur={() => endLayoutDrag()}
      onDoubleClick={() => setPanelWidth(side, PANEL_WIDTH[side].initial)}
    />
  );
}

// ------------------------------------------------------------------ left: machines & sessions

export function SessionTreeActions() {
  const machines = useStore((s) => s.machines);
  const menu = useMenu();
  return (
    <>
      <button className="icon-btn small" aria-label="New session" title="New session (Ctrl+Shift+N)" onClick={() => showDialog({ kind: 'new-session', target: { kind: 'tab' } })}>
        <Plus size={16} />
      </button>
      <button
        className="icon-btn small"
        aria-label="Panel options"
        title="Clean up, add machine"
        onClick={(e) => {
          const stopped = stoppedArchivable(allSessions(machines)).length;
          const archived = archivedSessions(machines).filter(({ machine }) => machine.status === 'online').length;
          menu.open(
            e,
            [
              { label: `Archive stopped sessions (${stopped})`, icon: <Archive size={15} />, disabled: stopped === 0, onSelect: () => void archiveStopped(allSessions(machines)) },
              { label: `Delete all archived (${archived})…`, icon: <Trash2 size={15} />, danger: true, disabled: archived === 0, onSelect: deleteAllArchived },
              { separator: true, label: '' },
              { label: 'Add machine…', icon: <Monitor size={15} />, onSelect: () => showDialog({ kind: 'add-machine' }) },
            ],
            true,
          );
        }}
      >
        <Ellipsis size={16} />
      </button>
      {menu.element}
    </>
  );
}

/** The right-click menu of a machine or project heading. */
function groupMenu(newSession: () => void, canCreate: boolean, items: SessionItem[], where: string): MenuItem[] {
  const stopped = stoppedArchivable(items).length;
  return [
    { label: `New session ${where}`, icon: <Plus size={15} />, disabled: !canCreate, onSelect: newSession },
    { label: `Archive stopped sessions (${stopped})`, icon: <Archive size={15} />, disabled: stopped === 0, onSelect: () => void archiveStopped(items) },
  ];
}

/** Every machine with its sessions (or every project), filterable; a click opens the session. */
export function SessionTree() {
  const machines = useStore((s) => s.machines);
  const tabs = useStore((s) => s.tabs);
  const current = useStore((s) => activeRef(s));
  const grouping = useLayout((s) => s.grouping);
  const [q, setQ] = useState('');
  // Archived starts closed: it is the place to restore or clean up, not to work.
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ archived: true });
  const menu = useMenu();
  useNow(60_000);
  const open = useMemo(() => new Set(tabs.flatMap((t) => leaves(t.root).flatMap((l) => (l.ref ? [refKey(l.ref)] : [])))), [tabs]);
  const multiMachine = machines.length > 1;
  const toggle = (key: string) => setCollapsed((c) => ({ ...c, [key]: !c[key] }));

  const show = (ref: SessionRef) => {
    openSession(ref);
    if (isNarrow()) closePanel('left');
  };

  // A row is the session's button plus Archive and Delete, which appear on hover, when the
  // row has the keyboard (Delete key, or the context menu key) and on the active session.
  const row = ({ machine, session }: SessionItem, withMachine: boolean) => {
    const ref = { machineId: machine.id, sessionId: session.id };
    const key = refKey(ref);
    const online = machine.status === 'online';
    const blocker = archiveBlocker(machine);
    return (
      <div
        key={key}
        className={`tree-row ${open.has(key) ? 'open' : ''} ${sameRef(current, ref) ? 'active' : ''} ${session.status === 'exited' ? 'exited' : ''}`}
        data-session={session.id}
        onContextMenu={(e) => menu.open(e, sessionMenuItems(ref, session, machine))}
      >
        <button
          className="tree-session"
          onClick={() => show(ref)}
          onKeyDown={(e) => {
            if (e.key === 'Delete' && online) {
              e.preventDefault();
              deleteSession(ref);
            }
          }}
          title={`${session.name}\n${session.cwd}${withMachine ? `\n${machine.name}` : ''}`}
        >
          <AgentMark agentId={session.agentId} kind={session.agentKind} size={15} />
          <span className="label">{session.name}</span>
          {withMachine && <span className="where">{machine.name}</span>}
          <SessionDot session={session} machine={machine} />
        </button>
        <span className="row-actions">
          <button className="icon-btn tiny" tabIndex={-1} aria-label={`Archive ${session.name}`} title={blocker ?? 'Archive'} disabled={!!blocker} onClick={() => archiveSession(ref)}>
            <Archive size={14} />
          </button>
          <button className="icon-btn tiny danger" tabIndex={-1} aria-label={`Delete ${session.name}`} title="Delete…" disabled={!online} onClick={() => deleteSession(ref)}>
            <Trash2 size={14} />
          </button>
        </span>
      </div>
    );
  };

  let body: ReactNode;
  if (grouping === 'machine') {
    body = machines.map((machine) => {
      const sessions = visibleSessions(machine).filter((s) => textMatch(q, s, machine));
      if (q && sessions.length === 0 && !machine.name.toLowerCase().includes(q.toLowerCase())) return null;
      const key = `m:${machine.id}`;
      const isCollapsed = !!collapsed[key];
      const online = machine.status === 'online';
      const newSession = () => showDialog({ kind: 'new-session', machineId: machine.id, target: { kind: 'tab' } });
      return (
        <div className="tree-group" key={key}>
          <div
            className="tree-group-header"
            onContextMenu={(e) => menu.open(e, groupMenu(newSession, online, visibleSessions(machine).map((session) => ({ machine, session })), `on ${machine.name}`))}
          >
            <button className="tree-group-toggle" aria-expanded={!isCollapsed} onClick={() => toggle(key)} title={machine.error ?? `${machine.name} · ${MACHINE_LABEL[machine.status]}`}>
              <ChevronRight size={14} className="chev" />
              <OsGlyph platform={machine.info?.os.platform} size={13} />
              <span className="name">{machine.name}</span>
              {machine.isLocal && <span className="tag">this computer</span>}
              {machine.status !== 'online' && <span className={`status-text ${machine.status}`}>{MACHINE_LABEL[machine.status]}</span>}
              <span className={`dot ${machine.status}`} />
            </button>
            <button className="icon-btn tiny" aria-label={`New session on ${machine.name}`} title={`New session on ${machine.name}`} disabled={!online} onClick={newSession}>
              <Plus size={14} />
            </button>
          </div>
          {!isCollapsed &&
            (sessions.length > 0 ? (
              sessions.map((session) => row({ machine, session }, false))
            ) : (
              <div className="tree-empty">{online ? 'No sessions' : (machine.error ?? MACHINE_LABEL[machine.status])}</div>
            ))}
        </div>
      );
    });
  } else {
    const groups = new Map<string, SessionItem[]>();
    for (const it of allSessions(machines)) {
      if (!textMatch(q, it.session, it.machine)) continue;
      const g = projectOf(it.session);
      groups.set(g, [...(groups.get(g) ?? []), it]);
    }
    body = [...groups.entries()]
      .sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }))
      .map(([name, list]) => {
        const key = `p:${name}`;
        const isCollapsed = !!collapsed[key];
        const latest = [...list].sort((a, b) => b.session.createdAt - a.session.createdAt)[0]!;
        const online = latest.machine.status === 'online';
        // The project's newest session gives the machine and folder; the project is the name itself.
        const newSession = () => showDialog({ kind: 'new-session', machineId: latest.machine.id, cwd: latest.session.cwd, group: name, target: { kind: 'tab' } });
        return (
          <div className="tree-group" key={key}>
            <div className="tree-group-header" onContextMenu={(e) => menu.open(e, groupMenu(newSession, online, list, `in ${name}`))}>
              <button className="tree-group-toggle" aria-expanded={!isCollapsed} onClick={() => toggle(key)} title={latest.session.cwd}>
                <ChevronRight size={14} className="chev" />
                <FolderClosed size={13} />
                <span className="name">{name}</span>
                <span className="tag">{list.length}</span>
              </button>
              <button className="icon-btn tiny" aria-label={`New session in ${name}`} title={`New session in ${name}`} disabled={!online} onClick={newSession}>
                <Plus size={14} />
              </button>
            </div>
            {!isCollapsed && list.map((it) => row(it, multiMachine))}
          </div>
        );
      });
  }

  const archivedAll = archivedSessions(machines);
  const archived = archivedAll.filter((it) => textMatch(q, it.session, it.machine));
  const archivedOpen = !collapsed.archived;
  const archivedRow = ({ machine, session }: SessionItem) => {
    const ref = { machineId: machine.id, sessionId: session.id };
    const online = machine.status === 'online';
    const offline = online ? undefined : `${machine.name} is ${MACHINE_LABEL[machine.status].toLowerCase()}`;
    return (
      <div key={refKey(ref)} className="tree-row archived" data-session={session.id} onContextMenu={(e) => menu.open(e, sessionMenuItems(ref, session, machine))}>
        <span className="tree-session" title={`${session.name}\n${session.cwd}\n${projectOf(session)} · ${machine.name} · archived ${timeAgo(session.archivedAt)}`}>
          <AgentMark agentId={session.agentId} kind={session.agentKind} size={15} />
          <span className="label">{session.name}</span>
        </span>
        <span className="row-actions">
          <button className="btn tiny ghost" aria-label={`Restore ${session.name}`} title={offline ?? 'Back to the list, stopped'} disabled={!online} onClick={() => void restoreSession(ref)}>
            <ArchiveRestore size={13} /> Restore
          </button>
          <button className="icon-btn tiny danger" aria-label={`Delete ${session.name}`} title={offline ?? 'Delete…'} disabled={!online} onClick={() => deleteSession(ref)}>
            <Trash2 size={14} />
          </button>
        </span>
      </div>
    );
  };

  const total = allSessions(machines).length;
  return (
    <div className="tree">
      <div className="tree-search">
        <div className="input-with-icon">
          <Search size={14} />
          <input
            className="input small"
            placeholder="Filter sessions"
            aria-label="Filter sessions"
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
        <div className="segmented small tree-grouping" role="radiogroup" aria-label="Group sessions by">
          {(
            [
              ['machine', 'Machines'],
              ['project', 'Projects'],
            ] as const
          ).map(([id, label]) => (
            <button key={id} role="radio" aria-checked={grouping === id} className={grouping === id ? 'active' : ''} onClick={() => setGrouping(id)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="tree-body">
        {body}
        {total === 0 && grouping === 'project' && <div className="tree-empty">No sessions yet.</div>}
        {archivedAll.length > 0 && (!q || archived.length > 0) && (
          <div className="tree-group tree-archived">
            <div className="tree-group-header">
              <button className="tree-group-toggle" aria-expanded={archivedOpen} onClick={() => toggle('archived')} title="Archived sessions: stopped and out of the lists until you restore or delete them">
                <ChevronRight size={14} className="chev" />
                <Archive size={13} />
                <span className="name">Archived</span>
                <span className="tag">{archivedAll.length}</span>
              </button>
              {archivedOpen && (
                <button className="btn tiny ghost danger" onClick={deleteAllArchived} disabled={!archivedAll.some(({ machine }) => machine.status === 'online')}>
                  Delete all…
                </button>
              )}
            </div>
            {archivedOpen && archived.map(archivedRow)}
          </div>
        )}
      </div>
      {menu.element}
    </div>
  );
}

// ------------------------------------------------------------------ right: details & activity

/** The focused session's details, the sessions that need you, and what happened recently. */
export function DetailsPanel() {
  useNow(30_000);
  const machines = useStore((s) => s.machines);
  const ref = useStore((s) => activeRef(s));
  const activity = useStore((s) => s.activity);
  const session = sessionByRef(ref, machines);
  const machine = ref ? machineById(ref.machineId, machines) : undefined;
  const attention = allSessions(machines).filter(({ session: s }) => s.attention && s.status !== 'exited');
  return (
    <div className="details">
      <section className="details-section">
        <h3>Session</h3>
        {session && ref ? <SessionCard sessionRef={ref} session={session} machine={machine} /> : <p className="faint">The active pane has no session.</p>}
      </section>
      <section className="details-section">
        <h3>
          Needs you {attention.length > 0 && <span className="count warn">{attention.length}</span>}
        </h3>
        {attention.length === 0 ? (
          <p className="faint">Nothing right now.</p>
        ) : (
          <div className="details-list">
            {attention.map(({ machine: m, session: s }) => (
              <button key={`${m.id}/${s.id}`} className="details-row" onClick={() => openSession({ machineId: m.id, sessionId: s.id })}>
                <AgentMark agentId={s.agentId} kind={s.agentKind} size={15} />
                <span className="grow">
                  <span className="name">{s.name}</span>
                  <span className="sub">{s.notice ?? `${s.agentName} on ${m.name}`}</span>
                </span>
                <span className="dot attention" />
              </button>
            ))}
          </div>
        )}
      </section>
      <section className="details-section">
        <h3>Recent activity</h3>
        {activity.length === 0 ? <p className="faint">Sessions that start, stop or ask for you show up here while this window is open.</p> : <ActivityList items={activity} />}
      </section>
    </div>
  );
}

function ActivityList({ items }: { items: ActivityItem[] }) {
  return (
    <ol className="activity">
      {items.map((item) => (
        <li key={item.id}>
          <button className="activity-item" disabled={!item.ref} onClick={() => item.ref && openSession(item.ref)}>
            <span className={`dot tone-${item.tone}`} />
            <span className="grow">
              <span className="text">{item.text}</span>
              {item.detail && <span className="sub">{item.detail}</span>}
            </span>
            <span className="time">{timeAgo(item.at)}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}

function SessionCard({ sessionRef, session, machine }: { sessionRef: SessionRef; session: SessionInfo; machine?: MachineView }) {
  const menu = useMenu();
  const online = machine?.status === 'online';
  const running = session.status !== 'exited';
  const blocker = archiveBlocker(machine);
  return (
    <div className="session-card">
      <div className="session-card-head">
        <AgentMark agentId={session.agentId} kind={session.agentKind} size={20} />
        <div className="grow">
          <div className="name" title={session.name}>
            {session.name}
          </div>
          <div className="sub">
            {session.agentName} · {machine?.name ?? '…'}
          </div>
        </div>
        <SessionPill session={session} machine={machine} />
      </div>
      <dl className="facts">
        <dt>Folder</dt>
        <dd className="with-action">
          <span className="mono ellipsis" title={session.cwd}>
            {shortPath(session.cwd, 44)}
          </span>
          <button className="icon-btn tiny" aria-label="Copy folder path" title="Copy folder path" onClick={() => void copySessionPath(sessionRef)}>
            <Copy size={13} />
          </button>
        </dd>
        {session.title && (
          <>
            <dt>Title</dt>
            <dd className="ellipsis" title={session.title}>
              {session.title}
            </dd>
          </>
        )}
        <dt>Size</dt>
        <dd>
          {session.cols} × {session.rows}
        </dd>
        <dt>Started</dt>
        <dd>{timeAgo(session.startedAt ?? session.createdAt)}</dd>
        {!running && (
          <>
            <dt>Ended</dt>
            <dd>{exitLabel(session)}</dd>
          </>
        )}
        <dt>Windows</dt>
        <dd>{session.clients === 1 ? '1 showing it' : `${session.clients} showing it`}</dd>
        <dt>On close</dt>
        <dd>{session.persistent ? 'Keeps running' : 'Ends when the last window showing it closes'}</dd>
        <dt>Project</dt>
        <dd className="with-action">
          <span className="ellipsis" title={projectOf(session)}>
            {projectOf(session)}
          </span>
          <button className="icon-btn tiny" aria-label="Move to project" title="Move to project…" disabled={!online} onClick={() => showDialog({ kind: 'rename', ref: sessionRef, focus: 'project' })}>
            <Pencil size={13} />
          </button>
        </dd>
      </dl>
      <div className="session-card-actions">
        {running ? (
          <button className="btn small" disabled={!online} onClick={() => terminateSession(sessionRef)}>
            <Square size={13} /> Stop
          </button>
        ) : (
          <button className="btn small" disabled={!online} onClick={() => void restartSession(sessionRef)}>
            <Play size={13} /> Restart
          </button>
        )}
        <button className="btn small" disabled={!!blocker} title={blocker} onClick={() => archiveSession(sessionRef)}>
          <Archive size={13} /> Archive
        </button>
        <button className="icon-btn small" aria-label="Rename" title="Rename…" disabled={!online} onClick={() => showDialog({ kind: 'rename', ref: sessionRef })}>
          <Pencil size={15} />
        </button>
        <button className="icon-btn small" aria-label="Export transcript" title="Export transcript" disabled={!online} onClick={() => void exportTranscript(sessionRef)}>
          <Download size={15} />
        </button>
        <button className="icon-btn small" aria-label="More actions" title="More" onClick={(e) => menu.open(e, sessionMenuItems(sessionRef, session, machine, { inWorkspace: true }), true)}>
          <Ellipsis size={15} />
        </button>
      </div>
      {menu.element}
    </div>
  );
}

