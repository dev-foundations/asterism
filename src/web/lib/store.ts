import { create } from 'zustand';
import type { CreateSessionRequest, HubEvent, MachineView, SessionInfo } from '../../shared/protocol.ts';
import { api, type HubConnection } from './api.ts';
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
  newTab,
  refKey,
  removeLeaf,
  sameRef,
  sanitizeWorkspace,
  setSplitSizes,
  splitLeaf,
  type SessionRef,
  type Tab,
} from './workspace.ts';

export type Page = 'dashboard' | 'sessions' | 'machines' | 'projects' | 'settings';
const PAGES: Page[] = ['dashboard', 'sessions', 'machines', 'projects', 'settings'];

export const PAGE_LABEL: Record<Page, string> = {
  dashboard: 'Dashboard',
  sessions: 'Sessions',
  machines: 'Machines',
  projects: 'Projects',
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
  | { kind: 'rename'; ref: SessionRef }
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
}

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

export function allSessions(machines: MachineView[]): { machine: MachineView; session: SessionInfo }[] {
  return machines.flatMap((machine) => machine.sessions.map((session) => ({ machine, session })));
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
let baselineSeen = false;
let activitySeq = 0;

export function applyHubEvent(e: HubEvent): void {
  const before = get().machines;
  const diffable = baselineSeen;
  if (e.type === 'state') baselineSeen = true;
  if (e.type === 'state') {
    set({ machines: e.state.machines, localMachineId: e.state.localMachineId });
  } else if (e.type === 'machine') {
    // A machine the list did not have: added here, or joined from that machine.
    if (!get().machines.some((m) => m.id === e.machine.id)) {
      toast({ kind: 'success', title: `${e.machine.name} added`, text: 'It is managed from this computer now.' });
    }
    set((s) => {
      const idx = s.machines.findIndex((m) => m.id === e.machine.id);
      const machines = [...s.machines];
      if (idx >= 0) machines[idx] = e.machine;
      else machines.push(e.machine);
      return { machines };
    });
  } else if (e.type === 'machine-removed') {
    set((s) => ({ machines: s.machines.filter((m) => m.id !== e.id) }));
  }
  // The first full state is the starting point, not news.
  if (diffable) recordActivity(before, get().machines);
  afterMachinesChanged();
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
      if (!q) found.push({ tone: 'success', text: `${s.name} started`, detail: `${s.agentName} on ${m.name}`, ref });
      else if (q.status !== 'exited' && s.status === 'exited') found.push({ tone: 'neutral', text: `${s.name} stopped`, detail: exitLabel(s), ref });
      else if (q.status === 'exited' && s.status !== 'exited') found.push({ tone: 'success', text: `${s.name} restarted`, detail: m.name, ref });
      if (q && !q.attention && s.attention && s.status !== 'exited') found.push({ tone: 'warning', text: `${s.name} needs you`, detail: s.notice, ref });
    }
    for (const q of p.sessions) if (!m.sessions.some((s) => s.id === q.id)) found.push({ tone: 'neutral', text: `${q.name} removed`, detail: m.name });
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
  }
  setAttention(count);
  pruneWorkspace();
}

/** Panes that point to sessions that no longer exist become empty. */
function pruneWorkspace(): void {
  const { tabs, machines, selected } = get();
  const known = (ref: SessionRef) => {
    const m = machineById(ref.machineId, machines);
    if (!m) return false;
    if (m.status !== 'online') return true; // unknown yet; keep
    return m.sessions.some((s) => s.id === ref.sessionId);
  };
  let changed = false;
  const next = tabs.map((t) => {
    let root = t.root;
    for (const leaf of leaves(t.root)) {
      if (leaf.ref && !known(leaf.ref)) {
        root = mapLeaf(root, leaf.id, (l) => ({ ...l, ref: undefined }));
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
    set({ activeTabId: found.tab.id, tabs: state.tabs.map((t) => (t.id === found.tab.id ? { ...t, activePaneId: found.pane.id } : t)) });
    focusSoon(ref);
    return;
  }
  const tab = activeTab(state);
  if (tab && opts.split) {
    const pane = newPane(ref);
    const tabs = state.tabs.map((t) => (t.id === tab.id ? { ...t, root: splitLeaf(t.root, t.activePaneId, opts.split!, pane), activePaneId: pane.id, maximizedPaneId: undefined } : t));
    set({ tabs: found ? clearRef(tabs, ref, pane.id) : tabs });
  } else if (tab && !opts.newTab && !findLeaf(tab.root, tab.activePaneId)?.ref) {
    set({ tabs: state.tabs.map((t) => (t.id === tab.id ? { ...t, root: mapLeaf(t.root, t.activePaneId, (l) => ({ ...l, ref })) } : t)) });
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
    tabs: clearRef(s.tabs, ref, paneId).map((t) => (t.id === tabId ? { ...t, root: mapLeaf(t.root, paneId, (l) => ({ ...l, ref })), activePaneId: paneId } : t)),
  }));
  focusSoon(ref);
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

export async function restartSession(ref: SessionRef): Promise<void> {
  try {
    await api.restartSession(ref.machineId, ref.sessionId);
    existingController(ref)?.activate();
  } catch (err) {
    errorToast('Could not restart the session', err);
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

export function removeSession(ref: SessionRef): void {
  const s = sessionByRef(ref);
  const running = s?.status !== 'exited';
  confirmAction({
    title: `Remove ${s?.name ?? 'this session'}?`,
    text: running ? 'The program is still running. Removing ends it and deletes the session from the list.' : 'The session and its scrollback are removed from the list.',
    confirmLabel: running ? 'Stop and remove' : 'Remove',
    danger: true,
    onConfirm: async () => {
      try {
        await api.removeSession(ref.machineId, ref.sessionId);
      } catch (err) {
        errorToast('Could not remove the session', err);
      }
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

export function recentFolders(machineId: string): string[] {
  try {
    const all = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '{}') as Record<string, string[]>;
    return all[machineId] ?? [];
  } catch {
    return [];
  }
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
    const all = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '{}') as Record<string, string[]>;
    all[machineId] = [cwd, ...(all[machineId] ?? []).filter((p) => p.toLowerCase() !== cwd.toLowerCase())].slice(0, 8);
    localStorage.setItem(RECENT_KEY, JSON.stringify(all));
  } catch {
    // storage full or disabled
  }
}
