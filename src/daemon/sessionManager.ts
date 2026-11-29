import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { CreateSessionRequest, SessionInfo, UpdateSessionRequest } from '../shared/protocol.ts';
import type { AgentRegistry } from './agents.ts';
import { readJson, writeJsonAtomic } from './config.ts';
import type { EnvProvider } from './env.ts';
import { HttpError } from './http.ts';
import type { Logger } from './logger.ts';
import { Session, clampSize, type SessionMeta } from './session.ts';

interface PersistedSession {
  meta: SessionMeta;
  cols: number;
  rows: number;
  exitCode?: number;
  exitReason?: string;
  exitedAt?: number;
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
}

interface ManagerEvents {
  session: [SessionInfo];
  removed: [string];
}

const NAME_MAX = 80;

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const t = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return t ? t.slice(0, max) : undefined;
}

/**
 * Owns every session on this machine. Sessions live as long as this daemon process,
 * independent of any client: closing the UI or losing the network never stops them.
 */
export class SessionManager extends EventEmitter<ManagerEvents> {
  private readonly sessions = new Map<string, Session>();
  private readonly opts: SessionManagerOptions;
  private readonly file: string;
  private persistTimer?: NodeJS.Timeout;

  constructor(opts: SessionManagerOptions) {
    super();
    this.opts = opts;
    this.file = path.join(opts.dir, 'sessions.json');
  }

  /** Reload metadata from the previous daemon run; those programs are gone, so they show as exited. */
  load(): void {
    const saved = readJson<PersistedSession[]>(this.file) ?? [];
    for (const s of saved) {
      if (!s?.meta?.id || this.sessions.has(s.meta.id)) continue;
      const reason = s.wasRunning ? 'Ended because the Agent Control Center service stopped' : (s.exitReason ?? 'Exited');
      const session = new Session(s.meta, { cols: s.cols, rows: s.rows }, this.sessionOptions(), {
        exitReason: reason,
        exitCode: s.wasRunning ? undefined : s.exitCode,
        exitedAt: s.exitedAt ?? Date.now(),
      });
      this.track(session);
    }
    if (saved.length) this.opts.log.info('restored session records', { count: saved.length });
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
    let isDir = false;
    try {
      isDir = fs.statSync(cwd).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new HttpError(400, `Working directory does not exist: ${cwd}`, 'bad-cwd');
    const args = Array.isArray(req.args) ? req.args.filter((a) => typeof a === 'string').slice(0, 64) : [];

    const env = { ...(await this.opts.env.get()), ...(profile.env ?? {}) };
    const launch = this.opts.agents.launchFor(profile, args, env);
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
    };
    const size = clampSize({ cols: Number(req.cols) || 120, rows: Number(req.rows) || 32 });
    const session = new Session(meta, size, this.sessionOptions());
    this.track(session);
    try {
      session.start(launch, env);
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

  async restart(id: string): Promise<SessionInfo> {
    const s = this.get(id);
    if (s.running) throw new HttpError(409, 'Session is still running', 'session-running');
    const profile = this.opts.agents.get(s.meta.agentId);
    if (!profile) throw new HttpError(422, `Agent "${s.meta.agentId}" is no longer configured`, 'unknown-agent');
    if (!fs.existsSync(s.meta.cwd)) throw new HttpError(422, `Working directory no longer exists: ${s.meta.cwd}`, 'bad-cwd');
    const env = { ...(await this.opts.env.get()), ...(profile.env ?? {}) };
    const launch = this.opts.agents.launchFor(profile, s.meta.args, env);
    s.restart(launch, env);
    this.schedulePersist();
    return s.info;
  }

  async terminate(id: string): Promise<SessionInfo> {
    const s = this.get(id);
    await s.terminate('Terminated');
    this.schedulePersist();
    return s.info;
  }

  async remove(id: string): Promise<void> {
    const s = this.get(id);
    if (s.running) await s.terminate('Removed');
    this.sessions.delete(id);
    s.dispose();
    this.emit('removed', id);
    this.schedulePersist();
  }

  /** Daemon shutdown: end every program and remember the sessions for the next run. */
  async shutdown(): Promise<void> {
    const running = [...this.sessions.values()].filter((s) => s.running);
    this.persistNow(true);
    await Promise.allSettled(running.map((s) => s.terminate('Ended because the Agent Control Center service stopped')));
    for (const s of this.sessions.values()) s.dispose();
    if (this.persistTimer) clearTimeout(this.persistTimer);
  }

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
    session.on('changed', () => {
      this.emit('session', session.info);
      this.schedulePersist();
    });
    session.on('abandoned', () => {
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
    const data: PersistedSession[] = [...this.sessions.values()]
      .filter((s) => s.meta.persistent)
      .map((s) => ({
        meta: s.meta,
        cols: s.cols,
        rows: s.rows,
        exitCode: s.exitCode,
        exitReason: s.exitReason,
        exitedAt: s.exitedAt,
        wasRunning: s.running || (shuttingDown && s.status !== 'exited'),
      }));
    try {
      writeJsonAtomic(this.file, data);
    } catch (err) {
      this.opts.log.warn('could not persist sessions', { error: String(err) });
    }
  }
}
