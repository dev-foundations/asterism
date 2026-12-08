import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isWorking, normalizePrompt, promptProblem, type CreateSessionRequest, type ResumeMode, type SessionInfo, type UpdateSessionRequest } from '../shared/protocol.ts';
import type { AgentProfile, AgentRegistry } from './agents.ts';
import { SavedList } from './savedList.ts';
import {
  choosesConversation,
  claudeRecords,
  codexThreads,
  hasBareWord,
  readClaudeRecord,
  recipeArgs,
  runsOtherCommand,
  samePath,
  withoutConversationArgs,
  type ClaudeRecord,
  type CodexThread,
  type LaunchForm,
  type ResumeRecipe,
} from './conversations.ts';
import type { EnvProvider } from './env.ts';
import { HttpError } from './http.ts';
import type { Logger } from './logger.ts';
import { isSessionInfo } from './machineData.ts';
import { Session, clampSize, type ConversationState, type SessionMeta } from './session.ts';

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** What every version since the first one writes for a session, and the restore needs. */
function restorable(s: unknown): s is PersistedSession {
  if (!isObject(s) || !isObject(s.meta)) return false;
  const m = s.meta;
  return (
    typeof m.id === 'string' &&
    m.id !== '' &&
    typeof m.name === 'string' &&
    typeof m.agentId === 'string' &&
    typeof m.cwd === 'string' &&
    Array.isArray(m.args) &&
    m.args.every((a) => typeof a === 'string')
  );
}

interface PersistedSession {
  meta: SessionMeta;
  cols: number;
  rows: number;
  exitCode?: number;
  exitReason?: string;
  exitedAt?: number;
  /** When the program last started: finds a Codex conversation after the service restarted. */
  startedAt?: number;
  wasRunning: boolean;
}

export interface SessionManagerOptions {
  dir: string;
  agents: AgentRegistry;
  env: EnvProvider;
  log: Logger;
  scrollback: number;
  snapshotScrollback: number;
  windowsBuild: number;
  /** The home folder whose ~/.claude and ~/.codex records are read (tests use a temporary one). */
  agentHome?: string;
}

interface ManagerEvents {
  session: [SessionInfo];
  removed: [string];
}

/**
 * How a restart picks the conversation: `resume` continues the session's own one, `new` starts
 * another one, `restart` launches the saved arguments as before 0.7.0 (a hub that sends no mode).
 */
export type RestartMode = 'resume' | 'new' | 'restart';

/** One launch of a session's program, as far as its conversation goes. */
interface Run {
  form: LaunchForm | 'plain';
  launchedAt: number;
  /** An exact resume of a conversation nobody typed in: if the agent has none, start afresh. */
  maybeEmpty?: boolean;
  /** Started through cmd.exe (an npm .cmd shim): the program's pid is not the session's. */
  wrapped: boolean;
  /** The Claude Code process whose record names the conversation, when a wrapper started it. */
  recordPid?: number;
  lastScan?: number;
  /** This launch already fell back to the agent's list once. */
  fellBack?: boolean;
  /**
   * The list opened because an exact resume of this conversation ended at once. That means the
   * conversation is gone, or that the agent cannot start at all (its settings, a broken update):
   * it is forgotten only once this launch has stayed up, so the next Resume can still try it.
   */
  forgetOnceUp?: string;
  /** A new conversation replaced this one, believed empty: if this launch ends at once too, it comes back. */
  restoreIfFails?: ConversationState;
}

/** A launch that followed a failed resume, whose outcome decides what happens to the conversation. */
const awaitsOutcome = (run: Run) => run.forgetOnceUp !== undefined || run.restoreIfFails !== undefined;

interface Plan {
  args: string[];
  conversation: string[];
  state?: ConversationState;
  form: LaunchForm | 'plain';
  label: string;
  maybeEmpty?: boolean;
}

const NAME_MAX = 80;
/** Claude Code's process record is read this often while its session runs. */
const TRACK_EVERY_MS = 3_000;
/** Folders are listed at most this often per session (Codex conversations, a wrapper's record). */
const SCAN_EVERY_MS = 10_000;
/**
 * An exact resume that ends by itself this soon, with an error, could not continue its
 * conversation: it is gone, or the agent cannot start at all (see Run.forgetOnceUp).
 */
const RESUME_FAILS_WITHIN_MS = 15_000;
/** A Codex conversation gets its id when the program starts, or when Enter is pressed (/new). */
const CODEX_START_WINDOW_MS = 30_000;
const CODEX_ENTER_WINDOW_MS = 10_000;
const CLOCK_SLACK_MS = 2_000;

function isFolder(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const t = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return t ? t.slice(0, max) : undefined;
}

/** The first message of a new session, checked: for agents only, and readable only as a message. */
function firstPrompt(value: unknown, profile: AgentProfile): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'The first prompt must be text', 'bad-prompt');
  const prompt = normalizePrompt(value);
  if (!prompt) return undefined;
  // A shell would run it as a command.
  if (profile.kind !== 'agent') throw new HttpError(400, `${profile.name} is a shell: only an agent takes a first prompt`, 'bad-prompt');
  // Another program may take one more argument for a file to open or a command of its own.
  if (!profile.prompt) throw new HttpError(400, `Asterism does not know how ${profile.name} takes a first prompt: only Claude Code and Codex are given one`, 'bad-prompt');
  const problem = promptProblem(prompt);
  if (problem) throw new HttpError(400, problem, 'bad-prompt');
  return prompt;
}

/**
 * Owns every session on this machine. Sessions live as long as this daemon process,
 * independent of any client: closing the UI or losing the network never stops them.
 */
export class SessionManager extends EventEmitter<ManagerEvents> {
  private readonly sessions = new Map<string, Session>();
  private readonly runs = new Map<string, Run>();
  private readonly opts: SessionManagerOptions;
  private readonly store: SavedList;
  private readonly home: string;
  private persistTimer?: NodeJS.Timeout;
  /** What sessions.json holds, as last written by this run. */
  private persisted?: string;
  private readonly trackTimer: NodeJS.Timeout;

  constructor(opts: SessionManagerOptions) {
    super();
    this.opts = opts;
    this.store = new SavedList(path.join(opts.dir, 'sessions.json'), opts.log);
    this.home = opts.agentHome ?? os.homedir();
    this.trackTimer = setInterval(() => this.trackAll(), TRACK_EVERY_MS);
    this.trackTimer.unref();
  }

  /** Reload metadata from the previous daemon run; those programs are gone, so they show as exited. */
  load(): void {
    const saved = this.store.read();
    const loaded: Session[] = [];
    // A record that cannot be restored is dropped, never the whole list: the file is kept as it was.
    let unusable = 0;
    for (const s of saved) {
      if (!restorable(s)) {
        unusable++;
        continue;
      }
      if (this.sessions.has(s.meta.id)) continue;
      try {
        const reason = s.wasRunning ? 'Ended because the Asterism service stopped' : (s.exitReason ?? 'Exited');
        const session = new Session(s.meta, { cols: s.cols, rows: s.rows }, this.sessionOptions(), {
          exitReason: reason,
          exitCode: s.wasRunning ? undefined : s.exitCode,
          exitedAt: s.exitedAt ?? Date.now(),
          startedAt: s.startedAt,
          next: this.nextStep(s.meta),
        });
        // One that a hub cannot read (a record edited by hand) would exist here and be listed nowhere.
        if (!isSessionInfo(session.info)) {
          session.dispose();
          throw new Error('its record does not hold what a session has');
        }
        this.track(session);
        loaded.push(session);
      } catch (err) {
        unusable++;
        this.opts.log.warn('a saved session could not be restored', { id: s.meta.id, error: String(err) });
      }
    }
    if (unusable) {
      this.store.dropped(unusable, saved.length);
      this.schedulePersist(); // once, so that the next start finds only what it can use
    }
    // Once all are known, so that two Codex sessions in one folder are never mistaken for each other.
    for (const session of loaded) this.findCodexConversation(session);
    if (loaded.length) this.opts.log.info('restored session records', { count: loaded.length });
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => s.info).sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw new HttpError(404, 'Session not found', 'session-not-found');
    return s;
  }

  find(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  async create(req: CreateSessionRequest): Promise<SessionInfo> {
    const profile = this.opts.agents.get(String(req?.agentId ?? ''));
    if (!profile) throw new HttpError(400, `Unknown agent "${req?.agentId}"`, 'unknown-agent');
    const cwd = typeof req.cwd === 'string' ? req.cwd.trim() : '';
    if (!cwd || !path.isAbsolute(cwd)) throw new HttpError(400, 'Working directory must be an absolute path', 'bad-cwd');
    if (!isFolder(cwd)) throw new HttpError(400, `Working directory does not exist: ${cwd}`, 'bad-cwd');
    const args = Array.isArray(req.args) ? req.args.filter((a) => typeof a === 'string').slice(0, 64) : [];
    const prompt = firstPrompt(req.prompt, profile);

    const env = { ...(await this.opts.env.get()), ...(profile.env ?? {}) };
    const plan = this.plan(profile, args, 'restart');
    // The first message is not one of the session's arguments: it is given to this launch only,
    // so that a later Resume or Restart does not send it again. With it the conversation has
    // something to continue from the start.
    if (prompt !== undefined && plan.state) plan.state.mayHaveContent = true;
    const launch = this.opts.agents.launchFor(profile, plan.args, env, plan.conversation, prompt);
    const folder = path.basename(path.resolve(cwd)) || cwd;
    const meta: SessionMeta = {
      id: randomBytes(6).toString('base64url'),
      name: cleanText(req.name, NAME_MAX) ?? `${profile.name} · ${folder}`,
      agentId: profile.id,
      agentName: profile.name,
      agentKind: profile.kind,
      cwd: path.resolve(cwd),
      args,
      group: cleanText(req.group, NAME_MAX) ?? folder,
      persistent: req.persistent !== false,
      createdAt: Date.now(),
      conversation: plan.state,
      ...(prompt === undefined ? {} : { prompt }),
    };
    const size = clampSize({ cols: Number(req.cols) || 120, rows: Number(req.rows) || 32 });
    const session = new Session(meta, size, this.sessionOptions());
    this.track(session);
    try {
      session.start(launch, env);
      this.runs.set(meta.id, { form: plan.form, launchedAt: Date.now(), wrapped: typeof launch.args === 'string' });
    } catch (err) {
      this.opts.log.warn('session failed to start', { id: meta.id, error: String(err) });
    }
    this.emit('session', session.info);
    this.schedulePersist();
    return session.info;
  }

  update(id: string, patch: UpdateSessionRequest): SessionInfo {
    const s = this.get(id);
    const name = cleanText(patch?.name, NAME_MAX);
    const group = cleanText(patch?.group, NAME_MAX);
    if (patch?.name !== undefined && !name) throw new HttpError(400, 'Name cannot be empty');
    if (name) s.rename(name);
    if (patch?.group !== undefined) s.regroup(group ?? '');
    this.schedulePersist();
    return s.info;
  }

  /**
   * Launch the program again. For an agent, `resume` continues the session's own conversation
   * (or opens the agent's list when Asterism does not know it), `new` starts another one.
   */
  async restart(id: string, mode: RestartMode = 'restart'): Promise<SessionInfo> {
    const s = this.get(id);
    if (s.running) throw new HttpError(409, 'Session is still running', 'session-running');
    const profile = this.opts.agents.get(s.meta.agentId);
    if (!profile) throw new HttpError(422, `Agent "${s.meta.agentId}" is no longer configured`, 'unknown-agent');
    if (!isFolder(s.meta.cwd)) throw new HttpError(422, `Working directory no longer exists: ${s.meta.cwd}`, 'bad-cwd');
    const env = { ...(await this.opts.env.get()), ...(profile.env ?? {}) };
    // Reading the environment can take a moment (a PowerShell or login shell run): meanwhile
    // the session may have been deleted, or launched by another request.
    if (this.sessions.get(id) !== s) throw new HttpError(404, 'Session not found', 'session-not-found');
    if (s.running) throw new HttpError(409, 'Session is still running', 'session-running');
    if (mode === 'resume') this.findCodexConversation(s);
    const plan = this.plan(profile, s.meta.args, mode, s.meta.conversation);
    const launch = this.opts.agents.launchFor(profile, plan.args, env, plan.conversation);
    // Relaunching brings an archived session back (a hub before 0.5 shows it as a stopped one).
    s.setArchived(false);
    const conversation = s.meta.conversation;
    s.meta.conversation = plan.state;
    try {
      s.restart(launch, env, plan.label);
      this.runs.set(id, { form: plan.form, launchedAt: Date.now(), wrapped: typeof launch.args === 'string', maybeEmpty: plan.maybeEmpty });
    } catch (err) {
      // As for a new session: its screen and its state say why. Nothing ran, so the conversation it had is still its own.
      s.meta.conversation = conversation;
      this.opts.log.warn('session failed to start', { id, error: String(err) });
    }
    this.schedulePersist();
    return s.info;
  }

  /**
   * Put a session away: it leaves the lists and its program is stopped, as with Stop. A session
   * that is working right now is archived only when the caller confirmed it (`force`). The
   * answer does not wait for the program to close; its exit arrives as a session event.
   */
  archive(id: string, force: boolean): SessionInfo {
    const s = this.get(id);
    if (!force && isWorking(s.info)) throw new HttpError(409, `${s.meta.name} is working`, 'session-working');
    s.setArchived(true);
    if (s.running) {
      this.trackOne(s, true);
      void s.terminate('Stopped when it was archived').catch((err: unknown) => this.opts.log.warn('archived session did not stop', { id, error: String(err) }));
    }
    this.schedulePersist();
    return s.info;
  }

  /** Back to the lists, stopped; Restart launches the program again. */
  restore(id: string): SessionInfo {
    const s = this.get(id);
    s.setArchived(false);
    this.schedulePersist();
    return s.info;
  }

  async terminate(id: string): Promise<SessionInfo> {
    const s = this.get(id);
    if (s.running) this.trackOne(s, true);
    await s.terminate('Terminated');
    this.schedulePersist();
    return s.info;
  }

  async remove(id: string): Promise<void> {
    const s = this.get(id);
    if (s.running) await s.terminate('Removed');
    this.sessions.delete(id);
    this.runs.delete(id);
    s.dispose();
    this.emit('removed', id);
    this.schedulePersist();
  }

  /** Daemon shutdown: end every program and remember the sessions (and their conversations) for the next run. */
  async shutdown(): Promise<void> {
    clearInterval(this.trackTimer);
    const running = [...this.sessions.values()].filter((s) => s.running);
    const now = Date.now();
    for (const s of running) {
      this.trackOne(s, true);
      this.settleIfUp(s, now);
    }
    this.persistNow(true);
    await Promise.allSettled(running.map((s) => s.terminate('Ended because the Asterism service stopped')));
    for (const s of this.sessions.values()) s.dispose();
    if (this.persistTimer) clearTimeout(this.persistTimer);
  }

  // ------------------------------------------------------------------ conversations

  /** The resume recipe of a session's agent, unless its arguments run something else. */
  private recipeOf(meta: SessionMeta): ResumeRecipe | undefined {
    const recipe = this.opts.agents.get(meta.agentId)?.resume;
    return recipe && !runsOtherCommand(recipe, meta.args) ? recipe : undefined;
  }

  private resumeModeOf(meta: SessionMeta): ResumeMode | undefined {
    const recipe = this.recipeOf(meta);
    if (!recipe) return undefined;
    const conv = meta.conversation;
    if (conv?.id) return 'exact';
    if (conv && !conv.mayHaveContent) return 'fresh';
    return recipe.list.length ? 'list' : 'fresh';
  }

  /** The stopped banner's second sentence. */
  private nextStep(meta: SessionMeta): string {
    switch (this.resumeModeOf(meta)) {
      case 'exact':
        return 'Resume continues its conversation.';
      case 'list':
        return `Resume opens ${meta.agentName}'s list of conversations for this folder.`;
      case 'fresh':
        return `Resume starts ${meta.agentName} again.`;
      default:
        return 'Restart to launch it again.';
    }
  }

  /** The arguments of one launch and the conversation it starts with. */
  private plan(profile: AgentProfile, saved: string[], mode: RestartMode, current?: ConversationState): Plan {
    const recipe = profile.resume && !runsOtherCommand(profile.resume, saved) ? profile.resume : undefined;
    if (!recipe) return { args: saved, conversation: [], form: 'plain', label: 'restarted' };
    if (mode === 'restart') {
      // The arguments as typed; they may choose a conversation themselves (--continue, codex resume…).
      if (choosesConversation(recipe, saved)) return { args: saved, conversation: [], form: 'plain', label: 'restarted', state: { mayHaveContent: true } };
      return this.fresh(recipe, saved, 'restarted');
    }
    const args = withoutConversationArgs(recipe, saved);
    if (mode === 'new') return this.fresh(recipe, args, 'new conversation');
    // A known id is always tried, even if nothing was typed here: Claude Code's Remote Control
    // can add messages from elsewhere. If the agent has no such conversation, onExited decides.
    if (current?.id) {
      return {
        args,
        conversation: recipeArgs(recipe, 'exact', current.id),
        form: 'exact',
        label: 'resumed',
        state: { id: current.id, mayHaveContent: true },
        maybeEmpty: !current.mayHaveContent,
      };
    }
    // Codex before its first message: nothing to continue, so start it again.
    if (current && !current.mayHaveContent) return this.fresh(recipe, args, 'started again');
    if (recipe.list.length) {
      return { args, conversation: recipeArgs(recipe, 'list'), form: 'list', label: `resumed: choose the conversation from ${profile.name}'s list`, state: { mayHaveContent: true } };
    }
    return this.fresh(recipe, args, 'restarted');
  }

  /** A new conversation; with an id Asterism chooses when the agent allows it (always a new one). */
  private fresh(recipe: ResumeRecipe, args: string[], label: string): Plan {
    // A first message among the arguments (claude "fix the tests") starts the conversation at once.
    const mayHaveContent = hasBareWord(args);
    if (!recipe.pin) return { args, conversation: [], form: 'plain', label, state: { mayHaveContent } };
    const id = randomUUID();
    return { args, conversation: recipeArgs(recipe, 'pin', id), form: 'pin', label, state: { id, mayHaveContent } };
  }

  private trackAll(): void {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (!s.running) continue;
      this.trackOne(s, false);
      this.settleIfUp(s, now);
    }
  }

  /** Learn which conversation a running session shows. `final`: its program is about to stop. */
  private trackOne(s: Session, final: boolean): void {
    const recipe = this.recipeOf(s.meta);
    const conv = s.meta.conversation;
    const run = this.runs.get(s.meta.id);
    if (!recipe?.track || !conv || !run) return;
    const now = Date.now();
    let next: ConversationState | undefined;
    try {
      if (recipe.track === 'claude') {
        next = this.trackClaude(s, conv, run);
      } else if (final || now - (run.lastScan ?? 0) >= SCAN_EVERY_MS) {
        run.lastScan = now;
        next = this.scanCodex(s, conv, now);
      }
    } catch (err) {
      this.opts.log.debug('conversation tracking failed', { id: s.meta.id, error: String(err) });
    }
    if (next) this.setConversation(s, next);
  }

  private setConversation(s: Session, next: ConversationState): void {
    const conv = s.meta.conversation;
    if (conv && conv.id === next.id && conv.mayHaveContent === next.mayHaveContent) return;
    s.meta.conversation = next;
    this.opts.log.info('conversation changed', { id: s.meta.id, known: !!next.id });
    this.emit('session', s.info);
    this.schedulePersist();
  }

  /** Claude Code names the conversation it shows in its process record (/clear, /resume, its list). */
  private trackClaude(s: Session, conv: ConversationState, run: Run): ConversationState | undefined {
    if (s.pid === undefined || s.startedAt === undefined) return undefined;
    const startedAt = s.startedAt;
    const ours = (r: ClaudeRecord | undefined) => (r && (r.startedAt === undefined || r.startedAt >= startedAt - CLOCK_SLACK_MS) ? r : undefined);
    // Its own record; one with an earlier start was left behind by another process with that pid.
    let rec = ours(readClaudeRecord(this.home, run.recordPid ?? s.pid));
    if (!rec && run.recordPid === undefined) {
      // Started through a wrapper (an npm .cmd shim): Claude Code runs under another pid. Its record
      // carries the id Asterism gave it; without one, it is the only new Claude Code in this folder.
      const taken = new Set([...this.runs.values()].map((r) => r.recordPid));
      const candidates = claudeRecords(this.home).filter((r) => !taken.has(r.pid) && ours(r));
      let found = conv.id ? candidates.find((r) => r.sessionId === conv.id) : undefined;
      if (!found && run.wrapped) {
        const here = candidates.filter((r) => r.cwd && samePath(r.cwd, s.meta.cwd) && r.startedAt !== undefined && r.startedAt <= startedAt + 60_000);
        const rivals = [...this.sessions.values()].some(
          (o) => o !== s && o.running && this.recipeOf(o.meta)?.track === 'claude' && samePath(o.meta.cwd, s.meta.cwd) && this.runs.get(o.meta.id)?.recordPid === undefined,
        );
        if (here.length === 1 && !rivals) found = here[0];
      }
      if (found) {
        run.recordPid = found.pid;
        rec = found;
      }
    }
    if (!rec || rec.sessionId === conv.id) return undefined;
    // /clear or /resume inside Claude Code, or a conversation chosen from its list.
    return { id: rec.sessionId, mayHaveContent: true };
  }

  /**
   * Codex writes a conversation at its first message, with an id made when it began: when the
   * program started, or at an Enter (/new). One of this session's moments must match it, and no
   * other Codex session in the same folder may match it too: Asterism never guesses between them.
   */
  private scanCodex(s: Session, conv: ConversationState, now: number): ConversationState | undefined {
    if (!conv.mayHaveContent || s.startedAt === undefined) return undefined;
    const until = s.running ? now : (s.exitedAt ?? now);
    const threads = codexThreads(this.home, s.meta.cwd, s.startedAt - CLOCK_SLACK_MS, until + CLOCK_SLACK_MS);
    if (!threads.length) return undefined;
    const others = [...this.sessions.values()].filter((o) => o !== s && this.recipeOf(o.meta)?.track === 'codex' && samePath(o.meta.cwd, s.meta.cwd));
    const claimed = new Set(others.map((o) => o.meta.conversation?.id).filter(Boolean));
    let chosen: CodexThread | undefined;
    let unsureAt = -Infinity;
    for (const t of threads) {
      if (claimed.has(t.id) || !this.beganCodexThread(s, t)) continue;
      if (others.some((o) => this.beganCodexThread(o, t))) unsureAt = t.createdAt;
      else chosen = t; // oldest first: the last one is the conversation in use
    }
    if (chosen && chosen.createdAt > unsureAt) return chosen.id === conv.id ? undefined : { id: chosen.id, mayHaveContent: true };
    // A newer conversation could be this session's or another one's: let the person choose.
    if (unsureAt > -Infinity && conv.id) return { mayHaveContent: true };
    return undefined;
  }

  /** The thread began while that session's program ran: at its start, or right after an Enter in it. */
  private beganCodexThread(o: Session, t: CodexThread): boolean {
    if (o.startedAt === undefined || t.createdAt < o.startedAt - CLOCK_SLACK_MS) return false;
    if (!o.running && o.exitedAt !== undefined && t.createdAt > o.exitedAt + CLOCK_SLACK_MS) return false;
    if (t.createdAt <= o.startedAt + CODEX_START_WINDOW_MS) return true;
    return o.enterTimes.some((e) => t.createdAt >= e - CLOCK_SLACK_MS && t.createdAt <= e + CODEX_ENTER_WINDOW_MS);
  }

  /**
   * A stopped Codex session: its conversation may have reached disk after the last look (`always`:
   * look even if one is known, as when the program has just ended, possibly right after a /new).
   */
  private findCodexConversation(s: Session, always = false): void {
    const conv = s.meta.conversation;
    if (s.running || !conv || (conv.id && !always) || this.recipeOf(s.meta)?.track !== 'codex') return;
    try {
      const next = this.scanCodex(s, conv, Date.now());
      if (next) this.setConversation(s, next);
    } catch (err) {
      this.opts.log.debug('conversation lookup failed', { id: s.meta.id, error: String(err) });
    }
  }

  private onExited(s: Session): void {
    const run = this.runs.get(s.meta.id);
    this.findCodexConversation(s, true);
    if (!run) return;
    const endedAtOnce = s.exitCode !== 0 && /^Exited/.test(s.exitReason ?? '') && Date.now() - run.launchedAt < RESUME_FAILS_WITHIN_MS;
    if (awaitsOutcome(run)) return this.settle(s, run, endedAtOnce);
    if (run.form !== 'exact' || run.fellBack || !endedAtOnce) return;
    run.fellBack = true;
    void this.fallBack(s, run.maybeEmpty === true).catch((err: unknown) => this.opts.log.warn('could not launch the agent again', { id: s.meta.id, error: String(err) }));
  }

  /**
   * The agent could not continue that conversation. Nobody typed in it: it may never have had a
   * message, so start afresh with a new id, quietly. Otherwise it was deleted or moved, or the
   * agent cannot start at all: open the agent's list, let the UI say why, and keep the
   * conversation until the list has stayed up (see Run.forgetOnceUp).
   */
  private async fallBack(s: Session, empty: boolean): Promise<void> {
    const profile = this.opts.agents.get(s.meta.agentId);
    const recipe = this.recipeOf(s.meta);
    if (!profile || !recipe || (!empty && !recipe.list.length) || !fs.existsSync(s.meta.cwd)) return;
    const env = { ...(await this.opts.env.get()), ...(profile.env ?? {}) };
    if (this.sessions.get(s.meta.id) !== s || s.running || s.meta.archivedAt !== undefined) return;
    const previous = s.meta.conversation;
    const args = withoutConversationArgs(recipe, s.meta.args);
    const plan = empty ? this.fresh(recipe, args, 'nothing to continue yet: started again') : undefined;
    const launch = this.opts.agents.launchFor(profile, plan?.args ?? args, env, plan?.conversation ?? recipeArgs(recipe, 'list'));
    this.opts.log.info(empty ? 'nothing to resume; starting afresh' : 'resume failed at once; opening the conversation list', { id: s.meta.id });
    if (plan) s.meta.conversation = plan.state;
    else s.resumeFailedAt = Date.now();
    s.restart(launch, env, plan?.label ?? `that conversation could not be continued: choose it from ${profile.name}'s list`);
    this.runs.set(s.meta.id, {
      form: plan?.form ?? 'list',
      launchedAt: Date.now(),
      wrapped: typeof launch.args === 'string',
      fellBack: true,
      ...(plan ? { restoreIfFails: previous } : { forgetOnceUp: previous?.id }),
    });
    this.schedulePersist();
  }

  /**
   * The launch that followed a failed resume has stayed up, or it ended at once too: then the
   * agent could not start at all, whatever the conversation, and the conversation stays.
   */
  private settle(s: Session, run: Run, endedAtOnce: boolean): void {
    const { forgetOnceUp, restoreIfFails } = run;
    run.forgetOnceUp = undefined;
    run.restoreIfFails = undefined;
    if (endedAtOnce) {
      if (restoreIfFails) this.setConversation(s, restoreIfFails);
      this.opts.log.info('the agent ended at once again; its conversation is kept', { id: s.meta.id });
      return;
    }
    // The agent runs, so that conversation is gone; unless another one was chosen in the list meanwhile.
    if (forgetOnceUp !== undefined && s.meta.conversation?.id === forgetOnceUp) this.setConversation(s, { mayHaveContent: true });
  }

  /** A launch after a failed resume that is still running once that would have shown has stayed up. */
  private settleIfUp(s: Session, now: number): void {
    const run = this.runs.get(s.meta.id);
    if (run && awaitsOutcome(run) && now - run.launchedAt >= RESUME_FAILS_WITHIN_MS) this.settle(s, run, false);
  }

  // ------------------------------------------------------------------ plumbing

  private sessionOptions() {
    return {
      scrollback: this.opts.scrollback,
      snapshotScrollback: this.opts.snapshotScrollback,
      windowsBuild: this.opts.windowsBuild,
      log: this.opts.log,
    };
  }

  private track(session: Session): void {
    this.sessions.set(session.meta.id, session);
    session.resumeMode = () => this.resumeModeOf(session.meta);
    session.on('changed', () => {
      this.emit('session', session.info);
      this.schedulePersist();
    });
    session.on('exited', () => this.onExited(session));
    session.on('abandoned', () => {
      // An archived temporary session is being kept on purpose (its viewers left because it was archived).
      if (session.meta.archivedAt !== undefined) return;
      this.opts.log.info('ephemeral session has no viewers; removing', { id: session.meta.id });
      void this.remove(session.meta.id).catch(() => undefined);
    });
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.persistNow(false);
    }, 500);
  }

  private persistNow(shuttingDown: boolean): void {
    // Archived sessions are kept even if they were temporary: archiving means "keep this".
    const data: PersistedSession[] = [...this.sessions.values()]
      .filter((s) => s.meta.persistent || s.meta.archivedAt !== undefined)
      .map((s) => ({
        meta: s.meta,
        cols: s.cols,
        rows: s.rows,
        exitCode: s.exitCode,
        exitReason: s.exitReason,
        exitedAt: s.exitedAt,
        startedAt: s.startedAt,
        wasRunning: s.running || (shuttingDown && s.status !== 'exited'),
      }));
    // Most changes save nothing new (activity, title, viewers): the file is left alone then.
    const text = JSON.stringify(data);
    if (text === this.persisted && !shuttingDown) return;
    try {
      if (this.store.write(data)) this.persisted = text;
    } catch (err) {
      this.opts.log.warn('could not persist sessions', { error: String(err) });
    }
  }
}
