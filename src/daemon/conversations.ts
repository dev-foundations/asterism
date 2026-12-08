import fs from 'node:fs';
import path from 'node:path';

/**
 * Claude Code and Codex keep their conversations themselves; several conversations can share a
 * folder. Asterism only remembers which conversation belongs to each session, so that Resume
 * continues that one (never "the latest in this folder"), or opens the agent's own list when it
 * does not know. What it reads to learn that is documented in docs/SECURITY.md.
 */
export interface ResumeRecipe {
  /** How Asterism learns the conversation of a running session, besides an id it chose itself. */
  track?: 'claude' | 'codex';
  /** Starts a new conversation with an id Asterism chooses (`{id}`). */
  pin?: string[];
  /** Continues conversation `{id}`. */
  exact: string[];
  /** Opens the agent's own list of conversations for the session's folder. */
  list: string[];
  /** Where these arguments go: `start` for a subcommand (before every other argument), `end` for options. */
  at: 'start' | 'end';
  /** Which built-in argument rules apply (the arguments that already choose a conversation). */
  cli?: 'claude' | 'codex';
}

export const CLAUDE_RECIPE: ResumeRecipe = {
  track: 'claude',
  cli: 'claude',
  pin: ['--session-id', '{id}'],
  exact: ['--resume', '{id}'],
  list: ['--resume'],
  at: 'end',
};

export const CODEX_RECIPE: ResumeRecipe = {
  track: 'codex',
  cli: 'codex',
  exact: ['resume', '{id}'],
  list: ['resume'],
  at: 'start',
};

/** `resume` in config.json: a built-in recipe by name, false for none, or the agent's own arguments. */
export type ResumeSetting = 'claude' | 'codex' | false | { pin?: string[]; exact: string[]; list?: string[]; at?: 'start' | 'end' };

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string') && v.length <= 16;

/**
 * The recipe for an agent: the one its config names, else the built-in one for a `claude` or
 * `codex` command (any folder, any extension). Shells and other programs have none: they restart.
 */
export function recipeFor(command: string, setting: unknown): ResumeRecipe | undefined {
  if (setting === false) return undefined;
  if (setting === 'claude') return CLAUDE_RECIPE;
  if (setting === 'codex') return CODEX_RECIPE;
  if (setting && typeof setting === 'object') {
    const s = setting as Record<string, unknown>;
    if (!isStrings(s.exact) || !s.exact.some((a) => a.includes('{id}'))) return undefined;
    if (s.pin !== undefined && (!isStrings(s.pin) || !s.pin.some((a) => a.includes('{id}')))) return undefined;
    if (s.list !== undefined && !isStrings(s.list)) return undefined;
    return { pin: s.pin as string[] | undefined, exact: s.exact, list: (s.list as string[] | undefined) ?? [], at: s.at === 'start' ? 'start' : 'end' };
  }
  const base = (command.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '');
  if (base === 'claude') return CLAUDE_RECIPE;
  if (base === 'codex') return CODEX_RECIPE;
  return undefined;
}

/**
 * Claude Code and Codex take a first message as their last argument (`claude "fix the tests"`).
 * What another program would do with one more argument (open a file, run a command of its
 * own) Asterism does not know, so only these two are ever given one. A command is one of them
 * by its name, or because its config names that recipe.
 */
export function takesFirstMessage(command: string, setting: unknown): boolean {
  return setting === 'claude' || setting === 'codex' || recipeFor(command, undefined) !== undefined;
}

export type LaunchForm = 'pin' | 'exact' | 'list';

/** The recipe's arguments for one launch, `{id}` filled in. */
export function recipeArgs(recipe: ResumeRecipe, form: LaunchForm, id = ''): string[] {
  const template = form === 'pin' ? (recipe.pin ?? []) : form === 'exact' ? recipe.exact : recipe.list;
  return template.map((a) => a.split('{id}').join(id));
}

/** The whole argument list: the recipe's part before (a subcommand) or after (options) the rest. */
export function placeArgs(recipe: ResumeRecipe | undefined, before: string[], extra: string[]): string[] {
  if (!recipe || extra.length === 0) return before;
  return recipe.at === 'start' ? [...extra, ...before] : [...before, ...extra];
}

const CODEX_CONVERSATION_COMMANDS = new Set(['resume', 'fork']);
const CODEX_OTHER_COMMANDS = new Set(['exec', 'e', 'review', 'login', 'logout', 'mcp', 'mcp-server', 'app-server', 'apply', 'a', 'sandbox', 'debug', 'completion', 'cloud', 'features', 'help']);

/**
 * The session's own arguments without the ones that choose a conversation, which Asterism now
 * chooses itself: Claude Code's --session-id, --resume, --continue and --fork-session; a Codex
 * `resume` or `fork` subcommand with its --last, --all and id.
 */
export function withoutConversationArgs(recipe: ResumeRecipe | undefined, args: string[]): string[] {
  if (recipe?.cli === 'claude') {
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '--') {
        out.push(...args.slice(i));
        break;
      }
      if (a === '--session-id') {
        i++;
        continue;
      }
      if (a === '-r' || a === '--resume') {
        if (i + 1 < args.length && !args[i + 1]!.startsWith('-')) i++;
        continue;
      }
      if (a.startsWith('--session-id=') || a.startsWith('--resume=') || a === '-c' || a === '--continue' || a === '--fork-session') continue;
      out.push(a);
    }
    return out;
  }
  if (recipe?.cli === 'codex' && args.length > 0 && CODEX_CONVERSATION_COMMANDS.has(args[0]!)) {
    const out: string[] = [];
    let takeId = true;
    for (const a of args.slice(1)) {
      if (a === '--last' || a === '--all') continue;
      if (takeId && !a.startsWith('-')) {
        takeId = false;
        continue;
      }
      takeId = false;
      out.push(a);
    }
    return out;
  }
  return args;
}

/** The session's arguments already choose a conversation (or, for Codex, run something else). */
export function choosesConversation(recipe: ResumeRecipe | undefined, args: string[]): boolean {
  if (!recipe) return false;
  if (recipe.cli === 'codex') return args.length > 0 && (CODEX_CONVERSATION_COMMANDS.has(args[0]!) || CODEX_OTHER_COMMANDS.has(args[0]!));
  return withoutConversationArgs(recipe, args).length !== args.length;
}

/** A Codex session running something other than the interactive program: no resume there. */
export function runsOtherCommand(recipe: ResumeRecipe | undefined, args: string[]): boolean {
  return recipe?.cli === 'codex' && args.length > 0 && CODEX_OTHER_COMMANDS.has(args[0]!);
}

/** A bare word among the arguments may be a first message (`claude "fix the tests"`). */
export function hasBareWord(args: string[]): boolean {
  return args.some((a) => !a.startsWith('-'));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(s: unknown): s is string {
  return typeof s === 'string' && UUID.test(s);
}

/** A UUIDv7 starts with its creation time in Unix milliseconds. */
export function uuidv7Time(id: string): number | undefined {
  if (!isUuid(id) || id[14] !== '7') return undefined;
  return parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

/** The same folder, through links too (macOS: /var is /private/var; the agents record the real path). */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    let r = path.resolve(p);
    try {
      r = fs.realpathSync.native(r);
    } catch {
      // gone: compare it as written
    }
    r = r.replace(/[\\/]+$/, '');
    return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

// ---------------------------------------------------------------- Claude Code

export interface ClaudeRecord {
  pid: number;
  sessionId: string;
  cwd?: string;
  startedAt?: number;
}

/**
 * Claude Code writes ~/.claude/sessions/<pid>.json while it runs and deletes it when it exits.
 * Only its `sessionId` (the conversation that process shows right now), `cwd`, and `startedAt`
 * (to tell it from a record of another process) are used.
 */
export function readClaudeRecord(home: string, pid: number): ClaudeRecord | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), 'utf8')) as { sessionId?: unknown; cwd?: unknown; startedAt?: unknown };
    if (!isUuid(j?.sessionId)) return undefined;
    return { pid, sessionId: j.sessionId, cwd: typeof j.cwd === 'string' ? j.cwd : undefined, startedAt: typeof j.startedAt === 'number' ? j.startedAt : undefined };
  } catch {
    return undefined;
  }
}

/** Every running Claude Code's record (`<pid>.json` only; nothing else in that folder is read). */
export function claudeRecords(home: string): ClaudeRecord[] {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(home, '.claude', 'sessions'));
  } catch {
    return [];
  }
  const out: ClaudeRecord[] = [];
  for (const name of names) {
    const m = /^(\d+)\.json$/.exec(name);
    const r = m ? readClaudeRecord(home, Number(m[1])) : undefined;
    if (r) out.push(r);
  }
  return out;
}

// ---------------------------------------------------------------- Codex

export interface CodexThread {
  id: string;
  createdAt: number;
}

const FIRST_LINE_MAX = 4 * 1024 * 1024;

/** The first line of a file (Codex's session_meta record), or undefined if it is longer than the limit. */
function firstLine(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.alloc(64 * 1024);
    while (total < FIRST_LINE_MAX) {
      const n = fs.readSync(fd, buf, 0, buf.length, total);
      if (n <= 0) break;
      const nl = buf.subarray(0, n).indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(Buffer.from(buf.subarray(0, nl)));
        return Buffer.concat(chunks).toString('utf8');
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** file -> the folder of an interactive conversation, or null for any other (a first line never changes). */
const metaCache = new Map<string, string | null>();

/** The folder a rollout was started in, if it is an interactive (`codex`) conversation with that id. */
function interactiveFolder(file: string, id: string): string | null {
  const cached = metaCache.get(file);
  if (cached !== undefined) return cached;
  const line = firstLine(file);
  if (line === undefined) return null; // not written completely yet: look again next time
  let folder: string | null = null;
  try {
    const meta = JSON.parse(line) as { type?: unknown; payload?: { id?: unknown; cwd?: unknown; source?: unknown } };
    const p = meta.payload;
    if (meta.type === 'session_meta' && p && p.id === id && typeof p.cwd === 'string' && p.source === 'cli') folder = p.cwd;
  } catch {
    folder = null;
  }
  if (metaCache.size > 5_000) metaCache.clear();
  metaCache.set(file, folder);
  return folder;
}

function dayFolders(root: string, from: number, to: number): string[] {
  const out: string[] = [];
  const day = new Date(from - 86_400_000);
  day.setHours(12, 0, 0, 0);
  const end = to + 86_400_000;
  for (let guard = 0; day.getTime() <= end && guard < 400; guard++) {
    const y = String(day.getFullYear());
    const m = String(day.getMonth() + 1).padStart(2, '0');
    const d = String(day.getDate()).padStart(2, '0');
    out.push(path.join(root, y, m, d));
    day.setDate(day.getDate() + 1);
  }
  return out;
}

/**
 * The interactive Codex conversations started in `cwd` between `from` and `to` (ms). Codex writes
 * a conversation to ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl at its first message;
 * the id is a UUIDv7, so it carries the start time. Only the first line (session_meta) is read,
 * and only its id, folder and source are used.
 */
export function codexThreads(home: string, cwd: string, from: number, to: number): CodexThread[] {
  const root = path.join(home, '.codex', 'sessions');
  const found: CodexThread[] = [];
  for (const dir of dayFolders(root, from, to)) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const m = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name);
      if (!m) continue;
      const createdAt = uuidv7Time(m[1]!);
      if (createdAt === undefined || createdAt < from || createdAt > to) continue;
      const folder = interactiveFolder(path.join(dir, name), m[1]!);
      if (folder && samePath(folder, cwd)) found.push({ id: m[1]!, createdAt });
    }
  }
  return found.sort((a, b) => a.createdAt - b.createdAt);
}
