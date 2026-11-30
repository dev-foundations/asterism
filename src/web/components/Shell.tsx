import { Archive, Bell, CircleCheck, Folder, FolderKanban, Info, LayoutDashboard, Lock, Monitor, Settings, SquareTerminal, TriangleAlert, Unplug, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { APP_NAME } from '../../shared/protocol.ts';
import { MACHINE_LABEL, shortPath } from '../lib/format.ts';
import { togglePanel, useLayout, useNarrow } from '../lib/layout.ts';
import { activeRef, allSessions, archivedSessions, dismissToast, machineById, openSession, sessionByRef, setPage, useStore, type Page } from '../lib/store.ts';
import { AgentMark, Logo } from './icons.tsx';
import { useMenu } from './ui.tsx';

function useLocal() {
  return useStore((s) => s.machines.find((m) => m.isLocal));
}

const RAIL: { page: Page; label: string; icon: typeof LayoutDashboard }[] = [
  { page: 'sessions', label: 'Sessions', icon: SquareTerminal },
  { page: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { page: 'machines', label: 'Machines', icon: Monitor },
  { page: 'projects', label: 'Projects', icon: FolderKanban },
  { page: 'archive', label: 'Archive', icon: Archive },
];

/** The narrow icon bar on the left edge: pages, notifications and settings. */
export function ActivityBar() {
  const page = useStore((s) => s.page);
  const machines = useStore((s) => s.machines);
  const local = useLocal();
  const narrow = useNarrow();
  const leftShown = useLayout((s) => (narrow ? s.overlay === 'left' : s.left.open));
  const menu = useMenu();
  const attention = allSessions(machines).filter(({ session }) => session.attention && session.status !== 'exited');
  // The archive's size goes in the tooltip only: a badge on the icon bar means "needs you".
  const archived = archivedSessions(machines).length;
  const version = local?.info?.appVersion;
  return (
    <nav className="rail" aria-label="Main">
      <div className="rail-logo" title={version ? `${APP_NAME} ${version}` : APP_NAME}>
        <Logo size={26} />
      </div>
      {RAIL.map(({ page: p, label, icon: Icon }) => {
        const active = page === p;
        // On the Sessions page, its icon shows and hides the sessions panel (like VS Code).
        const toggles = p === 'sessions' && active;
        const title = toggles ? `${leftShown ? 'Hide' : 'Show'} the sessions panel (Ctrl+Shift+B)` : p === 'archive' && archived > 0 ? `${label} (${archived})` : label;
        return (
          <button
            key={p}
            className={`rail-item ${active ? 'active' : ''}`}
            aria-current={active ? 'page' : undefined}
            aria-label={label}
            title={title}
            data-testid={`nav-${p}`}
            onClick={() => (toggles ? togglePanel('left') : setPage(p))}
          >
            <Icon size={20} strokeWidth={1.8} />
            {p === 'sessions' && attention.length > 0 && (
              <span className="rail-badge" aria-label={`${attention.length} need you`}>
                {attention.length}
              </span>
            )}
          </button>
        );
      })}
      <div className="rail-spacer" />
      <button
        className="rail-item"
        aria-label="Notifications"
        title={attention.length ? `${attention.length} session(s) need you` : 'Notifications'}
        onClick={(e) =>
          menu.open(
            e,
            attention.length
              ? [
                  { section: 'Needs you', label: '' },
                  ...attention.map(({ machine, session }) => ({
                    label: `${session.name} — ${machine.name}`,
                    icon: <AgentMark agentId={session.agentId} kind={session.agentKind} size={16} />,
                    hint: session.notice?.slice(0, 30),
                    onSelect: () => openSession({ machineId: machine.id, sessionId: session.id }),
                  })),
                ]
              : [{ label: 'Nothing needs you', icon: <CircleCheck size={15} />, disabled: true }],
            'right',
          )
        }
      >
        <Bell size={19} strokeWidth={1.8} />
        {attention.length > 0 && <span className="rail-dot" />}
      </button>
      <button
        className={`rail-item ${page === 'settings' ? 'active' : ''}`}
        aria-current={page === 'settings' ? 'page' : undefined}
        aria-label="Settings"
        title="Settings"
        data-testid="nav-settings"
        onClick={() => setPage('settings')}
      >
        <Settings size={19} strokeWidth={1.8} />
      </button>
      {menu.element}
    </nav>
  );
}

/** Shown above the page while the service on this computer can't be reached. */
export function ConnectionBanner() {
  const connection = useStore((s) => s.connection);
  const [wasOnline, setWasOnline] = useState(false);
  useEffect(() => {
    if (connection === 'online') setWasOnline(true);
  }, [connection]);
  if (connection === 'online' || connection === 'signed-out') return null;
  if (connection === 'connecting' && !wasOnline) return null; // first connection: nothing to report yet
  return (
    <div className="conn-banner" role="status">
      <Unplug size={15} />
      <strong>{connection === 'offline' ? "Can't reach the Asterism service on this computer." : 'Reconnecting to the Asterism service…'}</strong>
      <span className="muted">It retries on its own; your sessions keep running.</span>
    </div>
  );
}

/** One quiet line at the bottom: machines, Tailscale, and the focused session. */
export function StatusBar() {
  const machines = useStore((s) => s.machines);
  const connection = useStore((s) => s.connection);
  const page = useStore((s) => s.page);
  const ref = useStore((s) => activeRef(s));
  const local = useLocal();
  const ts = local?.info?.tailscale;
  const online = machines.filter((m) => m.status === 'online').length;
  const session = page === 'sessions' ? sessionByRef(ref, machines) : undefined;
  const machine = session && ref ? machineById(ref.machineId, machines) : undefined;
  // Without the service, the machine states shown last are stale: say so instead.
  const summary =
    connection !== 'online'
      ? connection === 'connecting'
        ? 'Connecting…'
        : 'Service unreachable'
      : machines.length === 0
        ? 'No machines'
        : machines.length === 1
          ? `${machines[0]!.name} · ${MACHINE_LABEL[machines[0]!.status]}`
          : online === machines.length
            ? `${machines.length} machines online`
            : `${online} of ${machines.length} machines online`;
  const tone = connection !== 'online' ? 'offline' : machines.length > 0 && online === machines.length ? 'online' : online > 0 ? 'connecting' : 'offline';
  return (
    <footer className="statusbar">
      <button
        className="status-item"
        data-testid="machines-status"
        onClick={() => setPage('machines')}
        title={`${machines.map((m) => `${m.name}: ${MACHINE_LABEL[m.status]}${m.status === 'online' && m.latencyMs !== undefined && !m.isLocal ? ` (${m.latencyMs} ms)` : ''}`).join('\n')}\nClick to open Machines`}
      >
        <span className={`dot ${tone}`} />
        {summary}
      </button>
      <span className="status-item" title={ts?.online ? `This computer is ${ts.ipv4 ?? ''}${ts.dnsName ? ` (${ts.dnsName})` : ''} on your tailnet` : 'Tailscale is not connected on this computer: only this computer can be used'}>
        <Lock size={12} />
        {ts?.online ? `Tailscale · ${ts.ipv4 ?? 'connected'}` : 'Tailscale not connected'}
      </span>
      <span className="grow" />
      {session && (
        <>
          {machines.length > 1 && <span className="status-item">{machine?.name}</span>}
          <span className="status-item path" title={session.cwd}>
            <Folder size={12} />
            <span className="ellipsis">{shortPath(session.cwd, 56)}</span>
          </span>
          <span className="status-item" title="Size of the session (columns × rows)">
            {session.cols}×{session.rows}
          </span>
        </>
      )}
    </footer>
  );
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.kind === 'error' ? (
            <TriangleAlert size={18} color="var(--danger-text)" />
          ) : t.kind === 'attention' ? (
            <Bell size={18} color="var(--warning-text)" />
          ) : t.kind === 'success' ? (
            <CircleCheck size={18} color="var(--success-text)" />
          ) : (
            <Info size={18} color="var(--accent-text)" />
          )}
          <div className="body">
            <div className="title">{t.title}</div>
            {t.text && <div className="text">{t.text}</div>}
            {t.action && (
              <div className="actions">
                <button
                  className="btn small"
                  onClick={() => {
                    t.action!.run();
                    dismissToast(t.id);
                  }}
                >
                  {t.action.label}
                </button>
              </div>
            )}
          </div>
          <button className="icon-btn small" onClick={() => dismissToast(t.id)} aria-label="Dismiss">
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

