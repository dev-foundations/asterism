import { Loader2, RefreshCw, Unplug } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { matchShortcut } from '../lib/shortcuts.ts';
import { focusPane, hasNeighbor, machineById, openPreview, toast, useStore, zoomTerminal } from '../lib/store.ts';
import { controllerFor, parking, type ControllerHooks } from '../lib/terminal.ts';
import { locate, refKey, type SessionRef } from '../lib/workspace.ts';

const hooks: ControllerHooks = {
  isAppShortcut: (ev) => !!matchShortcut(ev, { hasNeighbor }),
  onZoom: (delta) => zoomTerminal(delta),
  onFocus: (ref) => {
    const state = useStore.getState();
    if (state.page !== 'sessions') return;
    const found = locate(state.tabs, ref);
    if (found) focusPane(found.tab.id, found.pane.id);
  },
  onClipboardError: () => toast({ kind: 'info', title: 'Clipboard access was blocked', text: 'Paste with Ctrl+V instead.' }, 4_000),
  onFileLink: (ref, candidates) => void openPreview(ref.machineId, candidates, ref),
};

/** Hosts the live terminal of one session; the terminal itself outlives this component. */
export function TerminalView({ sessionRef, onActivate }: { sessionRef: SessionRef; onActivate?: () => void }) {
  const container = useRef<HTMLDivElement>(null);
  const key = refKey(sessionRef);
  const controller = useMemo(() => controllerFor(sessionRef, useStore.getState().settings, hooks), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const machine = useStore((s) => machineById(sessionRef.machineId, s.machines));

  useLayoutEffect(() => {
    const el = container.current;
    if (!el) return;
    controller.mount(el);
    return () => controller.unmount(parking());
  }, [controller]);

  const sizedElsewhere = snap.state === 'live' && snap.fitCols > 0 && (snap.cols !== snap.fitCols || snap.rows !== snap.fitRows);
  const machineDown = machine && machine.status !== 'online';

  return (
    <div
      className="pane-body"
      onMouseDown={() => {
        onActivate?.();
        // The view the person clicks becomes the one whose size the program uses.
        if (sizedElsewhere) controller.activate();
      }}
    >
      <div className="terminal-host" ref={container} />
      {snap.state === 'connecting' && (
        <div className="pane-overlay">
          <div className="card">
            <Loader2 size={22} className="spin" />
            <div>Connecting to the session…</div>
          </div>
        </div>
      )}
      {snap.state === 'reconnecting' && (
        <div className="pane-overlay">
          <div className="card">
            <Unplug size={22} color="var(--warning-text)" />
            <div>
              <strong>Connection lost</strong>
              <div className="muted">
                {machineDown
                  ? `${machine?.name} is ${machine?.status}. The session keeps running there; this view reconnects when the machine is back.`
                  : 'Reconnecting… The session keeps running; nothing is lost.'}
              </div>
            </div>
            <button className="btn small" onClick={() => controller.reconnect()}>
              <RefreshCw size={14} /> Retry now
            </button>
          </div>
        </div>
      )}
      {snap.state === 'gone' && (
        <div className="pane-overlay">
          <div className="card">
            <strong>This session no longer exists</strong>
            <div className="muted">It was deleted from {machine?.name ?? 'its machine'}.</div>
          </div>
        </div>
      )}
      {sizedElsewhere && (
        <button className="size-note" onClick={() => controller.activate()} title="Another window is using this session at a different size">
          {snap.cols}×{snap.rows} · fit to this view
        </button>
      )}
    </div>
  );
}
