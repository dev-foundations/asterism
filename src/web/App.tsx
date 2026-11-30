import { KeyRound } from 'lucide-react';
import { useEffect } from 'react';
import { DialogHost } from './components/dialogs.tsx';
import { ActivityBar, ConnectionBanner, StatusBar, Toasts } from './components/Shell.tsx';
import { connectEvents } from './lib/api.ts';
import { isDesktop, setShellTheme, setWindowTitle } from './lib/desktop.ts';
import { isPanelShown, togglePanel } from './lib/layout.ts';
import { TERMINAL_THEMES, resolvedTheme } from './lib/settings.ts';
import { matchShortcut, type ShortcutAction } from './lib/shortcuts.ts';
import {
  activateTab,
  applyHubEvent,
  attentionCount,
  closeActivePane,
  cycleTab,
  hasNeighbor,
  loadWorkspace,
  moveFocus,
  setPage,
  showDialog,
  splitActive,
  useStore,
  windowLabel,
  type AppState,
} from './lib/store.ts';
import { forEachController, openControllerCount, retainControllers } from './lib/terminal.ts';
import { leaves, refKey } from './lib/workspace.ts';
import { ArchivePage, DashboardPage, MachinesPage, ProjectsPage, SessionsPage, SettingsPage } from './pages/Pages.tsx';

function runShortcut(action: ShortcutAction): void {
  switch (action) {
    case 'new-session':
      showDialog({ kind: 'new-session', target: { kind: 'tab' } });
      return;
    case 'close-pane':
      closeActivePane();
      return;
    case 'next-tab':
      cycleTab(1);
      return;
    case 'prev-tab':
      cycleTab(-1);
      return;
    case 'split-right':
      splitActive('row');
      return;
    case 'split-down':
      splitActive('column');
      return;
    case 'toggle-sessions-panel':
      // From another page, go to the workspace with the panel shown.
      if (useStore.getState().page !== 'sessions') {
        setPage('sessions');
        if (!isPanelShown('left')) togglePanel('left');
      } else togglePanel('left');
      return;
    case 'focus-left':
    case 'focus-right':
    case 'focus-up':
    case 'focus-down':
      moveFocus(action.slice(6) as 'left');
      return;
    default: {
      const n = Number(action.slice(4));
      const tab = useStore.getState().tabs[n - 1];
      if (tab) activateTab(tab.id);
    }
  }
}

/** Ready for use: the service answers and this computer's agents are known (tests wait for it). */
function isReady(s: AppState): boolean {
  const local = s.machines.find((m) => m.isLocal);
  return s.connection === 'online' && local?.status === 'online' && !!local.info;
}

export function App() {
  const page = useStore((s) => s.page);
  const settings = useStore((s) => s.settings);
  const connection = useStore((s) => s.connection);
  const ready = useStore(isReady);

  useEffect(() => {
    const stop = connectEvents(applyHubEvent, (connection) => useStore.setState({ connection }));
    void loadWorkspace();
    return stop;
  }, []);

  // Theme (public/theme.js applied it before the first paint; this keeps it current).
  useEffect(() => {
    const apply = () => {
      const resolved = resolvedTheme(settings.theme);
      document.documentElement.setAttribute('data-theme', resolved);
      setShellTheme(settings.theme, resolved);
    };
    apply();
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [settings.theme]);

  // The frame around each terminal takes the terminal's own background, not the UI's.
  useEffect(() => {
    document.documentElement.style.setProperty('--term-bg', TERMINAL_THEMES[settings.terminalTheme].background ?? '#090c15');
    document.documentElement.setAttribute('data-terminal-theme', settings.terminalTheme);
  }, [settings.terminalTheme]);

  // Terminal preferences reach every live terminal.
  useEffect(() => forEachController((c) => c.applySettings(settings)), [settings]);

  // Window title: the focused session (or page) and how many sessions need you.
  useEffect(() => {
    const update = (s: AppState) => setWindowTitle(windowLabel(s), attentionCount(s.machines));
    update(useStore.getState());
    return useStore.subscribe(update);
  }, []);

  // Only keep terminals that are shown somewhere (any tab, or the dashboard preview).
  useEffect(
    () =>
      useStore.subscribe((s, prev) => {
        if (s.tabs === prev.tabs && s.selected === prev.selected) return;
        const keep = new Set<string>();
        for (const t of s.tabs) for (const l of leaves(t.root)) if (l.ref) keep.add(refKey(l.ref));
        if (s.selected) keep.add(refKey(s.selected));
        retainControllers(keep);
      }),
    [],
  );

  // App shortcuts, before the terminal sees the key.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (useStore.getState().dialog) return;
      const action = matchShortcut(ev, { hasNeighbor });
      if (!action) return;
      ev.preventDefault();
      ev.stopPropagation();
      runShortcut(action);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // In a browser tab, Ctrl+W closes the tab: ask first (sessions keep running anyway).
  useEffect(() => {
    if (isDesktop) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (openControllerCount() > 0) e.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  if (connection === 'signed-out') {
    return (
      <div className="signed-out">
        <div className="card">
          <KeyRound size={28} color="var(--accent-text)" />
          <h2 style={{ margin: 0 }}>Sign in to Asterism</h2>
          <p className="muted" style={{ margin: 0 }}>
            This window is not signed in. Open the Asterism desktop app, or run <code>asterism open</code> in a terminal on this computer. Your sessions are still
            running.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="app" data-ready={ready ? 'true' : 'false'}>
      <ActivityBar />
      <main className="main">
        <ConnectionBanner />
        {page === 'dashboard' && <DashboardPage />}
        {page === 'sessions' && <SessionsPage />}
        {page === 'machines' && <MachinesPage />}
        {page === 'projects' && <ProjectsPage />}
        {page === 'archive' && <ArchivePage />}
        {page === 'settings' && <SettingsPage />}
      </main>
      <StatusBar />
      <DialogHost />
      <Toasts />
    </div>
  );
}
