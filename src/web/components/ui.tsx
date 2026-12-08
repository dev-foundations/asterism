import { Bot, EyeOff, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { hiddenFromOrchestrator, sessionKey, type MachineView, type SessionInfo } from '../../shared/protocol.ts';
import { MACHINE_LABEL, TONE_LABEL, TONE_PILL, sessionTone } from '../lib/format.ts';
import { markText, useStore } from '../lib/store.ts';

export function Modal({
  title,
  subtitle,
  icon,
  onClose,
  children,
  footer,
  size,
}: {
  title: string;
  subtitle?: string;
  icon?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'wide' | 'narrow' | 'compact';
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  // What had the focus before the dialog: read while rendering, because a field with
  // autoFocus takes the focus before the effect below runs.
  const [previous] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  // Take the focus (a dialog opened with a shortcut would otherwise leave it in the terminal
  // behind it) and give it back on close, unless that element has been hidden meanwhile.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) {
      (dialog.querySelector<HTMLElement>('.modal-body :is(input, select, textarea):not([disabled])') ?? dialog).focus();
    }
    return () => {
      // Only when nothing else took the focus meanwhile: a session opened from the dialog
      // focuses its own terminal, and that must win over the one that was focused before.
      const now = document.activeElement;
      if (now && now !== document.body) return;
      if (previous?.isConnected && previous.checkVisibility({ visibilityProperty: true })) previous.focus();
    };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        return;
      }
      // Keys must never reach a session behind the dialog: a stray "y" + Enter could answer a prompt.
      if (e.target instanceof Element && e.target.closest('.xterm')) {
        e.preventDefault();
        e.stopPropagation();
        dialogRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={dialogRef} tabIndex={-1} className={`modal ${size ?? ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-header">
          {icon}
          <div className="grow">
            <h2>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export interface MenuItem {
  label: string;
  icon?: ReactNode;
  hint?: string;
  /** Tooltip, e.g. why the item is disabled. */
  title?: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect?: () => void;
  separator?: boolean;
  section?: string;
}

/** A small popup menu anchored to a point (context menu) or below an element. */
export function Menu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ left: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)), top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) });
  }, [x, y]);
  useEffect(() => {
    const close = (e: Event) => {
      if (ref.current && e.target instanceof Node && ref.current.contains(e.target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('mousedown', close, true);
    window.addEventListener('blur', onClose);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', close, true);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [onClose]);
  return createPortal(
    <div className="menu" ref={ref} style={pos} role="menu">
      {items.map((item, i) =>
        item.separator ? (
          <div key={i} className="menu-sep" />
        ) : item.section ? (
          <div key={i} className="menu-label">
            {item.section}
          </div>
        ) : (
          <button
            key={i}
            className={`menu-item ${item.danger ? 'danger' : ''}`}
            disabled={item.disabled}
            title={item.title}
            role="menuitem"
            onClick={() => {
              onClose();
              item.onSelect?.();
            }}
          >
            {item.icon}
            <span>{item.label}</span>
            {item.hint && <span className="hint">{item.hint}</span>}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}

/**
 * Hook: render a Menu at the mouse position (context menu), under a button (`true` or
 * 'below'), or beside it ('right', for the icon bar).
 */
export function useMenu() {
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const open = (
    e: { clientX: number; clientY: number; currentTarget?: EventTarget | null; preventDefault?: () => void },
    items: MenuItem[],
    placement: boolean | 'below' | 'right' = false,
  ) => {
    e.preventDefault?.();
    if (placement && e.currentTarget instanceof HTMLElement) {
      const r = e.currentTarget.getBoundingClientRect();
      setMenu(placement === 'right' ? { x: r.right + 6, y: r.top, items } : { x: r.right - 210, y: r.bottom + 4, items });
    } else setMenu({ x: e.clientX, y: e.clientY, items });
  };
  const element = menu ? <Menu {...menu} onClose={() => setMenu(null)} /> : null;
  return { open, element };
}

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label?: string }) {
  return <button type="button" className={`toggle ${on ? 'on' : ''}`} role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)} />;
}

export function SessionPill({ session, machine, compact }: { session: SessionInfo; machine?: MachineView; compact?: boolean }) {
  const tone = sessionTone(session, machine);
  return (
    <span className={`pill ${TONE_PILL[tone]} ${compact ? 'compact' : ''}`}>
      <span className={`dot ${tone}`} />
      {TONE_LABEL[tone]}
    </span>
  );
}

export function SessionDot({ session, machine }: { session: SessionInfo; machine?: MachineView }) {
  const tone = sessionTone(session, machine);
  return <span className={`dot ${tone}`} title={TONE_LABEL[tone]} role="img" aria-label={TONE_LABEL[tone]} />;
}

/**
 * Beside a session's name: what the orchestrator did to it (started, stopped or archived it),
 * and that it is hidden from the orchestrator. Nothing at all for any other session.
 */
export function OrchestratorMarks({ machineId, session }: { machineId: string; session: SessionInfo }) {
  const view = useStore((s) => s.orchestrator);
  const did = markText(view.marks[sessionKey(machineId, session.id)]);
  const hidden = hiddenFromOrchestrator(view, machineId, session);
  if (!did && !hidden) return null;
  return (
    <span className="orch-marks">
      {did && (
        <span className="orch-mark" title={did} role="img" aria-label={did}>
          <Bot size={13} />
        </span>
      )}
      {hidden && (
        <span className="orch-mark" title="Hidden from the orchestrator" role="img" aria-label="Hidden from the orchestrator">
          <EyeOff size={13} />
        </span>
      )}
    </span>
  );
}

export function MachinePill({ machine }: { machine: MachineView }) {
  const cls = machine.status === 'online' ? 'success' : machine.status === 'connecting' ? 'warning' : machine.status === 'offline' ? '' : 'danger';
  return (
    <span className={`pill ${cls}`} title={machine.error}>
      <span className={`dot ${machine.status}`} />
      {MACHINE_LABEL[machine.status]}
    </span>
  );
}

/** Re-render every `ms` so relative times ("3 min ago") stay current. */
export function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

export function Empty({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-icon">{icon}</div>
      <h3>{title}</h3>
      {children}
    </div>
  );
}
