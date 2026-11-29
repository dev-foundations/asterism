import { ChevronDown, FolderClosed, Plus, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { MachineView, SessionInfo } from '../../shared/protocol.ts';
import { MACHINE_LABEL, folderName, sessionTone } from '../lib/format.ts';
import { activeTab, allSessions, openSession, selectSession, showDialog, useStore } from '../lib/store.ts';
import { findLeaf, leaves, refKey, sameRef, type SessionRef } from '../lib/workspace.ts';
import { AgentMark, OsGlyph } from './icons.tsx';
import { sessionMenuItems } from './sessionMenu.tsx';
import { SessionDot, SessionPill, useMenu } from './ui.tsx';

type Filter = 'all' | 'running' | 'attention' | 'idle' | 'stopped';

function matches(filter: Filter, s: SessionInfo, m: MachineView): boolean {
  const tone = sessionTone(s, m);
  switch (filter) {
    case 'all':
      return true;
    case 'running':
      return s.status !== 'exited';
    case 'attention':
      return tone === 'attention';
    case 'idle':
      return tone === 'idle';
    case 'stopped':
      return s.status === 'exited';
  }
}

function textMatch(q: string, s: SessionInfo, m: MachineView): boolean {
  if (!q) return true;
  const hay = `${s.name} ${s.group} ${s.cwd} ${s.agentName} ${m.name} ${s.title}`.toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .every((w) => hay.includes(w));
}

/** Dashboard list: sessions grouped by project, with search and status filters. */
export function SessionList({ selected }: { selected?: SessionRef }) {
  const machines = useStore((s) => s.machines);
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const menu = useMenu();
  const items = allSessions(machines);
  const count = (f: Filter) => items.filter(({ machine, session }) => matches(f, session, machine)).length;
  const groups = useMemo(() => {
    const map = new Map<string, { machine: MachineView; session: SessionInfo }[]>();
    for (const it of items) {
      if (!matches(filter, it.session, it.machine) || !textMatch(q, it.session, it.machine)) continue;
      const g = it.session.group || folderName(it.session.cwd);
      map.set(g, [...(map.get(g) ?? []), it]);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }));
  }, [items, filter, q]);

  const chips: { id: Filter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'running', label: 'Running' },
    { id: 'attention', label: 'Needs you' },
    { id: 'idle', label: 'Idle' },
    { id: 'stopped', label: 'Stopped' },
  ];

  return (
    <div className="session-list">
      <div className="session-list-tools">
        <div className="input-with-icon">
          <Search size={15} />
          <input className="input" placeholder="Search sessions, projects, machines…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="chips">
          {chips.map((c) => {
            const n = count(c.id);
            if (c.id === 'attention' && n === 0) return null;
            return (
              <button key={c.id} className={`chip ${filter === c.id ? 'active' : ''}`} onClick={() => setFilter(c.id)}>
                {c.id !== 'all' && <span className={`dot ${c.id === 'running' ? 'busy' : c.id === 'attention' ? 'attention' : c.id === 'idle' ? 'idle' : 'exited'}`} />}
                {c.label} ({n})
              </button>
            );
          })}
        </div>
      </div>
      <div className="session-groups">
        {groups.length === 0 && <div className="empty faint">{items.length === 0 ? 'No sessions yet.' : 'Nothing matches.'}</div>}
        {groups.map(([group, list]) => {
          const isCollapsed = collapsed[group];
          return (
            <div key={group}>
              <button className={`group-header ${isCollapsed ? 'collapsed' : ''}`} onClick={() => setCollapsed({ ...collapsed, [group]: !isCollapsed })}>
                <FolderClosed size={16} color="var(--text-muted)" />
                <span className="ellipsis">{group}</span>
                <span className="muted">({list.length})</span>
                <ChevronDown size={16} className="chev" />
              </button>
              {!isCollapsed &&
                list.map(({ machine, session }) => {
                  const ref = { machineId: machine.id, sessionId: session.id };
                  return (
                    <button
                      key={refKey(ref)}
                      className={`session-row ${sameRef(selected, ref) ? 'selected' : ''}`}
                      onClick={() => selectSession(ref)}
                      onDoubleClick={() => openSession(ref)}
                      onContextMenu={(e) => menu.open(e, sessionMenuItems(ref, session, machine))}
                    >
                      <SessionDot session={session} machine={machine} />
                      <AgentMark agentId={session.agentId} kind={session.agentKind} size={24} />
                      <div className="meta">
                        <div className="name">{session.name}</div>
                        <div className="sub">
                          {session.agentName} · {machine.name}
                          {machine.isLocal ? ' (local)' : ''}
                        </div>
                      </div>
                      <SessionPill session={session} machine={machine} />
                    </button>
                  );
                })}
            </div>
          );
        })}
      </div>
      {menu.element}
    </div>
  );
}

/** Sessions page: every machine with its sessions, like the mockup's left column. */
export function MachineTree() {
  const machines = useStore((s) => s.machines);
  const tabs = useStore((s) => s.tabs);
  const activeRef = useStore((s) => {
    const tab = activeTab(s);
    return tab ? findLeaf(tab.root, tab.activePaneId)?.ref : undefined;
  });
  const [q, setQ] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const menu = useMenu();
  const open = new Set(tabs.flatMap((t) => leaves(t.root).flatMap((l) => (l.ref ? [refKey(l.ref)] : []))));

  return (
    <aside className="tree">
      <div className="tree-header">
        <h2>Machines &amp; Sessions</h2>
        <button className="icon-btn bordered" title="Add machine" onClick={() => showDialog({ kind: 'add-machine' })}>
          <Plus size={17} />
        </button>
      </div>
      <div className="tree-search">
        <div className="input-with-icon">
          <Search size={15} />
          <input className="input" placeholder="Search machines or sessions…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>
      <div className="tree-body">
        {machines.map((machine) => {
          const sessions = machine.sessions.filter((s) => textMatch(q, s, machine));
          if (q && sessions.length === 0 && !machine.name.toLowerCase().includes(q.toLowerCase())) return null;
          const isCollapsed = collapsed[machine.id];
          return (
            <div className="tree-machine" key={machine.id}>
              <div className="tree-machine-header" onClick={() => setCollapsed({ ...collapsed, [machine.id]: !isCollapsed })} title={machine.error}>
                <ChevronDown size={15} color="var(--text-faint)" style={{ transform: isCollapsed ? 'rotate(-90deg)' : undefined, transition: 'transform .15s' }} />
                <OsGlyph platform={machine.info?.os.platform} size={18} />
                <div className="titles">
                  <div className="title">
                    {machine.name}
                    {machine.isLocal && <span className="faint"> · local</span>}
                  </div>
                  <div className="subtitle">{[machine.info?.os.name, machine.isLocal ? 'this device' : machine.host].filter(Boolean).join(' · ')}</div>
                </div>
                <span className={`pill ${machine.status === 'online' ? 'success' : machine.status === 'connecting' ? 'warning' : machine.status === 'offline' ? '' : 'danger'}`}>
                  {MACHINE_LABEL[machine.status]}
                </span>
              </div>
              {!isCollapsed && (
                <>
                  {sessions.map((session) => {
                    const ref = { machineId: machine.id, sessionId: session.id };
                    const key = refKey(ref);
                    return (
                      <button
                        key={key}
                        className={`tree-session ${open.has(key) ? 'open' : ''} ${sameRef(activeRef, ref) ? 'active' : ''} ${session.status === 'exited' ? 'exited' : ''}`}
                        onClick={() => openSession(ref)}
                        onContextMenu={(e) => menu.open(e, sessionMenuItems(ref, session, machine))}
                        title={`${session.name}\n${session.cwd}`}
                      >
                        <AgentMark agentId={session.agentId} kind={session.agentKind} size={17} />
                        <span className="label">{session.name}</span>
                        <SessionDot session={session} machine={machine} />
                      </button>
                    );
                  })}
                  <button
                    className="tree-new"
                    disabled={machine.status !== 'online'}
                    onClick={() => showDialog({ kind: 'new-session', machineId: machine.id, target: { kind: 'tab' } })}
                  >
                    <Plus size={15} /> New session…
                  </button>
                </>
              )}
            </div>
          );
        })}
      </div>
      {menu.element}
    </aside>
  );
}
