import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_BYTES = 5 * 1024 * 1024;

export interface LoggerOptions {
  file?: string;
  console?: boolean;
  level?: LogLevel;
}

/**
 * Small line logger. Never pass terminal content or tokens to it: logs stay on disk.
 */
interface LogSink {
  file?: string;
  console: boolean;
  level: LogLevel;
  bytes: number;
}

export class Logger {
  private readonly sink: LogSink;
  private readonly scope: string;

  constructor(opts: LoggerOptions = {}, scope = 'asterism', sink?: LogSink) {
    this.scope = scope;
    this.sink = sink ?? { file: opts.file, console: opts.console ?? false, level: opts.level ?? 'info', bytes: 0 };
    if (!sink && this.sink.file) {
      // Owner-only on macOS and Linux, like the data folder it is in (Windows ignores the mode).
      fs.mkdirSync(path.dirname(this.sink.file), { recursive: true, mode: 0o700 });
      try {
        this.sink.bytes = fs.statSync(this.sink.file).size;
      } catch {
        this.sink.bytes = 0;
      }
    }
  }

  child(scope: string): Logger {
    return new Logger({}, scope, this.sink);
  }

  debug(msg: string, data?: Record<string, unknown>): void {
    this.write('debug', msg, data);
  }
  info(msg: string, data?: Record<string, unknown>): void {
    this.write('info', msg, data);
  }
  warn(msg: string, data?: Record<string, unknown>): void {
    this.write('warn', msg, data);
  }
  error(msg: string, data?: Record<string, unknown>): void {
    this.write('error', msg, data);
  }

  private write(level: LogLevel, msg: string, data?: Record<string, unknown>): void {
    if (ORDER[level] < ORDER[this.sink.level]) return;
    const extra = data ? ' ' + safeJson(data) : '';
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${this.scope}] ${msg}${extra}\n`;
    if (this.sink.console) (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line);
    if (!this.sink.file) return;
    try {
      if (this.sink.bytes + line.length > MAX_BYTES) {
        fs.renameSync(this.sink.file, this.sink.file + '.1');
        this.sink.bytes = 0;
      }
      fs.appendFileSync(this.sink.file, line, { mode: 0o600 });
      this.sink.bytes += Buffer.byteLength(line);
    } catch {
      // Logging must never take the daemon down.
    }
  }
}

function safeJson(data: Record<string, unknown>): string {
  try {
    return JSON.stringify(data, (_k, v) => (v instanceof Error ? { message: v.message } : v));
  } catch {
    return '{}';
  }
}

export const silentLogger = new Logger({ console: false });
