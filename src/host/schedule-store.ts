import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSchedules, type ScheduledPrompt, type ScheduleRevision } from '../core/schedule';

export type StoredSchedule = ScheduledPrompt & ScheduleRevision;

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** One workspace's authoritative schedules. The Memento is read only for initial migration. */
export class ScheduleStore {
  private raw?: string;
  private entries: StoredSchedule[] = [];
  private readonly empty: StoredSchedule[] = [];

  constructor(private readonly directory: string | undefined, private readonly legacy: () => unknown = () => undefined) {}

  private load(file: string): StoredSchedule[] | undefined {
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
    if (this.raw === raw) return this.entries;
    const data = JSON.parse(raw);
    const entries = readSchedules(data?.entries);
    if (![1, 2, 3].includes(data?.version) || !Array.isArray(data.entries) || entries.length !== data.entries.length ||
        !entries.every((entry, index): entry is StoredSchedule => {
          if (entry.stop && data.version !== 3) return false;
          if (entry.repeat && (data.version === 1 || !entry.route || entry.status === 'submitted' || entry.status === 'missed')) return false;
          if (!entry.revision || (data.entries[index].route !== undefined && !entry.route)) return false;
          if (!entry.route) return true;
          if ((entry.uncertain || entry.status === 'sending') && !entry.messageID) return false;
          return !entry.messageID || entry.uncertain || (entry.status !== 'pending' && entry.status !== 'waiting');
        })) {
      throw new Error('Scheduled prompt storage is invalid. No prompts can be sent from it.');
    }
    this.raw = raw;
    return (this.entries = entries);
  }

  read(): StoredSchedule[] {
    if (!this.directory) return this.empty;
    const entries = this.load(join(this.directory, 'schedules.json'));
    if (entries) return entries;
    if (!readSchedules(this.legacy()).length) return this.empty;
    return this.update((current) => ({ result: current }));
  }

  /** Serialize the read, compare and replacement. Never hold the lock across an OpenCode call. */
  update<T>(change: (current: StoredSchedule[]) => { entries?: StoredSchedule[]; result: T }): T {
    if (!this.directory) throw new Error('Open a workspace folder to manage scheduled prompts.');
    mkdirSync(this.directory, { recursive: true });
    const file = join(this.directory, 'schedules.json');
    const lock = join(this.directory, 'schedules.lock');
    let fd: number;
    try {
      fd = openSync(lock, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new Error('Scheduled prompt storage is locked. Try again after the other window finishes.');
    }
    try {
      const saved = this.load(file);
      const current = saved ?? readSchedules(this.legacy()).map((entry) => ({ ...entry, revision: randomUUID(), route: undefined }));
      const next = change(current);
      if (!saved || next.entries) {
        const temp = join(this.directory, 'schedules.tmp');
        const entries = next.entries ?? current;
        // Older hosts must fail closed instead of silently dropping recurrence.
        const version = entries.some(entry => entry.stop) ? 3 : entries.some(entry => entry.repeat) ? 2 : 1;
        writeFileSync(temp, JSON.stringify({ version, entries }), { mode: 0o600, flush: true });
        renameSync(temp, file);
      }
      return next.result;
    } finally {
      closeSync(fd);
      // No expiry: a suspended writer still owns the lock. A crash here leaves storage blocked until recovery.
      rmSync(lock);
    }
  }
}
