// Bridge to the optional native window (WebView2). In a plain browser these are no-ops
// or fall back to standard web APIs.

interface WebViewBridge {
  postMessage(message: unknown): void;
}

const bridge: WebViewBridge | undefined = (window as unknown as { chrome?: { webview?: WebViewBridge } }).chrome?.webview;

export const isDesktop = !!bridge;

export function postToShell(message: { type: string; [k: string]: unknown }): void {
  bridge?.postMessage(message);
}

export function openExternal(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  if (bridge) postToShell({ type: 'openExternal', url });
  else window.open(url, '_blank', 'noopener,noreferrer');
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

export function setAttention(count: number): void {
  postToShell({ type: 'attention', active: count > 0, count });
}

let shownTitle: string | undefined;
let shellTitle: string | undefined;

/**
 * The one place that writes the window title: "(2) api-refactor — Asterism". The desktop
 * window gets the same text through the shell, which adds " — Asterism" itself.
 */
export function setWindowTitle(label: string | undefined, attention: number): void {
  const prefix = attention > 0 ? `(${attention}) ` : '';
  const title = label ? `${prefix}${label} — Asterism` : `${prefix}Asterism`;
  if (title !== shownTitle) {
    shownTitle = title;
    document.title = title;
  }
  const forShell = label ? `${prefix}${label}` : '';
  if (forShell !== shellTitle) {
    shellTitle = forShell;
    postToShell({ type: 'title', text: forShell });
  }
}

let shellTheme = '';

/** The desktop window paints its title bar and background to match (choice + what it resolved to). */
export function setShellTheme(choice: string, resolved: 'dark' | 'light'): void {
  const key = `${choice}/${resolved}`;
  if (key === shellTheme) return;
  shellTheme = key;
  postToShell({ type: 'theme', choice, resolved });
}

export async function notify(title: string, body: string, onClick?: () => void): Promise<void> {
  if (!('Notification' in window)) return;
  if (Notification.permission === 'default') await Notification.requestPermission().catch(() => undefined);
  if (Notification.permission !== 'granted') return;
  const n = new Notification(title, { body, icon: '/favicon.svg', tag: title + body });
  n.onclick = () => {
    window.focus();
    onClick?.();
    n.close();
  };
}
