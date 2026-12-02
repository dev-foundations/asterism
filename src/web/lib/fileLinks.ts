// File links and paths in a terminal, so a click opens the file in a preview. Agents break
// a long path over several lines themselves (Claude Code at the pane's edge, Codex sometimes
// at a hyphen) and indent the rest; the terminal may also wrap a line (soft wrap). Both are
// joined into candidates, and the machine says which one exists (longest first).
import type { IBufferLine, ILink, ILinkProvider, Terminal } from '@xterm/xterm';

export interface Row {
  text: string;
  /** This row continues the previous one (the terminal wrapped it). */
  wrapped: boolean;
  /** Cell column of each UTF-16 index of `text` (wide characters take two cells). Identity when absent. */
  cells?: number[];
}

export interface FoundLink {
  /** 0-based rows; columns are cells, end exclusive. */
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
  /** Paths to try, longest first. */
  candidates: string[];
}

const MAX_JOINS = 3;
// file:///…, C:\… or C:/…, /a/b…, ~/a…
const TOKEN = /file:\/\/[^\s"'<>`|]+|(?<![\w\\/.:~-])[A-Za-z]:[\\/][^\s"'<>`|*?]+|(?<![\w\\/.:~-])~?\/[^\s"'<>`|/][^\s"'<>`|]*/g;
const TRAILING = /[.,;:!?)\]}'"]+$/;
const STARTS_PATH = /^(file:|[A-Za-z]:[\\/]|~?\/)/i;

interface Logical {
  text: string;
  /** For each index of text: [row, cell]. */
  at: [number, number][];
  firstRow: number;
}

function logicalLines(rows: Row[], firstRow: number): Logical[] {
  const out: Logical[] = [];
  rows.forEach((row, i) => {
    const r = firstRow + i;
    let line = out[out.length - 1];
    if (!row.wrapped || !line) {
      line = { text: '', at: [], firstRow: r };
      out.push(line);
    }
    for (let k = 0; k < row.text.length; k++) line.at.push([r, row.cells?.[k] ?? k]);
    line.text += row.text;
  });
  return out;
}

/** A plausible path: a file URL, a drive path, or an absolute POSIX path with two parts or more. */
function plausible(token: string): boolean {
  if (/^file:\/\//i.test(token)) return token.length > 8;
  if (/^[A-Za-z]:[\\/]/.test(token)) return token.length > 3;
  return /^~?\/[^/]+\/./.test(token);
}

function rangeOf(line: Logical, from: number, to: number): Pick<FoundLink, 'startRow' | 'startCol' | 'endRow' | 'endCol'> {
  const [startRow, startCol] = line.at[from]!;
  const [endRow, endCell] = line.at[to - 1]!;
  return { startRow, startCol, endRow, endCol: endCell + 1 };
}

/**
 * Every link in `rows` (rows[0] is buffer row `firstRow`). A token that ends its line and is
 * followed by an indented line gets that line's first word appended as another candidate,
 * up to three times; each joined piece is clickable too.
 */
export function findFileLinks(rows: Row[], firstRow = 0): FoundLink[] {
  const lines = logicalLines(rows, firstRow);
  const found: FoundLink[] = [];
  lines.forEach((line, li) => {
    for (const m of line.text.matchAll(TOKEN)) {
      let token = m[0].replace(TRAILING, '');
      const start = m.index!;
      if (!plausible(token)) continue;
      const pieces: { line: Logical; from: number; to: number }[] = [{ line, from: start, to: start + token.length }];
      const candidates = [token];
      // Continuations: only when nothing but spaces follows the token on its line.
      let cur = line;
      let curEnd = start + m[0].length;
      for (let k = 1; k <= MAX_JOINS && li + k < lines.length; k++) {
        if (cur.text.slice(curEnd).trim()) break;
        const next = lines[li + k]!;
        const w = /^( {1,8})(\S+)/.exec(next.text);
        if (!w) break;
        const word = w[2]!;
        const piece = word.replace(TRAILING, '');
        // A new path on the next line is not the rest of this one.
        if (!piece || STARTS_PATH.test(piece)) break;
        token += piece;
        candidates.unshift(token);
        pieces.push({ line: next, from: w[1]!.length, to: w[1]!.length + piece.length });
        cur = next;
        curEnd = w[1]!.length + word.length;
      }
      for (const p of pieces) found.push({ ...rangeOf(p.line, p.from, p.to), candidates });
    }
  });
  return found;
}

function rowOf(line: IBufferLine): Row {
  // Untrimmed: a soft-wrapped row is full, and its last cells may be spaces between words.
  const cells: number[] = [];
  let text = '';
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    if (!cell || cell.getWidth() === 0) continue;
    const chars = cell.getChars() || ' ';
    for (let k = 0; k < chars.length; k++) cells.push(x);
    text += chars;
  }
  return { text, wrapped: line.isWrapped, cells };
}

/** Rows `from`..`to` (inclusive) of a terminal buffer (xterm or its headless twin). */
export function bufferRows(buf: { length: number; getLine(y: number): IBufferLine | undefined }, from: number, to: number): Row[] {
  const rows: Row[] = [];
  for (let i = Math.max(0, from); i <= Math.min(buf.length - 1, to); i++) {
    const line = buf.getLine(i);
    rows.push(line ? rowOf(line) : { text: '', wrapped: false });
  }
  return rows;
}

/** xterm link provider: underlines file links and paths; a click calls `open` with the candidates. */
export function fileLinkProvider(term: Terminal, open: (candidates: string[], event: MouseEvent) => void): ILinkProvider {
  return {
    provideLinks(bufferLineNumber, callback) {
      const y = bufferLineNumber - 1;
      // Enough rows around y for a wrapped line plus three continuations.
      const from = Math.max(0, y - 16);
      const rows = bufferRows(term.buffer.active, from, y + 16);
      const links: ILink[] = findFileLinks(rows, from)
        .filter((l) => l.startRow <= y && l.endRow >= y)
        .map((l) => ({
          range: { start: { x: l.startCol + 1, y: l.startRow + 1 }, end: { x: l.endCol, y: l.endRow + 1 } },
          text: l.candidates[0]!,
          decorations: { underline: true, pointerCursor: true },
          activate: (event: MouseEvent) => open(l.candidates, event),
        }));
      callback(links.length ? links : undefined);
    },
  };
}
