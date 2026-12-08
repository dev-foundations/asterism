import { create } from 'zustand';
import {
  hiddenFromOrchestrator,
  isWorking,
  projectOf,
  sessionKey,
  type CreateSessionRequest,
  type HideRequest,
  type HubEvent,
  type MachineView,
  type OrchestratorMark,
  type OrchestratorView,
  type PreviewInfo,
  type SessionInfo,
} from '../../shared/protocol.ts';
import { ApiError, api, type HubConnection } from './api.ts';
import { notify, setAttention, copyText } from './desktop.ts';
import { MACHINE_LABEL, exitLabel } from './format.ts';
import { clampFont, loadSettings, saveSettings, type Settings } from './settings.ts';
import { existingController } from './terminal.ts';
import {
  findLeaf,
  leaves,
  locate,
  mapLeaf,
  neighbor,
  newPane,
  newPreviewPane,
  newTab,
  previewKey,
  refKey,
  removeLeaf,
  sameRef,
  sanitizeWorkspace,
  setSplitSizes,
  splitLeaf,
  uid,
  type PreviewRef,
  type SessionRef,
  type Tab,
} from './workspace.ts';

export type Page = 'dashboard' | 'sessions' | 'machines' | 'projects' | 'archive' | 'settings';
const PAGES: Page[] = ['dashboard', 'sessions', 'machines', 'projects', 'archive', 'settings'];

export const PAGE_LABEL: Record<Page, string> = {
  dashboard: 'Dashboard',
  sessions: 'Sessions',
  machines: 'Machines',
  projects: 'Projects',
  archive: 'Archive',
  settings: 'Settings',
};

/** One line of the activity feed in the details panel (this window only, newest first). */
export interface ActivityItem {
  id: number;
  at: number;
  tone: 'success' | 'warning' | 'danger' | 'neutral';
  text: string;
  detail?: string;
  ref?: SessionRef;
  machineId?: string;
}

export interface Toast {
  id: string;
  kind: 'info' | 'success' | 'error' | 'attention';
  title: string;
  text?: string;
  action?: { label: string; run: () => void };
}

export type NewSessionTarget = { kind: 'tab' } | { kind: 'pane'; tabId: string; paneId: string };

export type Dialog =
  | { kind: 'new-session'; machineId?: string; agentId?: string; cwd?: string; group?: string; target?: NewSessionTarget }
  | { kind: 'add-machine' }
  | { kind: 'machine'; machineId: string }
  /** Name and project of a session; `focus: 'project'` is "Move to project…". */
  | { kind: 'rename'; ref: SessionRef; focus?: 'project' }
  | { kind: 'confirm'; title: string; text: string; confirmLabel: string; danger?: boolean; onConfirm: () => Promise<void> | void };

export interface AppState {
  connection: HubConnection;
  machines: MachineView[];
  localMachineId: string;
  page: Page;
  tabs: Tab[];
  activeTabId?: string;
  workspaceLoaded: boolean;
  selected?: SessionRef;
  dialog?: Dialog;
  toasts: Toast[];
  settings: Settings;
  activity: ActivityItem[];
  /** What an orchestrating agent may do on this computer, what is hidden from it, and what it did. */
  orchestrator: OrchestratorView;
}

/** Until the service says otherwise (and for a service from before the orchestrator existed). */
const NO_ORCHESTRATOR: OrchestratorView = { level: 'off', createOn: [], hiddenSessions: [], hiddenProjects: [], marks: {} };

function pageFromHash(): Page {
  const p = location.hash.replace(/^#\/?/, '') as Page;
  return PAGES.includes(p) ? p : 'sessions';
}

export const useStore = create<AppState>(() => ({
  connection: 'connecting',
  machines: [],
  localMachineId: '',
  page: pageFromHash(),
  tabs: [],
  workspaceLoaded: false,
  toasts: [],
  settings: loadSettings(),
  activity: [],
  orchestrator: NO_ORCHESTRATOR,
}));

const set = useStore.setState;
const get = useStore.getState;

// ------------------------------------------------------------------ lookups

export function machineById(id: string, machines = get().machines): MachineView | undefined {
  return machines.find((m) => m.id === id);
}

export function sessionByRef(ref: SessionRef | undefined, machines = get().machines): SessionInfo | undefined {
  if (!ref) return undefined;
  return machineById(ref.machineId, machines)?.sessions.find((s) => s.id === ref.sessionId);
}

export type SessionItem = { machine: MachineView; session: SessionInfo };

export function isArchived(s: SessionInfo): boolean {
  return s.archivedAt !== undefined;
}

/** A machine's sessions that are not archived: what every list, count and picker shows. */
export function visibleSessions(machine: MachineView): SessionInfo[] {
  return machine.sessions.filter((s) => !isArchived(s));
}

/** Every session that is not archived, with its machine. */
export function allSessions(machines: MachineView[]): SessionItem[] {
  return machines.flatMap((machine) => visibleSessions(machine).map((session) => ({ machine, session })));
}

/** Archived sessions, the most recently archived first. */
export function archivedSessions(machines: MachineView[]): SessionItem[] {
  return machines
    .flatMap((machine) => machine.sessions.filter(isArchived).map((session) => ({ machine, session })))
    .sort((a, b) => (b.session.archivedAt ?? 0) - (a.session.archivedAt ?? 0));
}

/** Archiving needs the machine online and on Asterism 0.5.0 or later. */
export function canArchive(machine: MachineView | undefined): boolean {
  return machine?.status === 'online' && !!machine.info?.features?.includes('archive');
}

/** Why Archive is unavailable on this machine, for its tooltip; undefined when it is available. */
export function archiveBlocker(machine: MachineView | undefined): string | undefined {
  if (!machine) return 'Its machine is not in the list';
  if (machine.status !== 'online') return `${machine.name} is ${MACHINE_LABEL[machine.status].toLowerCase()}`;
  if (!machine.info?.features?.includes('archive')) return `Update Asterism on ${machine.name} to archive its sessions`;
  return undefined;
}

/**
 * A stopped agent session offers Resume (its own conversation) and New conversation when its
 * machine runs Asterism 0.7.0 or later; shells, and sessions on older machines, offer Restart.
 */
export function offersResume(session: SessionInfo | undefined, machine: MachineView | undefined): boolean {
  return !!session?.resume && session.agentKind === 'agent' && !!machine?.info?.features?.includes('resume');
}

/** What Resume does for this session, for its tooltip. */
export function resumeTitle(session: SessionInfo): string {
  switch (session.resume) {
    case 'exact':
      return `Continue this session's conversation with ${session.agentName}`;
    case 'list':
      return `This session's conversation isn't known: choose it from ${session.agentName}'s list for this folder`;
    default:
      return `Nothing was said in it yet: start ${session.agentName} again`;
  }
}

/** The project a session belongs to: the one set for it, or its folder's name. */
export { projectOf };

/** Existing project names (archived sessions count), the most recently used first. */
export function projectNames(machines: MachineView[]): string[] {
  const last = new Map<string, number>();
  for (const m of machines) for (const s of m.sessions) last.set(projectOf(s), Math.max(last.get(projectOf(s)) ?? 0, s.createdAt));
  return [...last.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
}

const samePath = (a: string, b: string) => a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();

function newestOn(machine: MachineView | undefined, test: (s: SessionInfo) => boolean): SessionInfo | undefined {
  let best: SessionInfo | undefined;
  for (const s of machine?.sessions ?? []) if (test(s) && (!best || s.createdAt > best.createdAt)) best = s;
  return best;
}

/** The folder of a project's newest session on that machine. */
export function projectFolder(project: string, machineId: string, machines = get().machines): string | undefined {
  return newestOn(machineById(machineId, machines), (s) => projectOf(s) === project)?.cwd;
}

/** The project of the newest session in that folder on that machine. */
export function folderProject(cwd: string, machineId: string, machines = get().machines): string | undefined {
  if (!cwd.trim()) return undefined;
  const s = newestOn(machineById(machineId, machines), (x) => samePath(x.cwd, cwd.trim()));
  return s ? projectOf(s) : undefined;
}

export function activeTab(state = get()): Tab | undefined {
  return state.tabs.find((t) => t.id === state.activeTabId);
}

/** The session the person is looking at right now, if any. */
export function focusedRef(state = get()): SessionRef | undefined {
  if (document.hidden) return undefined;
  if (state.page === 'dashboard') return state.selected;
  if (state.page !== 'sessions') return undefined;
  return activeRef(state);
}

/** The session in the active pane of the active tab (whatever page is shown). */
export function activeRef(state = get()): SessionRef | undefined {
  const tab = activeTab(state);
  return tab ? findLeaf(tab.root, tab.activePaneId)?.ref : undefined;
}

export function attentionCount(machines: MachineView[]): number {
  return allSessions(machines).filter(({ session }) => session.attention && session.status !== 'exited').length;
}

/** What the window title names: the focused session on the Sessions page, else the page. */
export function windowLabel(state = get()): string | undefined {
  if (state.page !== 'sessions') return PAGE_LABEL[state.page];
  return sessionByRef(activeRef(state), state.machines)?.name;
}

// ------------------------------------------------------------------ toasts

let toastSeq = 0;

export function toast(t: Omit<Toast, 'id'>, ms = 6_000): string {
  const id = `t${++toastSeq}`;
  set((s) => ({ toasts: [...s.toasts.slice(-4), { ...t, id }] }));
  if (ms > 0) setTimeout(() => dismissToast(id), ms);
  return id;
}

export function dismissToast(id: string): void {
  set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

export function errorToast(title: string, err: unknown): void {
  toast({ kind: 'error', title, text: err instanceof Error ? err.message : String(err) }, 9_000);
}

// ------------------------------------------------------------------ hub events

const attentionSeen = new Map<string, boolean>();
/** The last resumeFailedAt seen per session, so a failed Resume is announced once. */
const resumeFailSeen = new Map<string, number | undefined>();
let baselineSeen = false;
let activitySeq = 0;

/**
 * Archive and restore answers this window applied before the machine's event confirmed them.
 * The hub batches updates, so an update built just before the change can still arrive after
 * the answer: it must not bring the old state back (the list would flicker and the activity
 * feed would log a restore that never happened).
 */
const expectedArchive = new Map<string, { ref: SessionRef; archivedAt: number | undefined; until: number; seen?: SessionInfo }>();
const EXPECT_MS = 1_000;

function withExpected(m: MachineView): MachineView {
  if (expectedArchive.size === 0) return m;
  let changed = false;
  const sessions = m.sessions.map((s) => {
    const key = refKey({ machineId: m.id, sessionId: s.id });
    const expected = expectedArchive.get(key);
    if (!expected) return s;
    if (Date.now() > expected.until || isArchived(s) === (expected.archivedAt !== undefined)) {
      expectedArchive.delete(key);
      return s;
    }
    expected.seen = s;
    changed = true;
    return { ...s, archivedAt: expected.archivedAt };
  });
  return changed ? { ...m, sessions } : m;
}

/** No confirming event in time (another window changed it again, say): show what was last seen. */
function settleExpected(key: string): void {
  const expected = expectedArchive.get(key);
  if (!expected || Date.now() < expected.until) return;
  expectedArchive.delete(key);
  const seen = expected.seen;
  if (!seen) return;
  const before = get().machines;
  set((s) => ({
    machines: s.machines.map((m) => (m.id !== expected.ref.machineId ? m : { ...m, sessions: m.sessions.map((x) => (x.id === seen.id ? seen : x)) })),
  }));
  if (baselineSeen) recordActivity(before, get().machines);
  afterMachinesChanged();
}

export function applyHubEvent(e: HubEvent): void {
  if (e.type === 'orchestrator') return applyOrchestrator(e.orchestrator);
  if (e.type === 'show-session') return pointToSession({ machineId: e.machineId, sessionId: e.sessionId });
  const before = get().machines;
  const diffable = baselineSeen;
  if (e.type === 'state') baselineSeen = true;
  if (e.type === 'state') {
    set({ machines: e.state.machines.map(withExpected), localMachineId: e.state.localMachineId, orchestrator: e.state.orchestrator ?? NO_ORCHESTRATOR });
  } else if (e.type === 'machine') {
    // A machine the list did not have: added here, or joined from that machine.
    if (!get().machines.some((m) => m.id === e.machine.id)) {
      toast({ kind: 'success', title: `${e.machine.name} added`, text: 'It is managed from this computer now.' });
    }
    const machine = withExpected(e.machine);
    set((s) => {
      const idx = s.machines.findIndex((m) => m.id === machine.id);
      const machines = [...s.machines];
      if (idx >= 0) machines[idx] = machine;
      else machines.push(machine);
      return { machines };
    });
  } else if (e.type === 'machine-removed') {
    set((s) => ({ machines: s.machines.filter((m) => m.id !== e.id) }));
  }
  // The first full state is the starting point, not news.
  if (diffable) recordActivity(before, get().machines);
  afterMachinesChanged();
}

// ------------------------------------------------------------------ the orchestrator

const MARK_VERB: Record<keyof OrchestratorMark, string> = { created: 'started', stopped: 'stopped', archived: 'archived' };

/** "Started by the orchestrator · stopped by the orchestrator", for a session's tooltip and details. */
export function markText(mark: OrchestratorMark | undefined): string | undefined {
  if (!mark) return undefined;
  const parts = (Object.keys(MARK_VERB) as (keyof OrchestratorMark)[]).filter((k) => mark[k] !== undefined).map((k) => `${MARK_VERB[k]} by the orchestrator`);
  return parts.length ? parts.join(' · ').replace(/^./, (c) => c.toUpperCase()) : undefined;
}

/** The session a key of the orchestrator's lists names (a session's id never holds a slash). */
export function refOfSessionKey(key: string): SessionRef {
  const cut = key.lastIndexOf('/');
  return { machineId: key.slice(0, cut), sessionId: key.slice(cut + 1) };
}

export function orchestratorMark(ref: SessionRef, view = get().orchestrator): OrchestratorMark | undefined {
  return view.marks[sessionKey(ref.machineId, ref.sessionId)];
}

export function isHiddenFromOrchestrator(machineId: string, session: SessionInfo, view = get().orchestrator): boolean {
  return hiddenFromOrchestrator(view, machineId, session);
}

function addActivity(found: Omit<ActivityItem, 'id' | 'at'>[]): void {
  if (found.length === 0) return;
  const at = Date.now();
  set((s) => ({ activity: [...found.map((f) => ({ ...f, id: ++activitySeq, at })).reverse(), ...s.activity].slice(0, 60) }));
}

/** The machine's own event, which names a session the orchestrator has just started, comes a moment after the orchestrator's. */
const NAME_WAIT_MS = 800;

/** What the service says the orchestrator may do, hides from it and saw it do: the feed notes what it did. */
function applyOrchestrator(next: OrchestratorView): void {
  const prev = get().orchestrator;
  set({ orchestrator: next });
  if (prev.level !== next.level) {
    addActivity([
      {
        tone: next.level === 'off' ? 'neutral' : 'warning',
        text: next.level === 'off' ? 'The orchestrator is turned off' : `The orchestrator may now ${next.level === 'manage' ? 'read and manage' : 'read'} your sessions`,
        detail: 'Set in config.json on this computer',
      },
    ]);
  }
  const did: { ref: SessionRef; what: keyof OrchestratorMark }[] = [];
  for (const [key, mark] of Object.entries(next.marks)) {
    for (const what of Object.keys(MARK_VERB) as (keyof OrchestratorMark)[]) {
      if (mark[what] !== undefined && mark[what] !== prev.marks[key]?.[what]) did.push({ ref: refOfSessionKey(key), what });
    }
  }
  if (did.length === 0) return;
  const record = () =>
    addActivity(
      did.map(({ ref, what }) => ({
        tone: 'neutral' as const,
        text: `The orchestrator ${MARK_VERB[what]} ${sessionByRef(ref)?.name ?? 'a session'}`,
        detail: machineById(ref.machineId)?.name,
        ref: what === 'archived' ? undefined : ref,
      })),
    );
  if (did.some(({ ref }) => !sessionByRef(ref))) setTimeout(record, NAME_WAIT_MS);
  else record();
}

/** The notice shown for each session the orchestrator pointed to, while it is on screen. */
const pointedTo = new Map<string, string>();
const POINT_MS = 30_000;

/**
 * The orchestrator points the person to a session. This window does not switch to it by
 * itself: the person may be typing, and what they type next must not land in another
 * session (which may be waiting for a yes or a no). It offers to open it, and the feed keeps
 * the pointer for when the notice has gone.
 */
function pointToSession(ref: SessionRef, mayWait = true): void {
  const session = sessionByRef(ref);
  const machine = machineById(ref.machineId);
  if (!session || !machine) {
    // One it has just started: this window hears of it from its machine a moment later.
    if (mayWait) setTimeout(() => pointToSession(ref, false), NAME_WAIT_MS);
    return;
  }
  if (isHiddenFromOrchestrator(ref.machineId, session)) return;
  const key = refKey(ref);
  const shown = pointedTo.get(key);
  if (shown && get().toasts.some((t) => t.id === shown)) return;
  // Looked up again when the button is used: the session may have been archived or deleted since.
  const open = () => {
    const now = sessionByRef(ref);
    if (!now) toast({ kind: 'info', title: `${session.name} is no longer there` }, 4_000);
    else if (isArchived(now)) setPage('archive');
    else openSession(ref);
  };
  const archived = isArchived(session);
  const title = `The orchestrator points you to ${session.name}`;
  const text = archived ? `It is in the archive, on ${machine.name}.` : (session.notice ?? `${session.agentName} on ${machine.name}`);
  pointedTo.set(key, toast({ kind: 'attention', title, text, action: { label: archived ? 'Open the archive' : 'Open', run: open } }, POINT_MS));
  addActivity([{ tone: 'warning', text: title, detail: machine.name, ref: archived ? undefined : ref }]);
  if (get().settings.notifications && (document.hidden || !document.hasFocus())) void notify(title, text, open);
}

/** Keep a session or a whole project out of the orchestrator's sight, or show it again. */
export async function hideFromOrchestrator(req: HideRequest, name: string): Promise<void> {
  try {
    set({ orchestrator: await api.hideFromOrchestrator(req) });
    toast(
      req.hidden
        ? { kind: 'success', title: `${name} is hidden from the orchestrator`, text: 'It can neither list it, read its screen nor change it.' }
        : { kind: 'success', title: `The orchestrator can see ${name} again` },
      5_000,
    );
  } catch (err) {
    errorToast(req.hidden ? 'Could not hide it from the orchestrator' : 'Could not show it to the orchestrator', err);
  }
}

function recordActivity(prev: MachineView[], next: MachineView[]): void {
  const found: Omit<ActivityItem, 'id' | 'at'>[] = [];
  const prevById = new Map(prev.map((m) => [m.id, m]));
  for (const m of next) {
    const p = prevById.get(m.id);
    if (!p) {
      found.push({ tone: 'success', text: `${m.name} added`, machineId: m.id });
      continue;
    }
    if (p.status !== m.status && (m.status === 'online' || p.status === 'online')) {
      found.push(
        m.status === 'online'
          ? { tone: 'success', text: `${m.name} is online`, machineId: m.id }
          : { tone: m.status === 'offline' || m.status === 'connecting' ? 'neutral' : 'danger', text: `${m.name}: ${MACHINE_LABEL[m.status].toLowerCase()}`, detail: m.error, machineId: m.id },
      );
    }
    // Session lists are only compared while the machine is reachable on both sides.
    if (m.status !== 'online' || p.status !== 'online') continue;
    const prevSessions = new Map(p.sessions.map((s) => [s.id, s]));
    for (const s of m.sessions) {
      const q = prevSessions.get(s.id);
      const ref = { machineId: m.id, sessionId: s.id };
      // An archived session only reports being archived; what its program does then is not news.
      if (isArchived(s)) {
        if (q && !isArchived(q)) found.push({ tone: 'neutral', text: `${s.name} archived`, detail: m.name });
        continue;
      }
      if (q && isArchived(q)) found.push({ tone: 'success', text: `${s.name} restored`, detail: m.name, ref });
      if (!q) found.push({ tone: 'success', text: `${s.name} started`, detail: `${s.agentName} on ${m.name}`, ref });
      else if (q.status !== 'exited' && s.status === 'exited') found.push({ tone: 'neutral', text: `${s.name} stopped`, detail: exitLabel(s), ref });
      else if (q.status === 'exited' && s.status !== 'exited') found.push({ tone: 'success', text: `${s.name} restarted`, detail: m.name, ref });
      if (q && s.resumeFailedAt && s.resumeFailedAt !== q.resumeFailedAt) {
        found.push({ tone: 'warning', text: `${s.name}: conversation not found`, detail: `${s.agentName} no longer has it (deleted or moved): choose it from its list`, ref });
      }
      if (q && !q.attention && s.attention && s.status !== 'exited') found.push({ tone: 'warning', text: `${s.name} needs you`, detail: s.notice, ref });
    }
    for (const q of p.sessions) if (!m.sessions.some((s) => s.id === q.id)) found.push({ tone: 'neutral', text: `${q.name} deleted`, detail: m.name });
  }
  for (const p of prev) if (!next.some((m) => m.id === p.id)) found.push({ tone: 'neutral', text: `${p.name} removed from your machines` });
  if (found.length === 0) return;
  const at = Date.now();
  const items = found.map((f) => ({ ...f, id: ++activitySeq, at }));
  set((s) => ({ activity: [...items.reverse(), ...s.activity].slice(0, 60) }));
}

function afterMachinesChanged(): void {
  const { machines, settings } = get();
  let count = 0;
  const focused = focusedRef();
  for (const { machine, session } of allSessions(machines)) {
    const key = refKey({ machineId: machine.id, sessionId: session.id });
    const was = attentionSeen.get(key) ?? false;
    const now = session.attention && session.status !== 'exited';
    if (now) count++;
    attentionSeen.set(key, now);
    if (now && !was) {
      const ref = { machineId: machine.id, sessionId: session.id };
      if (sameRef(focused, ref)) continue;
      const title = `${session.name} needs your attention`;
      const text = session.notice ?? `${session.agentName} on ${machine.name}`;
      toast({ kind: 'attention', title, text, action: { label: 'Open', run: () => openSession(ref) } }, 12_000);
      if (settings.notifications && (document.hidden || !document.hasFocus())) void notify(title, text, () => openSession(ref));
    }
    // Resume found the conversation gone and opened the agent's list instead: say why (the new
    // console clears the screen on Windows, so the agent's own message does not stay visible).
    // A failure from before this window opened is not news.
    const failedAt = session.resumeFailedAt;
    const known = resumeFailSeen.has(key);
    const last = resumeFailSeen.get(key);
    resumeFailSeen.set(key, failedAt);
    if (known && failedAt && failedAt !== last) {
      toast(
        {
          kind: 'info',
          title: `${session.name}: conversation not found`,
          text: `${session.agentName} no longer has it (deleted or moved), so its list of conversations for this folder is open: choose one there.`,
        },
        12_000,
      );
    }
  }
  setAttention(count);
  pruneWorkspace();
}

/** Panes that point to sessions that no longer exist, or were archived, become empty. */
function pruneWorkspace(): void {
  const { tabs, machines, selected } = get();
  const known = (ref: SessionRef) => {
    const m = machineById(ref.machineId, machines);
    if (!m) return false;
    if (m.status !== 'online') return true; // unknown yet; keep
    return m.sessions.some((s) => s.id === ref.sessionId && !isArchived(s));
  };
  let changed = false;
  const next = tabs.map((t) => {
    let root = t.root;
    for (const leaf of leaves(t.root)) {
      if (leaf.ref && !known(leaf.ref)) {
        root = mapLeaf(root, leaf.id, (l) => ({ ...l, ref: undefined }));
        changed = true;
      } else if (leaf.preview && !machineById(leaf.preview.machineId, machines)) {
        root = mapLeaf(root, leaf.id, (l) => ({ ...l, preview: undefined }));
        changed = true;
      }
    }
    return root === t.root ? t : { ...t, root };
  });
  if (changed) set({ tabs: next });
  if (selected && !known(selected)) set({ selected: undefined });
}

// ------------------------------------------------------------------ navigation

export function setPage(page: Page): void {
  set({ page });
  if (location.hash !== `#/${page}`) history.replaceState(null, '', `#/${page}`);
}

window.addEventListener('hashchange', () => set({ page: pageFromHash() }));

export function selectSession(ref: SessionRef | undefined): void {
  set({ selected: ref });
}

// ------------------------------------------------------------------ workspace

export function openSession(ref: SessionRef, opts: { newTab?: boolean; split?: 'row' | 'column' } = {}): void {
  const state = get();
  setPage('sessions');
  const found = locate(state.tabs, ref);
  if (found && !opts.split) {
    // Another pane of that tab may be maximized, which hides this one: that ends here.
    set({
      activeTabId: found.tab.id,
      tabs: state.tabs.map((t) => (t.id === found.tab.id ? { ...t, activePaneId: found.pane.id, maximizedPaneId: t.maximizedPaneId === found.pane.id ? t.maximizedPaneId : undefined } : t)),
    });
    focusSoon(ref);
    return;
  }
  const tab = activeTab(state);
  if (tab && opts.split) {
    const pane = newPane(ref);
    const tabs = state.tabs.map((t) => (t.id === tab.id ? { ...t, root: splitLeaf(t.root, t.activePaneId, opts.split!, pane), activePaneId: pane.id, maximizedPaneId: undefined } : t));
    set({ tabs: found ? clearRef(tabs, ref, pane.id) : tabs });
  } else if (tab && !opts.newTab && isEmptyPane(findLeaf(tab.root, tab.activePaneId))) {
    set({ tabs: state.tabs.map((t) => (t.id === tab.id ? { ...t, root: mapLeaf(t.root, t.activePaneId, (l) => ({ ...l, ref, preview: undefined })) } : t)) });
  } else {
    const created = newTab(ref);
    set({ tabs: [...state.tabs, created], activeTabId: created.id });
  }
  focusSoon(ref);
}

function clearRef(tabs: Tab[], ref: SessionRef, exceptPane: string): Tab[] {
  return tabs.map((t) => {
    let root = t.root;
    for (const l of leaves(t.root)) if (l.id !== exceptPane && sameRef(l.ref, ref)) root = mapLeaf(root, l.id, (x) => ({ ...x, ref: undefined }));
    return root === t.root ? t : { ...t, root };
  });
}

function focusSoon(ref: SessionRef): void {
  setTimeout(() => existingController(ref)?.activate(), 60);
}

/** After the layout changed: the keyboard goes to the active pane (its terminal, or its picker). */
export function focusActivePaneSoon(): void {
  const tab = activeTab();
  if (!tab || get().page !== 'sessions') return;
  const ref = findLeaf(tab.root, tab.activePaneId)?.ref;
  if (ref) {
    focusSoon(ref);
    return;
  }
  const paneId = tab.activePaneId;
  setTimeout(() => document.querySelector<HTMLElement>(`[data-pane-id="${paneId}"] .pane-picker .btn.primary`)?.focus(), 60);
}

export function placeInPane(tabId: string, paneId: string, ref: SessionRef): void {
  set((s) => ({
    tabs: clearRef(s.tabs, ref, paneId).map((t) => (t.id === tabId ? { ...t, root: mapLeaf(t.root, paneId, (l) => ({ ...l, ref, preview: undefined })), activePaneId: paneId } : t)),
  }));
  focusSoon(ref);
}

function isEmptyPane(leaf: { ref?: SessionRef; preview?: PreviewRef } | undefined): boolean {
  return !!leaf && !leaf.ref && !leaf.preview;
}

// ------------------------------------------------------------------ file previews

export interface PreviewEntry {
  info?: PreviewInfo;
  error?: { title: string; text?: string; code?: string };
  loading: boolean;
  at: number;
  /** Bumped to reload the page (the same file opened again, or Reload). */
  reload: number;
}

/** What each shown file resolved to (address, kind); not saved: a pane asks again when it opens. */
export const usePreviews = create<{ entries: Record<string, PreviewEntry> }>(() => ({ entries: {} }));

/** The address of a preview answers while it is renewed; the pane renews it this often. */
export const PREVIEW_RENEW_MS = 60 * 60_000;

function setPreviewEntry(key: string, entry: PreviewEntry): void {
  usePreviews.setState((s) => ({ entries: { ...s.entries, [key]: entry } }));
}

function previewError(err: unknown, machineName: string, candidate?: string): NonNullable<PreviewEntry['error']> {
  if (err instanceof ApiError) {
    if (err.code === 'file-not-found') return { title: `No such file on ${machineName}`, text: candidate, code: err.code };
    if (err.code === 'file-permission') return { title: `${machineName} did not allow reading this file`, text: err.message, code: err.code };
    if (err.code === 'host-too-old' || err.code === 'previews-unavailable') return { title: err.message, code: err.code };
    return { title: 'Could not show the file', text: err.message, code: err.code };
  }
  return { title: 'Could not show the file', text: String(err) };
}

/** Ask the machine for the file again (its address stays the same for its folder). */
export async function loadPreview(p: Pick<PreviewRef, 'machineId' | 'path'>, opts: { force?: boolean; reload?: boolean } = {}): Promise<void> {
  const key = previewKey(p);
  const cur = usePreviews.getState().entries[key];
  if (cur?.loading) return;
  if (!opts.force && cur?.info && Date.now() - cur.at < PREVIEW_RENEW_MS) return;
  const reload = (cur?.reload ?? 0) + (opts.reload ? 1 : 0);
  setPreviewEntry(key, { info: cur?.info, loading: true, at: cur?.at ?? 0, reload: cur?.reload ?? 0 });
  const machine = machineById(p.machineId);
  try {
    const info = await api.preview(p.machineId, [p.path]);
    setPreviewEntry(key, { info, loading: false, at: Date.now(), reload });
  } catch (err) {
    setPreviewEntry(key, { info: cur?.info, error: previewError(err, machine?.name ?? 'The machine', p.path), loading: false, at: Date.now(), reload });
  }
}

/**
 * A file link was clicked in a session (or a file is to be shown): find the file on its machine
 * and show it next to that session, in the session's own preview pane when it has one.
 */
export async function openPreview(machineId: string, candidates: string[], from?: SessionRef): Promise<void> {
  const machine = machineById(machineId);
  if (!machine) return;
  if (machine.status !== 'online') {
    toast({ kind: 'info', title: `${machine.name} is not connected`, text: 'Its files can be shown once it is back.' });
    return;
  }
  if (machine.info && !machine.info.features?.includes('files')) {
    toast({ kind: 'info', title: `Update Asterism on ${machine.name}`, text: `Showing its files needs Asterism 0.7 or later there; it runs ${machine.info.appVersion}.` });
    return;
  }
  let info: PreviewInfo;
  try {
    info = await api.preview(machineId, candidates);
  } catch (err) {
    const e = previewError(err, machine.name, candidates[candidates.length - 1]);
    toast({ kind: 'error', title: e.title, text: e.text });
    return;
  }
  const key = previewKey(info);
  const cur = usePreviews.getState().entries[key];
  setPreviewEntry(key, { info, loading: false, at: Date.now(), reload: (cur?.reload ?? 0) + 1 });
  placePreview({ machineId, path: info.path, forSession: from });
}

function placePreview(preview: PreviewRef): void {
  const state = get();
  setPage('sessions');
  const key = previewKey(preview);
  // Already shown: bring its tab forward (the page reloads, as the file may have changed).
  for (const t of state.tabs) {
    const shown = leaves(t.root).find((l) => l.preview && previewKey(l.preview) === key);
    if (shown) {
      // Hidden behind a maximized pane of its tab: that ends, so the file is on screen.
      const hidden = t.maximizedPaneId !== undefined && t.maximizedPaneId !== shown.id;
      set(hidden ? { activeTabId: t.id, tabs: state.tabs.map((x) => (x.id === t.id ? { ...x, maximizedPaneId: undefined } : x)) } : { activeTabId: t.id });
      return;
    }
  }
  const from = preview.forSession ? locate(state.tabs, preview.forSession) : undefined;
  if (from) {
    // The keyboard stays in the terminal. Splitting moves its element, which drops the focus,
    // so give it back once the layout has rendered.
    const hadKeyboard = !!existingController(preview.forSession!)?.host.contains(document.activeElement);
    const own = leaves(from.tab.root).find((l) => l.preview?.forSession && sameRef(l.preview.forSession, preview.forSession));
    const root = own ? mapLeaf(from.tab.root, own.id, (l) => ({ ...l, preview })) : splitLeaf(from.tab.root, from.pane.id, 'row', newPreviewPane(preview));
    set({ tabs: state.tabs.map((t) => (t.id === from.tab.id ? { ...t, root, maximizedPaneId: undefined } : t)), activeTabId: from.tab.id });
    if (hadKeyboard) focusSoon(preview.forSession!);
    return;
  }
  const pane = newPreviewPane(preview);
  const created: Tab = { id: uid(), root: pane, activePaneId: pane.id };
  set({ tabs: [...state.tabs, created], activeTabId: created.id });
}

export function newEmptyTab(): void {
  const created = newTab();
  set((s) => ({ tabs: [...s.tabs, created], activeTabId: created.id }));
  setPage('sessions');
}

export function activateTab(id: string): void {
  set({ activeTabId: id });
  const tab = get().tabs.find((t) => t.id === id);
  const ref = tab ? findLeaf(tab.root, tab.activePaneId)?.ref : undefined;
  if (ref) focusSoon(ref);
}

export function cycleTab(delta: number): void {
  const { tabs, activeTabId } = get();
  if (tabs.length < 2) return;
  const idx = tabs.findIndex((t) => t.id === activeTabId);
  activateTab(tabs[(idx + delta + tabs.length) % tabs.length]!.id);
}

export function focusPane(tabId: string, paneId: string): void {
  const tab = get().tabs.find((t) => t.id === tabId);
  if (!tab || (tab.activePaneId === paneId && get().activeTabId === tabId)) return;
  set((s) => ({ activeTabId: tabId, tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, activePaneId: paneId } : t)) }));
}

export function splitActive(dir: 'row' | 'column'): void {
  const tab = activeTab();
  if (!tab) {
    newEmptyTab();
    return;
  }
  const pane = newPane();
  set((s) => ({
    tabs: s.tabs.map((t) => (t.id === tab.id ? { ...t, root: splitLeaf(t.root, t.activePaneId, dir, pane), activePaneId: pane.id, maximizedPaneId: undefined } : t)),
  }));
  focusActivePaneSoon();
}

export function splitPane(tabId: string, paneId: string, dir: 'row' | 'column'): void {
  focusPane(tabId, paneId);
  splitActive(dir);
}

export function closePane(tabId: string, paneId: string): void {
  const wasActive = get().activeTabId === tabId;
  set((s) => {
    const tab = s.tabs.find((t) => t.id === tabId);
    if (!tab) return {};
    const root = removeLeaf(tab.root, paneId);
    if (!root) {
      const tabs = s.tabs.filter((t) => t.id !== tabId);
      const idx = s.tabs.findIndex((t) => t.id === tabId);
      const nextActive = s.activeTabId === tabId ? tabs[Math.min(idx, tabs.length - 1)]?.id : s.activeTabId;
      return { tabs, activeTabId: nextActive };
    }
    const activePaneId = tab.activePaneId === paneId ? leaves(root)[0]!.id : tab.activePaneId;
    return { tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, root, activePaneId, maximizedPaneId: undefined } : t)) };
  });
  if (wasActive) focusActivePaneSoon();
}

export function closeActivePane(): void {
  const tab = activeTab();
  if (tab) closePane(tab.id, tab.activePaneId);
}

export function closeTab(tabId: string): void {
  const wasActive = get().activeTabId === tabId;
  set((s) => {
    const idx = s.tabs.findIndex((t) => t.id === tabId);
    const tabs = s.tabs.filter((t) => t.id !== tabId);
    return { tabs, activeTabId: s.activeTabId === tabId ? tabs[Math.min(idx, tabs.length - 1)]?.id : s.activeTabId };
  });
  if (wasActive) focusActivePaneSoon();
}

export function closeOtherTabs(tabId: string): void {
  set((s) => ({ tabs: s.tabs.filter((t) => t.id === tabId), activeTabId: tabId }));
  focusActivePaneSoon();
}

export function setSplitSizesIn(tabId: string, splitId: string, sizes: number[]): void {
  set((s) => ({ tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, root: setSplitSizes(t.root, splitId, sizes) } : t)) }));
}

export function toggleMaximize(tabId: string, paneId: string): void {
  set((s) => ({ tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, activePaneId: paneId, maximizedPaneId: t.maximizedPaneId ? undefined : paneId } : t)) }));
  // The pane moves on the page, which takes the keyboard away from its terminal (and the
  // button that was clicked is gone).
  if (get().activeTabId === tabId) focusActivePaneSoon();
}

export function hasNeighbor(dir: 'left' | 'right' | 'up' | 'down'): boolean {
  const tab = activeTab();
  return get().page === 'sessions' && !!tab && !tab.maximizedPaneId && !!neighbor(tab.root, tab.activePaneId, dir);
}

export function moveFocus(dir: 'left' | 'right' | 'up' | 'down'): void {
  const tab = activeTab();
  if (!tab) return;
  const target = neighbor(tab.root, tab.activePaneId, dir);
  if (!target) return;
  focusPane(tab.id, target);
  const ref = findLeaf(tab.root, target)?.ref;
  if (ref) focusSoon(ref);
}

// The layout (tabs, splits) is saved by the service so it survives reloads and is shared
// by the desktop app and the browser. Saves are debounced, and flushed when the page hides.
let saveTimer: number | undefined;

function saveWorkspaceNow(keepalive = false): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = undefined;
  const { tabs, activeTabId } = get();
  void fetch('/api/workspace', {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, tabs, activeTabId }),
    keepalive,
  }).catch(() => undefined);
}

useStore.subscribe((s, prev) => {
  // Loading the saved layout is not a change worth writing back.
  if (!s.workspaceLoaded || !prev.workspaceLoaded) return;
  if (s.tabs === prev.tabs && s.activeTabId === prev.activeTabId) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => saveWorkspaceNow(), 300);
});

const flushWorkspace = () => {
  if (saveTimer) saveWorkspaceNow(true);
};
window.addEventListener('pagehide', flushWorkspace);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushWorkspace();
});

export async function loadWorkspace(): Promise<void> {
  try {
    const data = sanitizeWorkspace(await api.getWorkspace());
    set({ tabs: data.tabs, activeTabId: data.activeTabId, workspaceLoaded: true });
  } catch {
    // Signed out, or the service is down. Nothing is saved before a successful load (an empty
    // layout must not overwrite the stored one); try again once the service answers.
    const unsubscribe = useStore.subscribe((s) => {
      if (s.connection !== 'online') return;
      unsubscribe();
      void loadWorkspace();
    });
  }
}

// ------------------------------------------------------------------ dialogs

export function showDialog(dialog: Dialog): void {
  set({ dialog });
}

export function closeDialog(): void {
  set({ dialog: undefined });
}

export function confirmAction(opts: Omit<Extract<Dialog, { kind: 'confirm' }>, 'kind'>): void {
  showDialog({ kind: 'confirm', ...opts });
}

// ------------------------------------------------------------------ settings

export function updateSettings(patch: Partial<Settings>): void {
  const settings = { ...get().settings, ...patch };
  if (patch.fontSize !== undefined) settings.fontSize = clampFont(patch.fontSize);
  saveSettings(settings);
  set({ settings });
}

export function zoomTerminal(delta: number): void {
  updateSettings({ fontSize: get().settings.fontSize + delta });
}

// ------------------------------------------------------------------ session & machine actions

export async function createSession(machineId: string, req: CreateSessionRequest, open: boolean, target?: NewSessionTarget): Promise<SessionInfo> {
  const info = await api.createSession(machineId, req);
  const ref = { machineId, sessionId: info.id };
  learnSession(machineId, info);
  rememberFolder(machineId, req.cwd);
  if (open) {
    if (target?.kind === 'pane') {
      setPage('sessions');
      placeInPane(target.tabId, target.paneId, ref);
    } else {
      openSession(ref, { newTab: target?.kind === 'tab' });
    }
  } else {
    toast({ kind: 'success', title: `${info.name} is running`, text: 'It keeps running in the background.', action: { label: 'Open', run: () => openSession(ref) } });
  }
  return info;
}

/**
 * A session this window has just made is known here at once. The service tells of it a moment
 * later (it gathers a machine's changes for 40 ms), and news of another machine that came first
 * would find a pane showing a session nobody had heard of, and empty it.
 */
function learnSession(machineId: string, info: SessionInfo): void {
  const before = get().machines;
  if (sessionByRef({ machineId, sessionId: info.id }, before)) return;
  set({ machines: before.map((m) => (m.id === machineId ? { ...m, sessions: [...m.sessions, info] } : m)) });
  if (baselineSeen) recordActivity(before, get().machines);
  afterMachinesChanged();
}

/** Launch a stopped session again: `resume` its conversation, start a `new` one, or (shells) restart. */
export async function restartSession(ref: SessionRef, mode?: 'resume' | 'new'): Promise<void> {
  try {
    await api.restartSession(ref.machineId, ref.sessionId, mode);
    existingController(ref)?.activate();
  } catch (err) {
    errorToast(mode === 'resume' ? 'Could not resume the session' : mode === 'new' ? 'Could not start a new conversation' : 'Could not restart the session', err);
  }
}

export function terminateSession(ref: SessionRef): void {
  const s = sessionByRef(ref);
  confirmAction({
    title: `Stop ${s?.name ?? 'this session'}?`,
    text: `This ends ${s?.agentName ?? 'the program'} and everything it started, like closing its terminal window. The session stays in the list so you can read it or restart it.`,
    confirmLabel: 'Stop session',
    danger: true,
    onConfirm: async () => {
      try {
        await api.terminateSession(ref.machineId, ref.sessionId);
      } catch (err) {
        errorToast('Could not stop the session', err);
      }
    },
  });
}

/**
 * Archive a session: no question, unless it is working (archiving stops its program). The
 * machine checks again, so an agent that started working after the click still asks.
 */
export function archiveSession(ref: SessionRef): void {
  const s = sessionByRef(ref);
  if (s && isWorking(s)) confirmArchive(ref);
  else void doArchive(ref, false);
}

function confirmArchive(ref: SessionRef): void {
  const s = sessionByRef(ref);
  confirmAction({
    title: `Archive ${s?.name ?? 'this session'}?`,
    text: `${s?.agentName ?? 'The program'} is working. Archiving stops it now, as Stop does. You can restore the session later from Archive, stopped.`,
    confirmLabel: 'Stop and archive',
    danger: true,
    onConfirm: () => doArchive(ref, true),
  });
}

async function doArchive(ref: SessionRef, force: boolean): Promise<void> {
  const s = sessionByRef(ref);
  const running = !!s && s.status !== 'exited';
  const places = panesShowing(ref);
  try {
    const info = await api.archiveSession(ref.machineId, ref.sessionId, force);
    markArchived(ref, info.archivedAt ?? Date.now());
  } catch (err) {
    if (!force && err instanceof ApiError && err.code === 'session-working') return confirmArchive(ref);
    return errorToast('Could not archive the session', err);
  }
  toast({
    kind: 'success',
    title: `${s?.name ?? 'The session'} archived`,
    text: running ? 'Its program was stopped. You can restore it from the Archive page.' : 'You can restore it from the Archive page.',
    action: { label: 'Undo', run: () => void undoArchive([{ ref, places }]) },
  });
}

/** Archive every stopped session of the list (no question: none of them is working). */
export async function archiveStopped(items: SessionItem[]): Promise<void> {
  const targets = stoppedArchivable(items).map(({ machine, session }) => {
    const ref = { machineId: machine.id, sessionId: session.id };
    return { ref, name: session.name, places: panesShowing(ref) };
  });
  if (targets.length === 0) return;
  const results = await Promise.allSettled(targets.map(({ ref }) => api.archiveSession(ref.machineId, ref.sessionId, false)));
  const done = targets.filter((_, i) => results[i]!.status === 'fulfilled');
  for (const t of done) markArchived(t.ref, Date.now());
  const failed = targets.length - done.length;
  toast({
    kind: failed ? 'error' : 'success',
    title: done.length === 1 ? `${done[0]!.name} archived` : `${done.length} sessions archived`,
    text: failed ? `${failed} could not be archived; try again when their machine is reachable.` : 'You can restore them from the Archive page.',
    action: done.length ? { label: 'Undo', run: () => void undoArchive(done) } : undefined,
  });
}

type PanePlace = { tabId: string; paneId: string };

function panesShowing(ref: SessionRef): PanePlace[] {
  return get().tabs.flatMap((t) => leaves(t.root).flatMap((l) => (sameRef(l.ref, ref) ? [{ tabId: t.id, paneId: l.id }] : [])));
}

/** Undo: restore, and put each session back in the panes it was in, if they are still empty. */
async function undoArchive(list: { ref: SessionRef; places: PanePlace[] }[]): Promise<void> {
  const ok = await Promise.all(list.map(({ ref }) => restoreSession(ref, false)));
  set((s) => ({
    tabs: s.tabs.map((t) => {
      let root = t.root;
      list.forEach(({ ref, places }, i) => {
        if (!ok[i] || locate(s.tabs, ref)) return;
        for (const p of places) if (p.tabId === t.id && findLeaf(root, p.paneId) && !findLeaf(root, p.paneId)!.ref) root = mapLeaf(root, p.paneId, (l) => ({ ...l, ref }));
      });
      return root === t.root ? t : { ...t, root };
    }),
  }));
}

/**
 * Apply an archive or restore the machine just confirmed, before its event arrives: the list
 * changes at once, and a pane can be refilled without the next event emptying it again.
 */
function markArchived(ref: SessionRef, archivedAt: number | undefined): void {
  const before = get().machines;
  const key = refKey(ref);
  expectedArchive.set(key, { ref, archivedAt, until: Date.now() + EXPECT_MS });
  setTimeout(() => settleExpected(key), EXPECT_MS + 50);
  set((s) => ({
    machines: s.machines.map((m) =>
      m.id !== ref.machineId ? m : { ...m, sessions: m.sessions.map((x) => (x.id === ref.sessionId ? { ...x, archivedAt } : x)) },
    ),
  }));
  if (baselineSeen) recordActivity(before, get().machines);
  afterMachinesChanged();
}

/** The stopped sessions of a list that can be archived now (online, on a machine that supports it). */
export function stoppedArchivable(items: SessionItem[]): SessionItem[] {
  return items.filter(({ machine, session }) => session.status === 'exited' && !isArchived(session) && canArchive(machine));
}

export async function restoreSession(ref: SessionRef, announce = true): Promise<boolean> {
  try {
    const info = await api.restoreSession(ref.machineId, ref.sessionId);
    markArchived(ref, undefined);
    if (announce) toast({ kind: 'success', title: `${info.name} restored`, text: 'It is back in the list, stopped.', action: { label: 'Open', run: () => openSession(ref) } }, 5_000);
    return true;
  } catch (err) {
    errorToast('Could not restore the session', err);
    return false;
  }
}

/** Delete for good: always asks, and says so when it stops a program that is still working. */
export function deleteSession(ref: SessionRef): void {
  const s = sessionByRef(ref);
  const agent = s?.agentName ?? 'the program';
  const running = !!s && s.status !== 'exited';
  const keep = s && isArchived(s) ? '' : ' To keep it, archive it instead.';
  const text = s && isWorking(s)
    ? `${s.agentName} is working. Deleting stops it now and removes the session and its screen for good. This can't be undone.`
    : running
      ? `This stops ${agent} and removes the session and its screen for good. This can't be undone.${keep}`
      : `The session and its screen are removed for good. This can't be undone.${keep}`;
  confirmAction({
    title: `Delete ${s?.name ?? 'this session'}?`,
    text,
    confirmLabel: running ? 'Stop and delete' : 'Delete',
    danger: true,
    onConfirm: async () => {
      try {
        await api.deleteSession(ref.machineId, ref.sessionId);
      } catch (err) {
        errorToast('Could not delete the session', err);
      }
    },
  });
}

/** Delete every archived session on the machines that can be reached now; one question for all. */
export function deleteAllArchived(): void {
  const all = archivedSessions(get().machines);
  const reachable = all.filter(({ machine }) => machine.status === 'online');
  const skipped = all.length - reachable.length;
  if (reachable.length === 0) return;
  confirmAction({
    title: reachable.length === 1 ? 'Delete 1 archived session?' : `Delete ${reachable.length} archived sessions?`,
    text: `They are removed for good, with their screens. This can't be undone.${skipped ? ` ${skipped} on machines that cannot be reached now stay archived.` : ''}`,
    confirmLabel: reachable.length === 1 ? 'Delete' : `Delete ${reachable.length}`,
    danger: true,
    onConfirm: async () => {
      const results = await Promise.allSettled(reachable.map(({ machine, session }) => api.deleteSession(machine.id, session.id)));
      const failed = results.filter((r) => r.status === 'rejected').length;
      if (failed) toast({ kind: 'error', title: failed === 1 ? '1 archived session was not deleted' : `${failed} archived sessions were not deleted`, text: 'Their machine did not answer; try again later.' }, 9_000);
    },
  });
}

export async function renameSession(ref: SessionRef, name: string, group?: string): Promise<void> {
  await api.updateSession(ref.machineId, ref.sessionId, group === undefined ? { name } : { name, group });
}

export async function exportTranscript(ref: SessionRef): Promise<void> {
  try {
    const text = await api.transcript(ref.machineId, ref.sessionId);
    const s = sessionByRef(ref);
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(s?.name ?? 'session').replace(/[^\w.-]+/g, '_')}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5_000);
  } catch (err) {
    errorToast('Could not export the transcript', err);
  }
}

export async function copySessionPath(ref: SessionRef): Promise<void> {
  const s = sessionByRef(ref);
  if (s) {
    await copyText(s.cwd);
    toast({ kind: 'success', title: 'Folder path copied' }, 2_500);
  }
}

export function removeMachine(machine: MachineView): void {
  confirmAction({
    title: `Remove ${machine.name}?`,
    text: 'This computer stops managing it. Sessions running there keep running; add the machine again to see them.',
    confirmLabel: 'Remove machine',
    danger: true,
    onConfirm: async () => {
      try {
        await api.removeMachine(machine.id);
        closeDialog();
      } catch (err) {
        errorToast('Could not remove the machine', err);
      }
    },
  });
}

export async function reconnectMachine(id: string): Promise<void> {
  try {
    await api.reconnectMachine(id);
  } catch (err) {
    errorToast('Could not reconnect', err);
  }
}

// ------------------------------------------------------------------ recent folders

const RECENT_KEY = 'asterism.recentFolders.v1';

/**
 * The folders used last on each machine, as this browser kept them. Only lists of text count:
 * anything else found under the key (an older shape, an edit by hand) is nothing, because the
 * New session dialog draws what this returns and a value of another kind would end the page.
 */
function readRecentFolders(): Record<string, string[]> {
  try {
    const all: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '{}');
    if (!all || typeof all !== 'object' || Array.isArray(all)) return {};
    return Object.fromEntries(
      Object.entries(all)
        .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
        .map(([machineId, folders]) => [machineId, folders.filter((p): p is string => typeof p === 'string' && p !== '')]),
    );
  } catch {
    return {};
  }
}

export function recentFolders(machineId: string): string[] {
  return readRecentFolders()[machineId] ?? [];
}

// The New session dialog starts with the agent and machine used last time, and with
// "Advanced options" open or closed as it was left.
const NEW_SESSION_KEY = 'asterism.newSession.v1';

export interface NewSessionPrefs {
  agentId?: string;
  machineId?: string;
  advanced?: boolean;
}

export function newSessionPrefs(): NewSessionPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(NEW_SESSION_KEY) ?? '{}') as NewSessionPrefs;
    return {
      agentId: typeof raw.agentId === 'string' ? raw.agentId : undefined,
      machineId: typeof raw.machineId === 'string' ? raw.machineId : undefined,
      advanced: raw.advanced === true,
    };
  } catch {
    return {};
  }
}

export function saveNewSessionPrefs(patch: NewSessionPrefs): void {
  try {
    localStorage.setItem(NEW_SESSION_KEY, JSON.stringify({ ...newSessionPrefs(), ...patch }));
  } catch {
    // storage full or disabled
  }
}

function rememberFolder(machineId: string, cwd: string): void {
  try {
    const all = readRecentFolders();
    all[machineId] = [cwd, ...(all[machineId] ?? []).filter((p) => p.toLowerCase() !== cwd.toLowerCase())].slice(0, 8);
    localStorage.setItem(RECENT_KEY, JSON.stringify(all));
  } catch {
    // storage full or disabled
  }
}
