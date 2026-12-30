// One opt-in writer per workspace. Nothing touches disk until an operator command enables or reads it.
import { open, mkdir, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

export const APPROVAL_MAX_BYTES = 2 * 1024 * 1024;

export class ApprovalStore {
  private lease?: FileHandle;
  private chain: Promise<void> = Promise.resolve();
  private pending?: string;
  private writing = false;
  failures = 0;

  constructor(private readonly directory: string | undefined) {}

  private path(name: string): string {
    if (!this.directory) throw new Error('Open a workspace folder to use approval diagnostics.');
    return join(this.directory, name);
  }

  async acquire(): Promise<void> {
    if (this.lease) return;
    if (!this.directory) throw new Error('Open a workspace folder to use approval diagnostics.');
    await mkdir(this.directory, { recursive: true });
    try {
      this.lease = await open(this.path('capture.lock'), 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Approval diagnostics are locked by another window or a previous interrupted capture.');
      throw error;
    }
  }

  async read(): Promise<string | undefined> {
    const file = this.path('records.json');
    try {
      const handle = await open(file, 'r');
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > APPROVAL_MAX_BYTES) throw new Error('Approval diagnostic storage is invalid or too large.');
        const buffer = Buffer.alloc(APPROVAL_MAX_BYTES + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > APPROVAL_MAX_BYTES) throw new Error('Approval diagnostic storage is invalid or too large.');
        return buffer.toString('utf8', 0, bytesRead);
      } finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  // At most one asynchronous write and one replacement are held in memory.
  save(value: string): void {
    if (!this.lease || Buffer.byteLength(value, 'utf8') > APPROVAL_MAX_BYTES) { this.failures++; return; }
    this.pending = value;
    if (this.writing) return;
    this.writing = true;
    this.chain = this.chain.then(async () => {
      while (this.pending !== undefined) {
        const next = this.pending;
        this.pending = undefined;
        try {
          await writeFile(this.path('records.tmp'), next, { mode: 0o600 });
          await rename(this.path('records.tmp'), this.path('records.json'));
        } catch { this.failures++; }
      }
      this.writing = false;
    });
  }

  async clear(): Promise<void> {
    if (!this.lease) throw new Error('Enable approval diagnostics in this window before clearing.');
    this.pending = undefined;
    await this.chain;
    await rm(this.path('records.json'), { force: true });
    await rm(this.path('records.tmp'), { force: true });
  }

  async release(): Promise<void> {
    if (!this.lease) return;
    await this.chain;
    const lease = this.lease;
    this.lease = undefined;
    try { await lease.close(); } finally { await rm(this.path('capture.lock'), { force: true }); }
  }
}
