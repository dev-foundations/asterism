// The last lines of a session's screen, cut to a size a reader can take in one answer.
import type { SessionScreen } from '../shared/protocol.ts';

export const SCREEN_LINES_DEFAULT = 60;
export const SCREEN_LINES_MAX = 400;
/** Ten sessions read in a row must still fit in an agent's context; one answer stays well under this. */
export const SCREEN_CHARS_MAX = 20_000;

/** `lines` as asked for (a query parameter, a tool argument): a whole number within the limits. */
export function screenLines(value: unknown): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return SCREEN_LINES_DEFAULT;
  return Math.min(SCREEN_LINES_MAX, Math.max(1, Math.floor(n)));
}

/**
 * The last `maxLines` lines of a text, without the blank ones at its end, and no more than
 * `maxChars` characters: lines are dropped from the top until they fit, and a single line that
 * is longer keeps its end. The same cut for a host's own screen route and for a hub that has
 * to take the whole transcript of an older host.
 */
export function tailText(text: string, maxLines: number, maxChars = SCREEN_CHARS_MAX): Omit<SessionScreen, 'alternate'> {
  const all = text.split('\n').map((l) => l.trimEnd());
  while (all.length && all[all.length - 1] === '') all.pop();
  let lines = all.slice(-Math.max(1, Math.floor(maxLines)));
  let size = lines.reduce((n, l) => n + l.length + 1, 0);
  let first = 0;
  while (first < lines.length - 1 && size > maxChars) size -= lines[first++]!.length + 1;
  let clipped = first > 0;
  lines = lines.slice(first);
  if (size > maxChars && lines.length) {
    lines = ['…' + lines[0]!.slice(-(maxChars - 1))];
    clipped = true;
  }
  return { text: lines.join('\n'), lines: lines.length, totalLines: all.length, clipped };
}
