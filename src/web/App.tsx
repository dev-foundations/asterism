import { KeyRound } from 'lucide-react';
import { useEffect } from 'react';
import { DialogHost } from './components/dialogs.tsx';
import { NavRail, StatusBar, Toasts, TopBar } from './components/Shell.tsx';
import { connectEvents } from './lib/api.ts';
import { isDesktop } from './lib/desktop.ts';
import { resolvedTheme } from './lib/settings.ts';
import { matchShortcut, type ShortcutAction } from './lib/shortcuts.ts';
import {
  activateTab,
  applyHubEvent,
  closeActivePane,
  cycleTab,
  hasNeighbor,
  loadWorkspace,
  moveFocus,
  showDialog,
  splitActive,
  useStore,
} from './lib/store.ts';
import { forEachController, openControllerCount, retainControllers } from './lib/terminal.ts';
import { leaves, refKey } from './lib/workspace.ts';
import { DashboardPage, MachinesPage, ProjectsPage, SessionsPage, SettingsPage } from './pages/Pages.tsx';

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

export function App() {
  const page = useStore((s) => s.page);
  const settings = useStore((s) => s.settings);
  const connection = useStore((s) => s.connection);

  useEffect(() => {
    const stop = connectEvents(applyHubEvent, (connection) => useStore.setState({ connection }));
    void loadWorkspace();
    return stop;
  }, []);

  // Theme.
  useEffect(() => {
    const apply = () => document.documentElement.setAttribute('data-theme', resolvedTheme(settings.theme));
    apply();
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [settings.theme]);

  // Terminal preferences reach every live terminal.
  useEffect(() => forEachController((c) => c.applySettings(settings)), [settings]);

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
          <h2 style={{ margin: 0 }}>Sign in to Agent Control Center</h2>
          <p className="muted" style={{ margin: 0 }}>
            This window is not signed in. Open the Agent Control Center desktop app, or run <code>acc open</code> in a terminal on this computer. Your sessions are still
            running.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className={`app ${settings.navCollapsed ? 'nav-collapsed' : ''}`}>
      <TopBar />
      <NavRail />
      <main className="main">
        {page === 'dashboard' && <DashboardPage />}
        {page === 'sessions' && <SessionsPage />}
        {page === 'machines' && <MachinesPage />}
        {page === 'projects' && <ProjectsPage />}
        {page === 'settings' && <SettingsPage />}
      </main>
      <StatusBar />
      <DialogHost />
      <Toasts />
    </div>
  );
}
