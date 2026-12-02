import { Archive, Columns2, Ellipsis, Folder, Maximize2, MessageSquarePlus, Minimize2, PanelLeft, PanelRight, Play, Plus, Rows2, SquareTerminal, Trash2, X } from 'lucide-react';
import { Fragment, useRef, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { previewKind, type MachineView, type SessionInfo } from '../../shared/protocol.ts';
import { exitLabel, folderName, shortPath } from '../lib/format.ts';
import { togglePanel, useLayout, useNarrow } from '../lib/layout.ts';
import {
  activateTab,
  allSessions,
  archiveBlocker,
  archiveSession,
  canArchive,
  closeOtherTabs,
  closePane,
  closeTab,
  deleteSession,
  focusPane,
  machineById,
  placeInPane,
  offersResume,
  restartSession,
  resumeTitle,
  sessionByRef,
  setSplitSizesIn,
  showDialog,
  splitPane,
  toggleMaximize,
  useStore,
} from '../lib/store.ts';
import { beginLayoutDrag, endLayoutDrag } from '../lib/terminal.ts';
import { findLeaf, leaves, locate, type PaneLeaf, type PaneNode, type PaneSplit, type Tab } from '../lib/workspace.ts';
import { AgentMark, OsGlyph } from './icons.tsx';
import { KindIcon, PreviewPane } from './PreviewPane.tsx';
import { sessionMenuItems } from './sessionMenu.tsx';
import { TerminalView } from './TerminalView.tsx';
import { Empty, SessionDot, SessionPill, useMenu, type MenuItem } from './ui.tsx';

export function Workspace() {
  const tabs = useStore((s) => s.tabs);
  const activeTabId = useStore((s) => s.activeTabId);
  const tab = tabs.find((t) => t.id === activeTabId);
  const maximized = tab?.maximizedPaneId ? findLeaf(tab.root, tab.maximizedPaneId) : undefined;
  return (
    <div className="workspace">
      <TabBar />
      <div className="workspace-body" role="tabpanel">
        {tab ? <LayoutNode tab={tab} node={maximized ?? tab.root} split={!maximized && tab.root.type === 'split'} /> : <NoTabs />}
      </div>
    </div>
  );
}

function TabBar() {
  const tabs = useStore((s) => s.tabs);
  const activeTabId = useStore((s) => s.activeTabId);
  const machines = useStore((s) => s.machines);
  const narrow = useNarrow();
  const leftShown = useLayout((s) => (narrow ? s.overlay === 'left' : s.left.open));
  const rightShown = useLayout((s) => (narrow ? s.overlay === 'right' : s.right.open));
  const menu = useMenu();
  const list = useRef<HTMLDivElement>(null);

  // Arrow keys move between tabs, Enter/Space opens one, Delete closes it.
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>, tab: Tab) => {
    const els = [...(list.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
    const idx = els.indexOf(e.currentTarget);
    let target: HTMLElement | undefined;
    if (e.key === 'ArrowRight') target = els[(idx + 1) % els.length];
    else if (e.key === 'ArrowLeft') target = els[(idx - 1 + els.length) % els.length];
    else if (e.key === 'Home') target = els[0];
    else if (e.key === 'End') target = els[els.length - 1];
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activateTab(tab.id);
      return;
    } else if (e.key === 'Delete') {
      e.preventDefault();
      closeTab(tab.id);
      return;
    }
    if (target) {
      e.preventDefault();
      target.focus();
    }
  };

  const tabMenu = (tab: Tab): MenuItem[] => {
    const active = findLeaf(tab.root, tab.activePaneId);
    const session = sessionByRef(active?.ref, machines);
    const items: MenuItem[] = [];
    if (active?.ref && session) items.push(...sessionMenuItems(active.ref, session, machineById(active.ref.machineId, machines), { inWorkspace: true }), { separator: true, label: '' });
    items.push(
      { label: 'Close tab', hint: 'sessions keep running', icon: <X size={15} />, onSelect: () => closeTab(tab.id) },
      { label: 'Close other tabs', icon: <span className="menu-icon-gap" />, disabled: tabs.length < 2, onSelect: () => closeOtherTabs(tab.id) },
    );
    return items;
  };

  return (
    <div className="tabbar">
      {!leftShown && (
        <button className="icon-btn small tabbar-tool" aria-label="Show the sessions panel" title="Show the sessions panel (Ctrl+Shift+B)" onClick={() => togglePanel('left')}>
          <PanelLeft size={16} />
        </button>
      )}
      <div className="tabs" role="tablist" aria-label="Open sessions" ref={list}>
        {tabs.map((tab) => {
          const panes = leaves(tab.root);
          const active = findLeaf(tab.root, tab.activePaneId);
          const session = sessionByRef(active?.ref, machines);
          const file = active?.preview ? (active.preview.path.split(/[\\/]/).pop() ?? active.preview.path) : undefined;
          const attention = panes.some((p) => sessionByRef(p.ref, machines)?.attention);
          const selected = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              role="tab"
              tabIndex={selected ? 0 : -1}
              aria-selected={selected}
              data-tab-id={tab.id}
              className={`tab ${selected ? 'active' : ''}`}
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  closeTab(tab.id);
                } else if (e.button === 0) activateTab(tab.id);
              }}
              onKeyDown={(e) => onKeyDown(e, tab)}
              onContextMenu={(e) => menu.open(e, tabMenu(tab))}
              title={session ? `${session.name} — ${session.cwd}` : file ? active!.preview!.path : 'Empty tab'}
            >
              {session ? (
                <AgentMark agentId={session.agentId} kind={session.agentKind} size={14} />
              ) : file ? (
                <KindIcon kind={previewKind(file)} size={14} />
              ) : (
                <SquareTerminal size={14} />
              )}
              <span className="label">{session?.name ?? file ?? 'New tab'}</span>
              {panes.length > 1 && (
                <span className="tab-count" title={`${panes.length} panes`}>
                  {panes.length}
                </span>
              )}
              {attention && <span className="dot attention" title="Needs you" />}
              <button
                className="icon-btn tiny close"
                tabIndex={-1}
                aria-label="Close tab (sessions keep running)"
                title="Close tab — sessions keep running"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => closeTab(tab.id)}
              >
                <X size={13} />
              </button>
            </div>
          );
        })}
      </div>
      <button className="icon-btn small tabbar-tool" aria-label="New session" title="New session (Ctrl+Shift+N)" onClick={() => showDialog({ kind: 'new-session', target: { kind: 'tab' } })}>
        <Plus size={16} />
      </button>
      <span className="grow" />
      <button
        className={`icon-btn small tabbar-tool ${rightShown ? 'pressed' : ''}`}
        aria-label="Details panel"
        aria-pressed={rightShown}
        title={rightShown ? 'Hide the details panel' : 'Show the details panel: session details and recent activity'}
        onClick={() => togglePanel('right')}
      >
        <PanelRight size={16} />
      </button>
      {menu.element}
    </div>
  );
}

function LayoutNode({ tab, node, split }: { tab: Tab; node: PaneNode; split: boolean }) {
  return node.type === 'pane' ? <PaneView tab={tab} pane={node} split={split} /> : <SplitView tab={tab} node={node} />;
}

const MIN_SHARE = 0.08;

function SplitView({ tab, node }: { tab: Tab; node: PaneSplit }) {
  const ref = useRef<HTMLDivElement>(null);
  const cursor = node.dir === 'row' ? 'col-resize' : 'row-resize';

  // The panes follow the mouse; the sessions are resized once, when the button is released.
  const startDrag = (i: number, e: ReactMouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const total = node.dir === 'row' ? rect.width : rect.height;
    const sizes = [...node.sizes];
    const sumAll = sizes.reduce((a, b) => a + b, 0);
    const pair = sizes[i]! + sizes[i + 1]!;
    const min = sumAll * MIN_SHARE;
    const start = node.dir === 'row' ? e.clientX : e.clientY;
    const startA = sizes[i]!;
    const splitter = e.currentTarget as HTMLElement;
    splitter.classList.add('dragging');
    beginLayoutDrag(cursor);
    const onMove = (ev: MouseEvent) => {
      const delta = (((node.dir === 'row' ? ev.clientX : ev.clientY) - start) / total) * sumAll;
      const a = Math.min(pair - min, Math.max(min, startA + delta));
      sizes[i] = a;
      sizes[i + 1] = pair - a;
      setSplitSizesIn(tab.id, node.id, [...sizes]);
    };
    // Also on blur: after Alt+Tab mid-drag the mouseup never arrives.
    const onUp = () => {
      splitter.classList.remove('dragging');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
      endLayoutDrag();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
  };

  // Keyboard: arrows move the divider by 2 % (Shift: 10 %); the sessions refit on key release.
  const onKeyDown = (i: number, e: ReactKeyboardEvent) => {
    const back = node.dir === 'row' ? 'ArrowLeft' : 'ArrowUp';
    const fwd = node.dir === 'row' ? 'ArrowRight' : 'ArrowDown';
    if (e.key !== back && e.key !== fwd && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const sizes = [...node.sizes];
    const sumAll = sizes.reduce((a, b) => a + b, 0);
    const pair = sizes[i]! + sizes[i + 1]!;
    const min = sumAll * MIN_SHARE;
    const step = sumAll * (e.shiftKey ? 0.1 : 0.02);
    let a = sizes[i]!;
    if (e.key === back) a -= step;
    else if (e.key === fwd) a += step;
    else if (e.key === 'Home') a = min;
    else a = pair - min;
    a = Math.min(pair - min, Math.max(min, a));
    sizes[i] = a;
    sizes[i + 1] = pair - a;
    beginLayoutDrag();
    setSplitSizesIn(tab.id, node.id, sizes);
  };

  const equalize = (i: number) => {
    const sizes = [...node.sizes];
    const half = (sizes[i]! + sizes[i + 1]!) / 2;
    sizes[i] = half;
    sizes[i + 1] = half;
    setSplitSizesIn(tab.id, node.id, sizes);
  };

  const sum = node.sizes.reduce((a, b) => a + b, 0) || 1;
  return (
    <div className={`split split-${node.dir}`} ref={ref}>
      {node.children.map((child, i) => (
        <Fragment key={child.id}>
          {i > 0 && (
            <div
              className="splitter"
              role="separator"
              tabIndex={0}
              aria-orientation={node.dir === 'row' ? 'vertical' : 'horizontal'}
              aria-label="Resize panes"
              aria-valuemin={Math.round(MIN_SHARE * 100)}
              aria-valuemax={Math.round((1 - MIN_SHARE) * 100)}
              aria-valuenow={Math.round((node.sizes.slice(0, i).reduce((a, b) => a + b, 0) / sum) * 100)}
              title="Drag to resize · double-click to make both equal"
              onMouseDown={(e) => startDrag(i - 1, e)}
              onKeyDown={(e) => onKeyDown(i - 1, e)}
              onKeyUp={() => endLayoutDrag()}
              onBlur={() => endLayoutDrag()}
              onDoubleClick={() => equalize(i - 1)}
            />
          )}
          <div className="split-child" style={{ flex: `${node.sizes[i]} 1 0px` }}>
            <LayoutNode tab={tab} node={child} split />
          </div>
        </Fragment>
      ))}
    </div>
  );
}

function PaneView({ tab, pane, split }: { tab: Tab; pane: PaneLeaf; split: boolean }) {
  const focused = tab.activePaneId === pane.id;
  const machines = useStore((s) => s.machines);
  const session = sessionByRef(pane.ref, machines);
  const machine = pane.ref ? machineById(pane.ref.machineId, machines) : undefined;
  const activate = () => focusPane(tab.id, pane.id);
  const cls = `pane ${focused ? 'focused' : ''} ${split ? 'in-split' : ''}`;
  if (pane.preview) return <PreviewPane tab={tab} pane={pane} split={split} />;
  if (!pane.ref) {
    return (
      <div className={cls} data-pane-id={pane.id} onMouseDown={activate}>
        <PaneHeaderEmpty tab={tab} pane={pane} />
        <PanePicker tab={tab} pane={pane} />
      </div>
    );
  }
  return (
    <div className={cls} data-pane-id={pane.id} onMouseDown={activate}>
      <PaneHeader tab={tab} pane={pane} session={session} machine={machine} showMachine={machines.length > 1} />
      <TerminalView sessionRef={pane.ref} onActivate={activate} />
      {session?.status === 'exited' && (
        <div className="pane-banner">
          <span className="dot exited" />
          <span className="grow ellipsis">{exitLabel(session)}. The last screen is kept above.</span>
          {offersResume(session, machine) ? (
            <>
              <button className="btn small primary" onClick={() => void restartSession(pane.ref!, 'resume')} disabled={machine?.status !== 'online'} title={resumeTitle(session)}>
                <Play size={14} /> Resume
              </button>
              <button
                className="btn small"
                onClick={() => void restartSession(pane.ref!, 'new')}
                disabled={machine?.status !== 'online'}
                title={`Start ${session.agentName} again with a new conversation`}
              >
                <MessageSquarePlus size={14} /> New conversation
              </button>
            </>
          ) : (
            <button className="btn small" onClick={() => void restartSession(pane.ref!)} disabled={machine?.status !== 'online'}>
              <Play size={14} /> Restart
            </button>
          )}
          <button className="btn small ghost" onClick={() => archiveSession(pane.ref!)} disabled={!canArchive(machine)} title={archiveBlocker(machine)}>
            <Archive size={14} /> Archive
          </button>
          <button className="btn small ghost" onClick={() => deleteSession(pane.ref!)} disabled={machine?.status !== 'online'}>
            <Trash2 size={14} /> Delete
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
      <button className="icon-btn tiny" aria-label="Split right" title="Split right (Alt+Shift+=)" onClick={() => splitPane(tab.id, pane.id, 'row')}>
        <Columns2 size={14} />
      </button>
      <button className="icon-btn tiny" aria-label="Split down" title="Split down (Alt+Shift+-)" onClick={() => splitPane(tab.id, pane.id, 'column')}>
        <Rows2 size={14} />
      </button>
      <button className="icon-btn tiny" aria-label={maximized ? 'Restore layout' : 'Maximize pane'} title={maximized ? 'Restore layout' : 'Maximize pane'} onClick={() => toggleMaximize(tab.id, pane.id)}>
        {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
      </button>
      {extra}
      <button className="icon-btn tiny" aria-label="Close pane" title="Close pane — the session keeps running (Ctrl+Shift+W)" onClick={() => closePane(tab.id, pane.id)}>
        <X size={14} />
      </button>
    </div>
  );
}

function PaneHeader({ tab, pane, session, machine, showMachine }: { tab: Tab; pane: PaneLeaf; session?: SessionInfo; machine?: MachineView; showMachine: boolean }) {
  const menu = useMenu();
  const ref = pane.ref!;
  return (
    <div className="pane-header" onContextMenu={(e) => session && menu.open(e, sessionMenuItems(ref, session, machine, { inWorkspace: true }))}>
      <AgentMark agentId={session?.agentId ?? ''} kind={session?.agentKind} size={15} />
      <span className="pane-title" onDoubleClick={() => session && showDialog({ kind: 'rename', ref })} title="Double-click to rename">
        {session?.name ?? 'Session'}
      </span>
      {session && <SessionPill session={session} machine={machine} compact />}
      {session && !session.persistent && (
        <span className="pill outline compact" title="Ends when the last window showing it closes">
          Temporary
        </span>
      )}
      <span className="pane-meta">
        {showMachine && (
          <span className="where">
            <OsGlyph platform={machine?.info?.os.platform} size={11} />
            {machine?.name ?? '…'}
          </span>
        )}
        {session && (
          <span className="cwd" title={session.cwd}>
            <Folder size={11} />
            {shortPath(session.cwd, 48)}
          </span>
        )}
        {session?.title && (
          <span className="term-title" title={session.title}>
            {session.title}
          </span>
        )}
      </span>
      <PaneActions
        tab={tab}
        pane={pane}
        extra={
          session && (
            <button className="icon-btn tiny" aria-label="More actions" title="More" onClick={(e) => menu.open(e, sessionMenuItems(ref, session, machine, { inWorkspace: true }), true)}>
              <Ellipsis size={14} />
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
      <SquareTerminal size={15} color="var(--text-faint)" />
      <span className="pane-title muted">Empty pane</span>
      <span className="pane-meta" />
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
        {candidates.length > 0 && <div className="faint">Or show a session that is not open:</div>}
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
      {running.length > 0 && <div className="faint">{running.length === 1 ? 'One session is running' : `${running.length} sessions are running`}: open them from the sessions panel.</div>}
    </Empty>
  );
}
