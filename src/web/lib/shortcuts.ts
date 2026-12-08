// App-level shortcuts. Everything else goes to the terminal untouched, so the agents'
// own shortcuts (Ctrl+C, Ctrl+D, Ctrl+R, Ctrl+T, Ctrl+W, Esc, Shift+Tab, Alt+V, ...) work.
// Only combinations the CLIs do not use are taken, mirroring Windows Terminal.

export type ShortcutAction =
  | 'new-session'
  | 'close-pane'
  | 'next-tab'
  | 'prev-tab'
  | 'split-right'
  | 'split-down'
  | 'toggle-sessions-panel'
  | 'focus-left'
  | 'focus-right'
  | 'focus-up'
  | 'focus-down'
  | `tab-${number}`;

export interface ShortcutContext {
  /** Alt+Arrow moves between panes only when there is a pane in that direction. */
  hasNeighbor(dir: 'left' | 'right' | 'up' | 'down'): boolean;
}

export function matchShortcut(ev: KeyboardEvent, ctx: ShortcutContext): ShortcutAction | undefined {
  const { ctrlKey: ctrl, shiftKey: shift, altKey: alt, metaKey: meta } = ev;
  if (meta) return undefined;
  if (ctrl && shift && !alt) {
    if (ev.code === 'KeyN' || ev.code === 'KeyT') return 'new-session';
    if (ev.code === 'KeyW') return 'close-pane';
    // Ctrl+B without Shift still reaches the CLI.
    if (ev.code === 'KeyB') return 'toggle-sessions-panel';
    if (ev.code === 'Tab') return 'prev-tab';
    const digit = /^Digit([1-9])$/.exec(ev.code);
    if (digit) return `tab-${Number(digit[1])}`;
  }
  if (ctrl && !shift && !alt && ev.code === 'Tab') return 'next-tab';
  if (alt && shift && !ctrl) {
    if (ev.code === 'Equal' || ev.code === 'NumpadAdd') return 'split-right';
    if (ev.code === 'Minus' || ev.code === 'NumpadSubtract') return 'split-down';
  }
  if (alt && !shift && !ctrl) {
    const dir = ({ ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' } as const)[ev.code as 'ArrowLeft'];
    if (dir && ctx.hasNeighbor(dir)) return `focus-${dir}`;
  }
  return undefined;
}

export const SHORTCUT_HELP: { keys: string; what: string }[] = [
  { keys: 'Ctrl+Shift+N, Ctrl+Shift+T', what: 'New session' },
  { keys: 'Ctrl+Shift+W', what: 'Close pane (the session keeps running)' },
  { keys: 'Ctrl+Shift+B', what: 'Show or hide the sessions panel' },
  { keys: 'Ctrl+Tab / Ctrl+Shift+Tab', what: 'Next / previous tab' },
  { keys: 'Ctrl+Shift+1…9', what: 'Go to tab' },
  { keys: 'Alt+Shift+= / Alt+Shift+-', what: 'Split right / down' },
  { keys: 'Alt+Arrow', what: 'Move between panes' },
  { keys: 'Ctrl+C with a selection, Ctrl+Shift+C', what: 'Copy' },
  { keys: 'Ctrl+V, Ctrl+Shift+V, right-click', what: 'Paste' },
  { keys: 'Ctrl+mouse wheel', what: 'Terminal font size' },
];
