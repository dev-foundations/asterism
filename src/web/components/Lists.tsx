import { ChevronDown, FolderClosed, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { MachineView, SessionInfo } from '../../shared/protocol.ts';
import { sessionTone } from '../lib/format.ts';
import { allSessions, openSession, projectOf, selectSession, useStore } from '../lib/store.ts';
import { refKey, sameRef, type SessionRef } from '../lib/workspace.ts';
import { AgentMark } from './icons.tsx';
import { sessionMenuItems } from './sessionMenu.tsx';
import { OrchestratorMarks, SessionDot, SessionPill, useMenu } from './ui.tsx';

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

export function textMatch(q: string, s: SessionInfo, m: MachineView): boolean {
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
      const g = projectOf(it.session);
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
                      <OrchestratorMarks machineId={machine.id} session={session} />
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
