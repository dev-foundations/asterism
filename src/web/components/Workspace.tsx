import { Columns2, Ellipsis, Folder, Maximize2, Minimize2, Play, Plus, Rows2, SquareTerminal, Trash2, X } from 'lucide-react';
import { Fragment, useRef, type MouseEvent as ReactMouseEvent } from 'react';
import type { MachineView, SessionInfo } from '../../shared/protocol.ts';
import { exitLabel, folderName, shortPath } from '../lib/format.ts';
import {
  activateTab,
  allSessions,
  closePane,
  closeTab,
  focusPane,
  machineById,
  placeInPane,
  removeSession,
  restartSession,
  sessionByRef,
  setSplitSizesIn,
  showDialog,
  splitPane,
  toggleMaximize,
  useStore,
} from '../lib/store.ts';
import { findLeaf, leaves, locate, type PaneLeaf, type PaneNode, type PaneSplit, type Tab } from '../lib/workspace.ts';
import { AgentMark, OsGlyph } from './icons.tsx';
import { sessionMenuItems } from './sessionMenu.tsx';
import { TerminalView } from './TerminalView.tsx';
import { Empty, SessionDot, SessionPill, useMenu } from './ui.tsx';

export function Workspace() {
  const tabs = useStore((s) => s.tabs);
  const activeTabId = useStore((s) => s.activeTabId);
  const tab = tabs.find((t) => t.id === activeTabId);
  const maximized = tab?.maximizedPaneId ? findLeaf(tab.root, tab.maximizedPaneId) : undefined;
  return (
    <div className="workspace">
      <TabBar />
      <div className="workspace-body">{tab ? <LayoutNode tab={tab} node={maximized ?? tab.root} /> : <NoTabs />}</div>
    </div>
  );
}

function TabBar() {
  const tabs = useStore((s) => s.tabs);
  const activeTabId = useStore((s) => s.activeTabId);
  const machines = useStore((s) => s.machines);
  return (
    <div className="tabbar" role="tablist">
      {tabs.map((tab) => {
        const panes = leaves(tab.root);
        const active = findLeaf(tab.root, tab.activePaneId);
        const session = sessionByRef(active?.ref, machines);
        const attention = panes.some((p) => sessionByRef(p.ref, machines)?.attention);
        return (
          <div
            key={tab.id}
            role="tab"
            aria-selected={tab.id === activeTabId}
            className={`tab ${tab.id === activeTabId ? 'active' : ''}`}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                closeTab(tab.id);
              } else if (e.button === 0) activateTab(tab.id);
            }}
            title={session ? `${session.name} — ${session.cwd}` : 'Empty tab'}
          >
            {session ? <AgentMark agentId={session.agentId} kind={session.agentKind} size={16} /> : <SquareTerminal size={16} />}
            <span className="label">{session?.name ?? 'New tab'}</span>
            {panes.length > 1 && <span className="pill outline">{panes.length}</span>}
            {attention && <span className="dot attention" />}
            <button
              className="icon-btn small close"
              aria-label="Close tab (sessions keep running)"
              title="Close tab — sessions keep running"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => closeTab(tab.id)}
            >
              <X size={14} />
            </button>
          </div>
        );
      })}
      <button className="icon-btn" title="New session (Ctrl+Shift+N)" onClick={() => showDialog({ kind: 'new-session', target: { kind: 'tab' } })}>
        <Plus size={18} />
      </button>
    </div>
  );
}

function LayoutNode({ tab, node }: { tab: Tab; node: PaneNode }) {
  return node.type === 'pane' ? <PaneView tab={tab} pane={node} /> : <SplitView tab={tab} node={node} />;
}

function SplitView({ tab, node }: { tab: Tab; node: PaneSplit }) {
  const ref = useRef<HTMLDivElement>(null);
  const startDrag = (i: number, e: ReactMouseEvent) => {
    e.preventDefault();
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const total = node.dir === 'row' ? rect.width : rect.height;
    const sizes = [...node.sizes];
    const sumAll = sizes.reduce((a, b) => a + b, 0);
    const pair = sizes[i]! + sizes[i + 1]!;
    const min = sumAll * 0.08;
    const start = node.dir === 'row' ? e.clientX : e.clientY;
    const startA = sizes[i]!;
    const splitter = e.currentTarget as HTMLElement;
    splitter.classList.add('dragging');
    document.body.classList.add('resizing');
    const onMove = (ev: MouseEvent) => {
      const delta = (((node.dir === 'row' ? ev.clientX : ev.clientY) - start) / total) * sumAll;
      const a = Math.min(pair - min, Math.max(min, startA + delta));
      sizes[i] = a;
      sizes[i + 1] = pair - a;
      setSplitSizesIn(tab.id, node.id, [...sizes]);
    };
    const onUp = () => {
      splitter.classList.remove('dragging');
      document.body.classList.remove('resizing');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };
  return (
    <div className={`split split-${node.dir}`} ref={ref}>
      {node.children.map((child, i) => (
        <Fragment key={child.id}>
          {i > 0 && <div className="splitter" onMouseDown={(e) => startDrag(i - 1, e)} role="separator" />}
          <div className="split-child" style={{ flex: `${node.sizes[i]} 1 0px` }}>
            <LayoutNode tab={tab} node={child} />
          </div>
        </Fragment>
      ))}
    </div>
  );
}

function PaneView({ tab, pane }: { tab: Tab; pane: PaneLeaf }) {
  const focused = tab.activePaneId === pane.id;
  const machines = useStore((s) => s.machines);
  const session = sessionByRef(pane.ref, machines);
  const machine = pane.ref ? machineById(pane.ref.machineId, machines) : undefined;
  const activate = () => focusPane(tab.id, pane.id);
  if (!pane.ref) {
    return (
      <div className={`pane ${focused ? 'focused' : ''}`} onMouseDown={activate}>
        <PaneHeaderEmpty tab={tab} pane={pane} />
        <PanePicker tab={tab} pane={pane} />
      </div>
    );
  }
  return (
    <div className={`pane ${focused ? 'focused' : ''}`} onMouseDown={activate}>
      <PaneHeader tab={tab} pane={pane} session={session} machine={machine} />
      <TerminalView sessionRef={pane.ref} onActivate={activate} />
      {session?.status === 'exited' && (
        <div className="pane-banner">
          <span className="dot exited" />
          <span className="grow ellipsis">{exitLabel(session)}. The last screen is kept below.</span>
          <button className="btn small" onClick={() => void restartSession(pane.ref!)} disabled={machine?.status !== 'online'}>
            <Play size={14} /> Restart
          </button>
          <button className="btn small ghost" onClick={() => removeSession(pane.ref!)} disabled={machine?.status !== 'online'}>
            <Trash2 size={14} /> Remove
          </button>
        </div>
      )}
    </div>
  );
}

function PaneActions({ tab, pane, extra }: { tab: Tab; pane: PaneLeaf; extra?: React.ReactNode }) {
  const maximized = tab.maximizedPaneId === pane.id;
  return (
    <div className="pane-actions">
      <button className="icon-btn small" title="Split right (Alt+Shift+=)" onClick={() => splitPane(tab.id, pane.id, 'row')}>
        <Columns2 size={15} />
      </button>
      <button className="icon-btn small" title="Split down (Alt+Shift+-)" onClick={() => splitPane(tab.id, pane.id, 'column')}>
        <Rows2 size={15} />
      </button>
      <button className="icon-btn small" title={maximized ? 'Restore layout' : 'Maximize pane'} onClick={() => toggleMaximize(tab.id, pane.id)}>
        {maximized ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
      </button>
      {extra}
      <button className="icon-btn small" title="Close pane — the session keeps running (Ctrl+Shift+W)" onClick={() => closePane(tab.id, pane.id)}>
        <X size={15} />
      </button>
    </div>
  );
}

function PaneHeader({ tab, pane, session, machine }: { tab: Tab; pane: PaneLeaf; session?: SessionInfo; machine?: MachineView }) {
  const menu = useMenu();
  const ref = pane.ref!;
  return (
    <div className="pane-header">
      <AgentMark agentId={session?.agentId ?? ''} kind={session?.agentKind} size={22} />
      <div className="pane-titles">
        <div className="pane-title">
          <span className="name" onDoubleClick={() => session && showDialog({ kind: 'rename', ref })} title="Double-click to rename">
            {session?.name ?? 'Session'}
          </span>
          {session && <SessionPill session={session} machine={machine} />}
          {session?.persistent && <span className="pill outline" title="Keeps running when you close the window or lose the connection">Persistent</span>}
        </div>
        <div className="pane-sub">
          <span>
            <OsGlyph platform={machine?.info?.os.platform} size={12} />
            {machine?.name ?? '…'}
          </span>
          {session && (
            <span className="cwd" title={session.cwd}>
              <Folder size={12} />
              {shortPath(session.cwd)}
            </span>
          )}
          {session?.title && <span className="ellipsis faint" title={session.title}>{session.title}</span>}
        </div>
      </div>
      <PaneActions
        tab={tab}
        pane={pane}
        extra={
          session && (
            <button className="icon-btn small" title="More" onClick={(e) => menu.open(e, sessionMenuItems(ref, session, machine, { inWorkspace: true }), true)}>
              <Ellipsis size={15} />
            </button>
          )
        }
      />
      {menu.element}
    </div>
  );
}

function PaneHeaderEmpty({ tab, pane }: { tab: Tab; pane: PaneLeaf }) {
  return (
    <div className="pane-header">
      <SquareTerminal size={20} color="var(--text-faint)" />
      <div className="pane-titles">
        <div className="pane-title muted">Empty pane</div>
      </div>
      <PaneActions tab={tab} pane={pane} />
    </div>
  );
}

function PanePicker({ tab, pane }: { tab: Tab; pane: PaneLeaf }) {
  const machines = useStore((s) => s.machines);
  const tabs = useStore((s) => s.tabs);
  const candidates = allSessions(machines).filter(({ machine, session }) => !locate(tabs, { machineId: machine.id, sessionId: session.id }));
  return (
    <div className="pane-empty">
      <div className="pane-picker">
        <button className="btn primary" onClick={() => showDialog({ kind: 'new-session', target: { kind: 'pane', tabId: tab.id, paneId: pane.id } })}>
          <Plus size={16} /> New session here
        </button>
        {candidates.length > 0 && <div className="faint" style={{ marginTop: 8 }}>Or show a running session:</div>}
        {candidates.slice(0, 8).map(({ machine, session }) => (
          <button key={`${machine.id}/${session.id}`} className="session-row" onClick={() => placeInPane(tab.id, pane.id, { machineId: machine.id, sessionId: session.id })}>
            <AgentMark agentId={session.agentId} kind={session.agentKind} />
            <div className="meta">
              <div className="name">{session.name}</div>
              <div className="sub">
                {machine.name} · {folderName(session.cwd)}
              </div>
            </div>
            <SessionDot session={session} machine={machine} />
          </button>
        ))}
      </div>
    </div>
  );
}

function NoTabs() {
  const machines = useStore((s) => s.machines);
  const running = allSessions(machines).filter((x) => x.session.status !== 'exited');
  return (
    <Empty icon={<SquareTerminal size={26} />} title="No open sessions">
      <div className="muted">Start a new agent session, or open one that is already running.</div>
      <button className="btn primary" onClick={() => showDialog({ kind: 'new-session', target: { kind: 'tab' } })}>
        <Plus size={16} /> New session
      </button>
      {running.length > 0 && <div className="faint">{running.length} running session(s) are listed on the left.</div>}
    </Empty>
  );
}
