// Step observations are structural only. Records carry classifications, counts and timing; never
// error bodies, messages, prompts, tool data, credentials or raw OpenCode identifiers.
import { randomUUID } from 'node:crypto';
import { open, mkdir, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { classifyProviderCongestion } from '../core/congestion';
import { classifyProviderError, type ProviderErrorCategory } from '../core/errors';
import { within } from './deadline';

export const STEP_MAX_BYTES = 256 * 1024;
export const STEP_MAX_RECORDS = 5000;

type Kind = 'succeeded' | 'failed' | 'interrupted' | 'retry';
type Provenance = 'measured-at-completed-step' | 'last-known-at-observation';

interface CacheTokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}

interface ContextUsage {
  provenance: Provenance;
  measured: number;
  limit: number;
  trigger?: number;
  cache?: { last?: CacheTokens; session?: CacheTokens };
}

export interface StepRow {
  at: number;
  session: string;
  kind: Kind;
  route?: { providerID: string; modelID: string };
  model?: { providerID: string; id: string; variant?: string };
  agent?: string;
  errorClass?: 'congestion' | ProviderErrorCategory | 'unclassified';
  status?: number;
  retryAttempt?: number;
  waitMs?: number;
  context?: ContextUsage | { unavailable: true };
  elapsedMs?: number;
  recovery?: { attempt: number; total: number };
}

export interface StepDiagnosticsOptions {
  now?: () => number;
  /** Reads the local preference at the point of use; anything but an explicit true stays off. */
  setting?: () => boolean;
  /** The connection's client, for one experimental context-usage read per recorded step. */
  client?: () => unknown;
}

const kinds: readonly Kind[] = ['succeeded', 'failed', 'interrupted', 'retry'];
const errorClasses: readonly ('congestion' | ProviderErrorCategory | 'unclassified')[] = [
  'congestion', 'unclassified', 'auth', 'rate_limit', 'quota', 'model_unavailable', 'timeout', 'connection', 'unsupported', 'server', 'provider_rejected', 'unknown',
];
const provenances: readonly Provenance[] = ['measured-at-completed-step', 'last-known-at-observation'];

const member = <T extends string>(value: unknown, choices: readonly T[]): value is T =>
  typeof value === 'string' && (choices as readonly string[]).includes(value);
const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const whole = (value: unknown): value is number => Number.isSafeInteger(value);
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const token = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const label = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;
const time = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 8640000000000000;

/** The newest suffix of whole rows that fits the byte ceiling; a row is never split. */
export function encodeStepRows(rows: readonly StepRow[], limit = STEP_MAX_BYTES): { data: string; evicted: number } {
  const encoded = rows.map((row) => JSON.stringify(row));
  let bytes = 2;
  let start = encoded.length;
  while (start > 0) {
    const next = Buffer.byteLength(encoded[start - 1], 'utf8') + (start < encoded.length ? 1 : 0);
    if (bytes + next > limit) break;
    bytes += next;
    start--;
  }
  return { data: `[${encoded.slice(start).join(',')}]`, evicted: start };
}

function readTokens(value: unknown): CacheTokens | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (!token(raw.input) || !token(raw.cacheRead) || !token(raw.cacheWrite)) return undefined;
  return { input: raw.input, cacheRead: raw.cacheRead, cacheWrite: raw.cacheWrite };
}

/** Reconstruct each field, so even a malformed or hostile file cannot inject arbitrary rows. */
function readRow(input: unknown): StepRow | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const r = input as Record<string, unknown>;
  if (!time(r.at) || !uuid(r.session) || !member(r.kind, kinds)) return;
  const row: StepRow = { at: r.at, session: r.session, kind: r.kind };
  if (r.route !== undefined) {
    const route = r.route as Record<string, unknown>;
    if (!route || typeof route !== 'object' || !label(route.providerID) || !label(route.modelID)) return;
    row.route = { providerID: route.providerID, modelID: route.modelID };
  }
  if (r.model !== undefined) {
    const model = r.model as Record<string, unknown>;
    if (!model || typeof model !== 'object' || !label(model.providerID) || !label(model.id)) return;
    if (model.variant !== undefined && !label(model.variant)) return;
    row.model = { providerID: model.providerID, id: model.id, ...(model.variant !== undefined ? { variant: model.variant } : {}) };
  }
  if (r.agent !== undefined) { if (!label(r.agent)) return; row.agent = r.agent; }
  if (r.errorClass !== undefined) { if (!member(r.errorClass, errorClasses)) return; row.errorClass = r.errorClass; }
  if (r.status !== undefined) { if (!whole(r.status)) return; row.status = r.status; }
  if (r.retryAttempt !== undefined) { if (!count(r.retryAttempt)) return; row.retryAttempt = r.retryAttempt; }
  if (r.waitMs !== undefined) { if (!positive(r.waitMs)) return; row.waitMs = r.waitMs; }
  if (r.elapsedMs !== undefined) { if (!count(r.elapsedMs)) return; row.elapsedMs = r.elapsedMs; }
  if (r.recovery !== undefined) {
    const recovery = r.recovery as Record<string, unknown>;
    if (!recovery || typeof recovery !== 'object' || !positive(recovery.attempt) || !positive(recovery.total)) return;
    row.recovery = { attempt: recovery.attempt, total: recovery.total };
  }
  if (r.context !== undefined) {
    const context = r.context as Record<string, unknown>;
    if (!context || typeof context !== 'object') return;
    if (context.unavailable === true) {
      row.context = { unavailable: true };
    } else {
      if (!member(context.provenance, provenances) || !token(context.measured) || !token(context.limit)) return;
      const usage: ContextUsage = { provenance: context.provenance, measured: context.measured, limit: context.limit };
      if (context.trigger !== undefined) { if (!token(context.trigger)) return; usage.trigger = context.trigger; }
      if (context.cache !== undefined) {
        const cache = context.cache as Record<string, unknown>;
        if (!cache || typeof cache !== 'object') return;
        const last = readTokens(cache.last);
        const session = readTokens(cache.session);
        if (!last && !session && (cache.last !== undefined || cache.session !== undefined)) return;
        if (last || session) usage.cache = { ...(last ? { last } : {}), ...(session ? { session } : {}) };
      }
      row.context = usage;
    }
  }
  return row;
}

/** One opt-in writer per workspace. Nothing touches disk until capture is enabled. */
class StepStore {
  private lease?: FileHandle;
  private chain: Promise<void> = Promise.resolve();
  private pending?: string;
  private writing = false;
  failures = 0;

  constructor(private readonly directory: string | undefined) {}

  private path(name: string): string {
    if (!this.directory) throw new Error('Open a workspace folder to use step diagnostics.');
    return join(this.directory, name);
  }

  async acquire(): Promise<void> {
    if (this.lease) return;
    if (!this.directory) throw new Error('Open a workspace folder to use step diagnostics.');
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      this.lease = await open(this.path('capture.lock'), 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Step diagnostics are locked by another window or a previous interrupted capture.');
      throw error;
    }
  }

  async read(): Promise<string | undefined> {
    const file = this.path('records.json');
    try {
      const handle = await open(file, 'r');
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > STEP_MAX_BYTES) throw new Error('Step diagnostic storage is invalid or too large.');
        const buffer = Buffer.alloc(STEP_MAX_BYTES + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > STEP_MAX_BYTES) throw new Error('Step diagnostic storage is invalid or too large.');
        return buffer.toString('utf8', 0, bytesRead);
      } finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  // At most one asynchronous write and one replacement are held in memory.
  save(value: string): void {
    if (!this.lease || Buffer.byteLength(value, 'utf8') > STEP_MAX_BYTES) { this.failures++; return; }
    this.pending = value;
    if (this.writing) return;
    this.writing = true;
    this.chain = this.chain.then(async () => {
      while (this.pending !== undefined) {
        const next = this.pending;
        this.pending = undefined;
        try {
          // Remove any pre-existing tmp (including a stale symlink) and create ours exclusively.
          await rm(this.path('records.tmp'), { force: true });
          await writeFile(this.path('records.tmp'), next, { mode: 0o600, flag: 'wx' });
          await rename(this.path('records.tmp'), this.path('records.json'));
        } catch { this.failures++; }
      }
      this.writing = false;
    });
  }

  async clear(): Promise<void> {
    if (!this.lease) throw new Error('Enable step diagnostics in this window before clearing.');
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

interface Tracked {
  model?: { providerID: string; id: string; variant?: string };
  agent?: string;
  stepAt?: number;
}

export class StepDiagnostics {
  private active = false;
  /** Which control enabled capture: an explicit command, or the local preference. */
  private origin: 'command' | 'flag' | undefined;
  private generation = 0;
  private rows: StepRow[] = [];
  private readonly pseudonyms = new Map<string, string>();
  private readonly tracked = new Map<string, Tracked>();
  /** Active congestion-recovery continuation per session, from structural synthetic metadata. */
  private readonly recoveryActive = new Map<string, { attempt: number; total: number }>();
  private dropped = 0;
  private scheduled?: ReturnType<typeof setImmediate>;
  private enabling = false;
  /** Set after an explicit disable, until the preference is seen off, so Disable is not undone by it. */
  private suppressFlag = false;
  private clearing = false;
  private dirtyDuringClear = false;

  constructor(private readonly directory: string | undefined, private readonly options: StepDiagnosticsOptions = {}) {}

  get enabled(): boolean { return this.active; }
  get storageFailures(): number { return this.store.failures; }
  get droppedRows(): number { return this.dropped; }
  private get store(): StepStore { return (this.storeRef ??= new StepStore(this.directory)); }
  private storeRef?: StepStore;

  private now(): number { return this.options.now?.() ?? Date.now(); }

  private setting(): boolean {
    try { return this.options.setting?.() === true; } catch { return false; }
  }

  /** Capture runs only while enabled; the preference can arm capture by itself and disarms its own. */
  private gate(): boolean {
    const flag = this.setting();
    if (this.active) {
      if (this.origin === 'flag' && !flag) {
        this.active = false;
        this.origin = undefined;
        this.generation++;
        void this.disable().catch(() => {});
        return false;
      }
      return true;
    }
    if (flag && !this.suppressFlag && !this.enabling) {
      this.enabling = true;
      void this.enable()
        .then(() => { if (this.active) this.origin = 'flag'; })
        .catch(() => { this.suppressFlag = true; })
        .finally(() => { this.enabling = false; });
    } else if (!flag) {
      this.suppressFlag = false;
    }
    return false;
  }

  async enable(): Promise<void> {
    if (this.active) return;
    const store = this.store;
    const generation = this.generation;
    await store.acquire();
    try {
      const raw = await store.read();
      let existing: unknown[] = [];
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed) || parsed.length > STEP_MAX_RECORDS) throw new Error('Step diagnostic storage is invalid.');
        existing = parsed;
      }
      // A disable or clear that landed while the lock was being taken must not be undone.
      if (generation !== this.generation) throw new Error('Step diagnostics were disabled while enabling.');
      this.rows = existing.flatMap((item) => { const row = readRow(item); if (!row) this.dropped++; return row ? [row] : []; });
      this.generation++;
      this.active = true;
      this.origin = 'command';
      this.suppressFlag = false;
    } catch (error) { await store.release(); throw error; }
  }

  async disable(): Promise<void> {
    this.enabling = false;
    if (!this.active && !this.storeRef) return;
    if (this.scheduled) { clearImmediate(this.scheduled); this.scheduled = undefined; this.flush(); }
    this.active = false;
    this.origin = undefined;
    // An explicit stop is not undone by a preference that is still on; it re-arms once the
    // preference has been seen off, or after the next explicit enable.
    this.suppressFlag = true;
    this.generation++;
    this.tracked.clear();
    this.recoveryActive.clear();
    await this.store.release();
  }

  async clear(): Promise<void> {
    const wasActive = this.active;
    if (!wasActive) await this.store.acquire();
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = undefined;
    this.active = wasActive;
    this.generation++;
    this.tracked.clear();
    this.recoveryActive.clear();
    this.rows = [];
    this.dropped = 0;
    this.clearing = true;
    this.dirtyDuringClear = false;
    try { await this.store.clear(); } finally {
      this.clearing = false;
      if (wasActive && this.dirtyDuringClear) this.persist();
      if (!wasActive) await this.store.release();
    }
  }

  private persist(): void {
    if (this.clearing) { this.dirtyDuringClear = true; return; }
    if (this.scheduled) return;
    this.scheduled = setImmediate(() => { this.scheduled = undefined; if (this.active) this.flush(); });
  }

  private flush(): void {
    // This runs outside event handling. Rows contain fixed allowlisted fields only.
    try {
      const { data, evicted } = encodeStepRows(this.rows);
      if (evicted) this.rows.splice(0, evicted);
      this.store.save(data);
    } catch { this.dropped++; }
  }

  private pseudonym(sessionID: string): string {
    let session = this.pseudonyms.get(sessionID);
    if (!session) {
      session = randomUUID();
      if (this.pseudonyms.size >= STEP_MAX_RECORDS) this.pseudonyms.clear();
      this.pseudonyms.set(sessionID, session);
    }
    return session;
  }

  /** Observes session events once per Hub event, strictly observationally. */
  observe(type: string, raw: unknown): void {
    if (!this.gate()) return;
    try {
      if (!raw || typeof raw !== 'object') return;
      const data = raw as Record<string, any>;
      switch (type) {
        case 'session.step.started': {
          const sessionID = data.sessionID;
          if (typeof sessionID !== 'string' || !sessionID) return;
          const tracked = this.tracked.get(sessionID) ?? {};
          const model = data.model;
          tracked.model = model && typeof model === 'object' && typeof model.providerID === 'string' && typeof model.id === 'string' &&
            (model.variant === undefined || typeof model.variant === 'string') && model.providerID.length <= 256 && model.id.length <= 256 &&
            (model.variant === undefined || model.variant.length <= 256)
            ? { providerID: model.providerID, id: model.id, ...(model.variant !== undefined ? { variant: model.variant } : {}) }
            : undefined;
          tracked.agent = typeof data.agent === 'string' && data.agent.length > 0 && data.agent.length <= 256 ? data.agent : undefined;
          tracked.stepAt = this.now();
          if (this.tracked.size >= STEP_MAX_RECORDS) this.tracked.clear();
          this.tracked.set(sessionID, tracked);
          return;
        }
        case 'session.synthetic': {
          const sessionID = data.sessionID;
          const ignition = data.metadata?.ignition;
          const recovery = ignition && typeof ignition === 'object' && ignition.congestionRecovery === true ? ignition : undefined;
          if (typeof sessionID !== 'string' || !sessionID || !recovery) return;
          const attempt = recovery.attempt;
          const total = recovery.total;
          if (!positive(attempt) || !positive(total)) return;
          if (this.recoveryActive.size >= STEP_MAX_RECORDS) this.recoveryActive.clear();
          this.recoveryActive.set(sessionID, { attempt, total });
          return;
        }
        case 'session.execution.succeeded': return this.record(data, 'succeeded');
        case 'session.execution.failed': return this.record(data, 'failed');
        case 'session.execution.interrupted': return this.record(data, 'interrupted');
        case 'session.retry.scheduled': return this.record(data, 'retry');
        default: return;
      }
    } catch { this.dropped++; }
  }

  private errorFacts(error: unknown): { errorClass: StepRow['errorClass']; waitMs?: number; status?: number } {
    const facts = (errorClass: StepRow['errorClass']): { errorClass: StepRow['errorClass']; waitMs?: number; status?: number } => {
      const result: { errorClass: StepRow['errorClass']; status?: number } = { errorClass };
      const status = (error as { status?: unknown })?.status;
      if (whole(status)) result.status = status;
      return result;
    };
    const congestion = classifyProviderCongestion(error);
    if (congestion) return { ...facts('congestion'), waitMs: congestion.waitMs };
    if (!error || typeof error !== 'object') return facts('unclassified');
    return facts(classifyProviderError(error).category);
  }

  private record(data: Record<string, any>, kind: Kind): void {
    const sessionID = data.sessionID;
    if (typeof sessionID !== 'string' || !sessionID) { this.dropped++; return; }
    const tracked = this.tracked.get(sessionID);
    const at = this.now();
    // Every failed or retrying step carries a classification; a succeeded or interrupted one never does.
    const facts: { errorClass?: StepRow['errorClass']; waitMs?: number; status?: number } = kind === 'failed' || kind === 'retry'
      ? this.errorFacts(data.error)
      : {};
    const recovery = this.recoveryActive.get(sessionID);
    const row: StepRow = {
      at,
      session: this.pseudonym(sessionID),
      kind,
      ...(tracked?.model ? { route: { providerID: tracked.model.providerID, modelID: tracked.model.id }, model: { ...tracked.model } } : {}),
      ...(tracked?.agent ? { agent: tracked.agent } : {}),
      ...(facts.errorClass !== undefined ? { errorClass: facts.errorClass } : {}),
      ...(facts.waitMs !== undefined ? { waitMs: facts.waitMs } : {}),
      ...(facts.status !== undefined ? { status: facts.status } : {}),
      ...(kind === 'retry' && count(data.attempt) ? { retryAttempt: data.attempt } : {}),
      // elapsedMs runs from the prior step.started host receipt, so a retry row's spans the scheduling delay; waitMs is the provider's wait signal.
      ...(tracked?.stepAt !== undefined ? { elapsedMs: Math.max(0, at - tracked.stepAt) } : {}),
      ...(recovery ? { recovery: { attempt: recovery.attempt, total: recovery.total } } : {}),
    };
    // An interrupted or succeeded step has just completed; a failed or retrying one has not, so the
    // reading below can only reflect the last completed step and never the rejected request.
    const provenance: Provenance = kind === 'failed' || kind === 'retry' ? 'last-known-at-observation' : 'measured-at-completed-step';
    const generation = this.generation;
    const finish = (context: StepRow['context']) => {
      if (!this.active || generation !== this.generation) return;
      row.context = context;
      if (this.rows.length >= STEP_MAX_RECORDS) this.rows.splice(0, this.rows.length - STEP_MAX_RECORDS + 1);
      this.rows.push(row);
      this.persist();
    };
    void this.pullContext(sessionID, provenance).then(finish, () => finish({ unavailable: true }));
    if (kind !== 'retry') this.recoveryActive.delete(sessionID);
  }

  /** One experimental context-usage read per recorded step; anything unusable is explicit. */
  private async pullContext(sessionID: string, provenance: Provenance): Promise<StepRow['context']> {
    const client = this.options.client?.() as any;
    if (!client?.experimental?.session?.contextUsage) throw new Error('unavailable');
    const usage = await client.experimental.session.contextUsage({ sessionID }, within());
    const window = usage?.window;
    if (!(window?.limit > 0) || !(window?.measured > 0)) throw new Error('unavailable');
    const last = readTokens(usage?.cache?.last);
    const session = readTokens(usage?.cache?.session);
    return {
      provenance,
      measured: Number(window.measured),
      limit: Number(window.limit),
      ...(window.compactionTrigger > 0 ? { trigger: Number(window.compactionTrigger) } : {}),
      ...(last || session ? { cache: { ...(last ? { last } : {}), ...(session ? { session } : {}) } } : {}),
    };
  }
}
