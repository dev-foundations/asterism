// A list the service keeps in a file of its own: sessions.json and machines.json.
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './config.ts';
import type { Logger } from './logger.ts';

const errorCode = (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code;

/**
 * Only a file that does not exist is an empty list. A file that cannot be read, is not JSON
 * or is not a list is moved aside as `<name>.bad-<time>` before the list starts empty; one
 * with entries the caller cannot use is copied there before it is rewritten without them.
 * Either way a person can still recover what it held. A file that cannot be kept aside
 * (another program holds it) is never written over: each save tries again.
 */
export class SavedList {
  readonly file: string;
  private readonly name: string;
  private readonly log: Pick<Logger, 'error'>;
  /** What still has to happen to the file before it may be written over. */
  private pending?: { how: 'move' | 'copy'; reason: string; reported?: boolean };

  constructor(file: string, log: Pick<Logger, 'error'>) {
    this.file = file;
    this.name = path.basename(file);
    this.log = log;
  }

  /** The file's entries, unchecked: [] when it does not exist or could not be used. */
  read(): unknown[] {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return [];
      this.keepAside('move', `it could not be read (${errorCode(err) ?? String(err)})`);
      return [];
    }
    let data: unknown;
    try {
      // Windows PowerShell 5.1 writes UTF-8 with a BOM; JSON.parse rejects it.
      data = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
      this.keepAside('move', 'it is not valid JSON');
      return [];
    }
    if (!Array.isArray(data)) {
      this.keepAside('move', 'it is not a list');
      return [];
    }
    return data;
  }

  /** Some entries could not be used: the file is kept as it was before it is rewritten without them. */
  dropped(count: number, of: number): void {
    this.keepAside('copy', `${count} of its ${of} entries could not be used`);
  }

  /** Writes the list; false when the file could not be kept aside and so was left alone. */
  write(data: unknown): boolean {
    if (this.pending && !this.tryKeepAside()) return false;
    writeJsonAtomic(this.file, data);
    return true;
  }

  private keepAside(how: 'move' | 'copy', reason: string): void {
    this.pending = { how, reason };
    this.tryKeepAside();
  }

  private tryKeepAside(): boolean {
    const pending = this.pending!;
    const aside = `${this.file}.bad-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      if (pending.how === 'move') fs.renameSync(this.file, aside);
      else fs.copyFileSync(this.file, aside, fs.constants.COPYFILE_EXCL);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') {
        this.pending = undefined; // gone meanwhile: nothing left to keep
        return true;
      }
      if (!pending.reported) {
        pending.reported = true;
        this.log.error(`${this.name} could not be used, nor kept aside: it is left as it is, and nothing is saved to it until it can be`, { reason: pending.reason, error: String(err) });
      }
      return false;
    }
    this.pending = undefined;
    this.log.error(`${this.name} could not be used as it was: kept as ${path.basename(aside)}`, { reason: pending.reason });
    return true;
  }
}
