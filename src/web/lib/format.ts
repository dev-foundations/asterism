import type { MachineView, SessionInfo } from '../../shared/protocol.ts';

export function folderName(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

/**
 * "C:\Users\me\…\work\WinStudio", "/Users/…/work/site": keep the drive (or the first
 * folder) and the last folders, which say the most.
 */
export function shortPath(p: string, max = 64): string {
  if (p.length <= max) return p;
  const sep = p.includes('\\') ? '\\' : '/';
  const parts = p.split(/[\\/]+/).filter(Boolean);
  const head = (sep === '/' && p.startsWith('/') ? '/' : '') + (parts[0] ?? '');
  let tail = parts[parts.length - 1] ?? '';
  for (let i = parts.length - 2; i > 0; i--) {
    const next = parts[i] + sep + tail;
    if (head.length + next.length + 4 > max) break;
    tail = next;
  }
  return `${head}${sep}…${sep}${tail}`;
}

/**
 * The folders a path goes through, for a breadcrumb: C:\a\b gives C:\, C:\a, C:\a\b;
 * /a/b (macOS, Linux) gives /, /a, /a/b.
 */
export function pathCrumbs(p: string): { name: string; path: string }[] {
  if (p.includes('\\') || /^[A-Za-z]:/.test(p)) {
    const parts = p.split(/[\\/]+/).filter(Boolean);
    return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join('\\') + (i === 0 ? '\\' : '') }));
  }
  const parts = p.split('/').filter(Boolean);
  return [{ name: '/', path: '/' }, ...parts.map((name, i) => ({ name, path: '/' + parts.slice(0, i + 1).join('/') }))];
}

export function timeAgo(ts?: number): string {
  if (!ts) return '—';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

export type SessionTone = 'attention' | 'busy' | 'idle' | 'exited' | 'starting' | 'offline';

/** One status for lists: attention beats activity; an offline machine hides the rest. */
export function sessionTone(s: SessionInfo, machine?: MachineView): SessionTone {
  if (machine && machine.status !== 'online') return 'offline';
  if (s.status === 'exited') return 'exited';
  if (s.status === 'starting') return 'starting';
  if (s.attention) return 'attention';
  return s.activity === 'busy' ? 'busy' : 'idle';
}

export const TONE_LABEL: Record<SessionTone, string> = {
  attention: 'Needs you',
  busy: 'Working',
  idle: 'Idle',
  exited: 'Stopped',
  starting: 'Starting',
  offline: 'Unreachable',
};

/**
 * One colour per state, the same in every list, pill and dot (see .dot.* in styles.css):
 * Needs you = amber, Working = indigo, Idle = green, Starting = indigo (steady),
 * Stopped = grey, Unreachable = red.
 */
export const TONE_PILL: Record<SessionTone, string> = {
  attention: 'warning',
  busy: 'accent',
  idle: 'success',
  exited: '',
  starting: 'accent',
  offline: 'danger',
};

export const MACHINE_LABEL: Record<MachineView['status'], string> = {
  online: 'Online',
  connecting: 'Connecting',
  offline: 'Offline',
  unauthorized: 'Access denied',
  incompatible: 'Update needed',
  error: 'Error',
};

export function exitLabel(s: SessionInfo): string {
  if (s.exitReason) return s.exitReason;
  return s.exitCode === undefined ? 'Stopped' : `Exited with code ${s.exitCode}`;
}
