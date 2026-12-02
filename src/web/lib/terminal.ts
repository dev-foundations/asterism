import '@xterm/xterm/css/xterm.css';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebglAddon } from '@xterm/addon-webgl';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import type { AttachClientMessage, AttachServerMessage, SessionInfo } from '../../shared/protocol.ts';
import { attachPath, wsUrl } from './api.ts';
import { copyText, openExternal } from './desktop.ts';
import { fileLinkProvider } from './fileLinks.ts';
import { TERMINAL_THEMES, type Settings } from './settings.ts';
import { refKey, type SessionRef } from './workspace.ts';

export type LinkState = 'connecting' | 'live' | 'reconnecting' | 'gone';

export interface ViewSnapshot {
  state: LinkState;
  /** Size of the session (what the program sees). */
  cols: number;
  rows: number;
  /** Size this view would like. */
  fitCols: number;
  fitRows: number;
  session?: SessionInfo;
}

export interface ControllerHooks {
  /** Return true when the key is an app shortcut, so xterm must not consume it. */
  isAppShortcut(ev: KeyboardEvent): boolean;
  onZoom(delta: number): void;
  onFocus(ref: SessionRef): void;
  onClipboardError(): void;
  /** A file link or path was clicked: preview the first candidate that exists on the session's machine. */
  onFileLink(ref: SessionRef, candidates: string[]): void;
}

/**
 * One live terminal view of a session: an xterm.js instance plus the attach WebSocket.
 * It survives being moved between panes and pages, keeps receiving output while hidden,
 * and reconnects on its own; each reconnect starts from the daemon's exact screen copy.
 */
export class TerminalController {
  readonly ref: SessionRef;
  readonly key: string;
  readonly host: HTMLDivElement;
  readonly term: Terminal;
  private readonly fitAddon = new FitAddon();
  private readonly hooks: ControllerHooks;
  private webgl?: WebglAddon;
  private ws?: WebSocket;
  private opened = false;
  private disposed = false;
  private attempt = 0;
  private retryTimer?: number;
  private fitTimer?: number;
  private observer?: ResizeObserver;
  private snap: ViewSnapshot = { state: 'connecting', cols: 0, rows: 0, fitCols: 0, fitRows: 0 };
  private readonly listeners = new Set<() => void>();
  private desired?: { cols: number; rows: number };

  constructor(ref: SessionRef, settings: Settings, hooks: ControllerHooks) {
    this.ref = ref;
    this.key = refKey(ref);
    this.hooks = hooks;
    this.host = document.createElement('div');
    this.host.className = 'xterm-wrapper';
    this.term = new Terminal({
      allowProposedApi: true,
      fontFamily: settings.fontFamily,
      fontSize: settings.fontSize,
      lineHeight: 1.12,
      cursorBlink: settings.cursorBlink,
      scrollback: 5_000,
      theme: TERMINAL_THEMES[settings.terminalTheme],
      // Hyperlinks (OSC 8): web links open in the real browser, file links in a preview.
      linkHandler: { activate: (_ev, uri) => this.openLink(uri), allowNonHttpProtocols: true },
    });
    this.term.loadAddon(this.fitAddon);
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = '11';
    this.term.loadAddon(new WebLinksAddon((_ev, uri) => openExternal(uri)));
    this.term.registerLinkProvider(fileLinkProvider(this.term, (candidates) => this.hooks.onFileLink(this.ref, candidates)));
    this.term.onData((data) => this.sendInput(data));
    this.term.onBinary((data) => this.sendInput(data));
    this.term.attachCustomKeyEventHandler((ev) => this.onKey(ev));
    this.host.addEventListener('contextmenu', (ev) => this.onContextMenu(ev));
    this.host.addEventListener(
      'wheel',
      (ev) => {
        if (!ev.ctrlKey) return;
        ev.preventDefault();
        ev.stopPropagation();
        this.hooks.onZoom(ev.deltaY < 0 ? 1 : -1);
      },
      { passive: false, capture: true },
    );
    this.connect();
  }

  private openLink(uri: string): void {
    if (/^file:/i.test(uri)) this.hooks.onFileLink(this.ref, [uri]);
    else openExternal(uri);
  }

  // ------------------------------------------------------------------ store plumbing

  readonly getSnapshot = (): ViewSnapshot => this.snap;

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private update(patch: Partial<ViewSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const fn of this.listeners) fn();
  }

  // ------------------------------------------------------------------ DOM

  mount(container: HTMLElement): void {
    if (this.disposed) return;
    container.appendChild(this.host);
    if (!this.opened) {
      this.term.open(this.host);
      this.opened = true;
      this.loadRenderer();
      this.term.textarea?.addEventListener('focus', () => this.hooks.onFocus(this.ref));
    }
    this.observer?.disconnect();
    this.observer = new ResizeObserver(() => this.scheduleFit());
    this.observer.observe(container);
    this.scheduleFit();
    if (this.snap.state === 'gone') return;
    if (!this.ws && !this.retryTimer) this.connect();
  }

  unmount(parking: HTMLElement): void {
    // A disposed view is gone for good: parking it again would keep its terminal (and
    // scrollback) alive in the DOM forever.
    if (this.disposed) return;
    this.observer?.disconnect();
    this.observer = undefined;
    if (this.host.parentElement !== parking) parking.appendChild(this.host);
  }

  private loadRenderer(): void {
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        webgl.dispose();
        this.webgl = undefined;
      });
      this.term.loadAddon(webgl);
      this.webgl = webgl;
    } catch {
      // The DOM renderer is the fallback (no WebGL, remote desktop, old GPU driver).
      this.webgl = undefined;
    }
  }

  /** Fit to the current box soon (after a layout change the observer may not report). */
  refit(): void {
    this.scheduleFit();
  }

  private scheduleFit(): void {
    if (this.fitTimer) clearTimeout(this.fitTimer);
    this.fitTimer = window.setTimeout(() => this.fitNow(), 30);
  }

  private fitNow(): void {
    this.fitTimer = undefined;
    // While a divider or panel edge is being dragged, the program is not resized at every
    // step (each resize makes the agent redraw); endLayoutDrag() fits everything once.
    if (layoutDragging) return;
    if (!this.opened || !this.host.isConnected || this.host.clientWidth < 40 || this.host.clientHeight < 30) return;
    // Parked (not on screen): the hidden parking lot's size must never resize the session.
    if (this.host.parentElement === parkingLot) return;
    const dims = this.fitAddon.proposeDimensions();
    if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return;
    const cols = Math.max(20, dims.cols);
    const rows = Math.max(5, dims.rows);
    this.update({ fitCols: cols, fitRows: rows });
    if (this.desired?.cols === cols && this.desired?.rows === rows) return;
    this.desired = { cols, rows };
    this.send({ type: 'resize', cols, rows });
  }

  /** The person is using this view: it takes keyboard focus and its size wins. */
  activate(): void {
    this.term.focus();
    if (this.desired) this.send({ type: 'resize', ...this.desired });
    this.send({ type: 'focus' });
  }

  applySettings(settings: Settings): void {
    this.term.options.fontSize = settings.fontSize;
    this.term.options.fontFamily = settings.fontFamily;
    this.term.options.cursorBlink = settings.cursorBlink;
    this.term.options.theme = TERMINAL_THEMES[settings.terminalTheme];
    this.scheduleFit();
  }

  // ------------------------------------------------------------------ connection

  reconnect(): void {
    if (this.disposed) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.attempt = 0;
    const old = this.ws;
    this.ws = undefined;
    old?.close();
    this.connect();
  }

  private connect(): void {
    if (this.disposed) return;
    this.retryTimer = undefined;
    if (this.snap.state !== 'live') this.update({ state: this.attempt === 0 && this.snap.cols === 0 ? 'connecting' : 'reconnecting' });
    const ws = new WebSocket(wsUrl(attachPath(this.ref.machineId, this.ref.sessionId, this.desired)));
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      if (typeof ev.data !== 'string') {
        this.term.write(new Uint8Array(ev.data as ArrayBuffer));
        return;
      }
      let msg: AttachServerMessage;
      try {
        msg = JSON.parse(ev.data) as AttachServerMessage;
      } catch {
        return;
      }
      this.onControl(msg);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws || this.disposed) return;
      this.ws = undefined;
      if (ev.code === 4404) {
        this.update({ state: 'gone' });
        return;
      }
      this.update({ state: 'reconnecting' });
      this.retryTimer = window.setTimeout(() => this.connect(), Math.min(8_000, 300 * 2 ** this.attempt++));
    };
  }

  private onControl(msg: AttachServerMessage): void {
    switch (msg.type) {
      case 'attached':
        this.attempt = 0;
        if (msg.windowsBuild) this.term.options.windowsPty = { backend: 'conpty', buildNumber: msg.windowsBuild };
        this.resetTo(msg.cols, msg.rows);
        this.update({ state: 'live', session: msg.session });
        // A fresh attach makes the daemon treat us as active; tell it our real size.
        this.desired = undefined;
        this.scheduleFit();
        break;
      case 'reset':
        this.resetTo(msg.cols, msg.rows);
        break;
      case 'resize':
        // Apply at the right point of the stream, after earlier output is parsed.
        this.term.write('', () => this.sizeTo(msg.cols, msg.rows));
        break;
      case 'session':
        this.update({ session: msg.session });
        break;
      case 'exit':
        if (this.snap.session) this.update({ session: { ...this.snap.session, status: 'exited', exitCode: msg.exitCode, exitReason: msg.reason } });
        break;
      case 'error':
        break;
    }
  }

  private resetTo(cols: number, rows: number): void {
    this.term.write('', () => {
      this.term.reset();
      this.sizeTo(cols, rows);
    });
  }

  private sizeTo(cols: number, rows: number): void {
    if (this.term.cols !== cols || this.term.rows !== rows) this.term.resize(cols, rows);
    this.update({ cols, rows });
  }

  private send(msg: AttachClientMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private sendInput(data: string): void {
    this.send({ type: 'input', data });
  }

  // ------------------------------------------------------------------ keyboard & clipboard

  private onKey(ev: KeyboardEvent): boolean {
    if (ev.type !== 'keydown') return true;
    if (this.hooks.isAppShortcut(ev)) return false;
    const ctrlOnly = ev.ctrlKey && !ev.altKey && !ev.metaKey;
    if (ctrlOnly && ev.code === 'KeyC' && (ev.shiftKey || this.term.hasSelection())) {
      if (this.term.hasSelection()) {
        void copyText(this.term.getSelection());
        this.term.clearSelection();
      }
      ev.preventDefault();
      return false;
    }
    if (ctrlOnly && ev.code === 'KeyV') {
      // Let the browser raise a paste event: xterm turns it into a (bracketed) paste.
      return false;
    }
    return true;
  }

  private onContextMenu(ev: MouseEvent): void {
    ev.preventDefault();
    if (this.term.hasSelection()) {
      void copyText(this.term.getSelection());
      this.term.clearSelection();
      return;
    }
    navigator.clipboard
      .readText()
      .then((text) => {
        if (text) this.term.paste(text);
      })
      .catch(() => this.hooks.onClipboardError());
  }

  focusTerminal(): void {
    this.term.focus();
  }

  /** Text of the active buffer (scrollback + screen); used by the UI tests. */
  bufferText(): string {
    const buf = this.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? '');
    return lines.join('\n').replace(/\n+$/, '');
  }

  hasSelection(): boolean {
    return this.term.hasSelection();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.fitTimer) clearTimeout(this.fitTimer);
    this.observer?.disconnect();
    const ws = this.ws;
    this.ws = undefined;
    ws?.close(1000, 'view closed');
    this.webgl?.dispose();
    this.term.dispose();
    this.host.remove();
    this.listeners.clear();
  }
}

// ------------------------------------------------------------------ registry

const controllers = new Map<string, TerminalController>();
let parkingLot: HTMLDivElement | undefined;
let layoutDragging = false;

/**
 * A divider or panel edge is being moved (mouse or keyboard): terminals keep their size
 * until endLayoutDrag(), so the session is resized once instead of at every step.
 */
export function beginLayoutDrag(cursor?: 'col-resize' | 'row-resize'): void {
  layoutDragging = true;
  document.body.classList.add('resizing');
  if (cursor) document.body.style.cursor = cursor;
}

export function endLayoutDrag(): void {
  if (!layoutDragging) return;
  layoutDragging = false;
  document.body.classList.remove('resizing');
  document.body.style.cursor = '';
  for (const c of controllers.values()) c.refit();
}

declare global {
  interface Window {
    /** Read-only view of the open terminals (state and text), for automated UI tests. */
    __asterismTerminals?: () => { key: string; state: LinkState; cols: number; rows: number; viewportY: number; text: string }[];
  }
}

window.__asterismTerminals = () =>
  [...controllers.values()].map((c) => ({ key: c.key, state: c.getSnapshot().state, cols: c.term.cols, rows: c.term.rows, viewportY: c.term.buffer.active.viewportY, text: c.bufferText() }));

/** Hidden container that keeps unmounted terminals alive (rendering pauses, data keeps flowing). */
export function parking(): HTMLDivElement {
  if (!parkingLot) {
    parkingLot = document.createElement('div');
    parkingLot.setAttribute('aria-hidden', 'true');
    parkingLot.style.cssText = 'position:fixed;left:-10000px;top:0;width:800px;height:600px;overflow:hidden;visibility:hidden;';
    document.body.appendChild(parkingLot);
  }
  return parkingLot;
}

export function controllerFor(ref: SessionRef, settings: Settings, hooks: ControllerHooks): TerminalController {
  const key = refKey(ref);
  let c = controllers.get(key);
  if (!c) {
    c = new TerminalController(ref, settings, hooks);
    controllers.set(key, c);
  }
  return c;
}

export function existingController(ref: SessionRef): TerminalController | undefined {
  return controllers.get(refKey(ref));
}

/** Dispose every view that is no longer shown anywhere. */
export function retainControllers(keep: Set<string>): void {
  for (const [key, c] of controllers) {
    if (keep.has(key)) continue;
    c.dispose();
    controllers.delete(key);
  }
}

export function forEachController(fn: (c: TerminalController) => void): void {
  for (const c of controllers.values()) fn(c);
}

export function openControllerCount(): number {
  return controllers.size;
}
