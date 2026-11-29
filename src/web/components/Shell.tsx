import { Bell, CircleCheck, FolderKanban, Info, LayoutDashboard, Lock, Monitor, PanelLeft, Plus, Settings, ShieldCheck, ShieldOff, SquareTerminal, TriangleAlert, X } from 'lucide-react';
import { APP_NAME } from '../../shared/protocol.ts';
import { MACHINE_LABEL } from '../lib/format.ts';
import { allSessions, dismissToast, openSession, setPage, showDialog, updateSettings, useStore, type Page } from '../lib/store.ts';
import { AgentMark, Logo, OsGlyph } from './icons.tsx';
import { useMenu } from './ui.tsx';

function useLocal() {
  return useStore((s) => s.machines.find((m) => m.isLocal));
}

export function TopBar() {
  const machines = useStore((s) => s.machines);
  const local = useLocal();
  const connection = useStore((s) => s.connection);
  const menu = useMenu();
  const ts = local?.info?.tailscale;
  const online = machines.filter((m) => m.status === 'online').length;
  const attention = allSessions(machines).filter(({ session }) => session.attention && session.status !== 'exited');
  return (
    <header className="topbar">
      <div className="brand">
        <Logo />
        <div>
          <div className="brand-name">{APP_NAME}</div>
          <div className="brand-sub">Claude Code · Codex CLI · Tailscale</div>
        </div>
      </div>
      <div className="topbar-spacer" />
      <div className="topbar-group">
        {connection !== 'online' && (
          <span className="pill danger large">
            <TriangleAlert size={14} /> {connection === 'signed-out' ? 'Signed out' : 'Service unreachable'}
          </span>
        )}
        <span className={`pill large ${ts?.online ? 'success' : ''}`} title={ts?.ipv4 ? `This computer is ${ts.ipv4}${ts.dnsName ? ` (${ts.dnsName})` : ''}` : 'Tailscale is not connected on this computer'}>
          {ts?.online ? <ShieldCheck size={15} /> : <ShieldOff size={15} />}
          Tailscale {ts?.online ? 'connected' : 'not connected'}
        </span>
        <span className="pill large outline">
          <Monitor size={14} /> {online}/{machines.length} machines online
        </span>
        <button
          className="icon-btn bordered"
          title={attention.length ? `${attention.length} session(s) need you` : 'No sessions need you'}
          onClick={(e) =>
            menu.open(
              e,
              attention.length
                ? [
                    { section: 'Needs your attention', label: '' },
                    ...attention.map(({ machine, session }) => ({
                      label: `${session.name} — ${machine.name}`,
                      icon: <AgentMark agentId={session.agentId} kind={session.agentKind} size={16} />,
                      hint: session.notice?.slice(0, 30),
                      onSelect: () => openSession({ machineId: machine.id, sessionId: session.id }),
                    })),
                  ]
                : [{ label: 'Nothing needs your attention', icon: <CircleCheck size={15} />, disabled: true }],
              true,
            )
          }
        >
          <Bell size={17} />
          {attention.length > 0 && <span className="badge-dot">{attention.length}</span>}
        </button>
        <button className="icon-btn bordered" title="Settings" onClick={() => setPage('settings')}>
          <Settings size={17} />
        </button>
      </div>
      {menu.element}
    </header>
  );
}

const NAV: { page: Page; label: string; icon: typeof LayoutDashboard }[] = [
  { page: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { page: 'sessions', label: 'Sessions', icon: SquareTerminal },
  { page: 'machines', label: 'Machines', icon: Monitor },
  { page: 'projects', label: 'Projects', icon: FolderKanban },
  { page: 'settings', label: 'Settings', icon: Settings },
];

export function NavRail() {
  const page = useStore((s) => s.page);
  const machines = useStore((s) => s.machines);
  const collapsed = useStore((s) => s.settings.navCollapsed);
  const local = useLocal();
  const sessions = allSessions(machines);
  const running = sessions.filter((x) => x.session.status !== 'exited').length;
  const attention = sessions.filter((x) => x.session.attention && x.session.status !== 'exited').length;
  return (
    <nav className="nav">
      {NAV.map(({ page: p, label, icon: Icon }) => (
        <button key={p} className={`nav-item ${page === p ? 'active' : ''}`} onClick={() => setPage(p)} title={label}>
          <Icon size={18} />
          <span>{label}</span>
          {p === 'sessions' && running > 0 && <span className={`count ${attention ? 'alert' : ''}`}>{attention || running}</span>}
          {p === 'machines' && <span className="count">{machines.length}</span>}
        </button>
      ))}
      <div className="nav-section">Quick actions</div>
      <button className="nav-item active" style={{ background: 'var(--accent)', color: '#fff', borderColor: 'var(--accent)' }} onClick={() => showDialog({ kind: 'new-session', target: { kind: 'tab' } })} title="New session (Ctrl+Shift+N)">
        <Plus size={18} />
        <span>New session</span>
      </button>
      <button className="nav-item" style={{ border: '1px solid var(--border-strong)' }} onClick={() => showDialog({ kind: 'add-machine' })} title="Add machine">
        <Monitor size={18} />
        <span>Add machine</span>
      </button>
      <div className="nav-spacer" />
      <button className="nav-item" onClick={() => updateSettings({ navCollapsed: !collapsed })} title={collapsed ? 'Expand' : 'Collapse'}>
        <PanelLeft size={18} />
        <span>Collapse</span>
      </button>
      <div className="nav-footer">
        <div className="row">
          <span className={`dot ${local?.status ?? 'offline'}`} />
          <strong>{APP_NAME}</strong>
        </div>
        <span>
          v{local?.info?.appVersion ?? '…'} · {local?.info?.os.name ?? 'Windows'} ({local?.info?.os.arch ?? 'x64'})
        </span>
      </div>
    </nav>
  );
}

export function StatusBar() {
  const machines = useStore((s) => s.machines);
  const local = useLocal();
  const ts = local?.info?.tailscale;
  return (
    <footer className="statusbar">
      {machines.map((m) => (
        <span className="statusbar-item" key={m.id} title={m.error}>
          <button onClick={() => showDialog({ kind: 'machine', machineId: m.id })}>
            <OsGlyph platform={m.info?.os.platform} size={13} />
            {m.name}
            {m.isLocal ? ' (local)' : ''}
            <span className={`dot ${m.status}`} />
            {MACHINE_LABEL[m.status]}
            {m.status === 'online' && m.latencyMs !== undefined && !m.isLocal && <span className="faint">{m.latencyMs} ms</span>}
          </button>
        </span>
      ))}
      <span className="grow" />
      <span className="statusbar-item">
        <Lock size={13} />
        {ts?.online ? `Secure · Tailscale (${ts.ipv4 ?? 'connected'})` : 'Local only · Tailscale not connected'}
      </span>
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
