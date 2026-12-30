// Approval observations are structural only. Runtime identifiers and resource text never enter records.
import { randomUUID } from 'node:crypto';
import { ApprovalStore, APPROVAL_MAX_BYTES } from './approval-store';

type Action = 'shell' | 'read' | 'edit' | 'external_directory' | 'other';
type Operation = 'select-first' | 'select' | 'git-status' | 'git-diff' | 'search' | 'other';
type Reply = 'once' | 'always' | 'reject';
type Decision = Reply | 'session' | 'automatic';
type Attempt = 'none' | 'pending' | 'acknowledged' | 'failed' | 'ambiguous';
type Discovery = 'event' | 'list' | 'reply-only';

export interface ApprovalRecord {
  id: string;
  session: string;
  seen: number;
  resolved?: number;
  discovery: Discovery;
  /** True when only an authorized local reply attempt has been observed. */
  skeletal?: boolean;
  gap: boolean;
  missing: boolean;
  action: Action;
  operations: Operation[];
  resources: number;
  duplicates: number;
  truncated: boolean;
  save: boolean;
  required: boolean;
  source: 'tool' | 'unknown';
  worker: 'subagent' | 'unknown';
  reply?: Reply;
  decision?: Decision;
  attempt: Attempt;
}

// Only bounded identifiers and already-classified fields can enter the deferred list queue.
interface ProjectedRequest {
  id: string; sessionID: string; action: Action; operations: Operation[]; resources: number; duplicates: number;
  truncated: boolean; save: boolean; required: boolean; source: 'tool' | 'unknown'; worker: 'subagent' | 'unknown';
}

const actions = ['shell', 'read', 'edit', 'external_directory', 'other'] as const;
const operations = ['select-first', 'select', 'git-status', 'git-diff', 'search', 'other'] as const;
const replies = ['once', 'always', 'reject'] as const;
const decisions = ['once', 'always', 'reject', 'session', 'automatic'] as const;
const attempts = ['none', 'pending', 'acknowledged', 'failed', 'ambiguous'] as const;
const discoveries = ['event', 'list', 'reply-only'] as const;
const member = <T extends string>(value: unknown, choices: readonly T[]): value is T => typeof value === 'string' && (choices as readonly string[]).includes(value);
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 10000;
const time = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 8640000000000000;

/** Reconstruct every field: even a malformed or hostile file cannot inject arbitrary strings. */
function readRecord(input: unknown): ApprovalRecord | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const r = input as Record<string, unknown>;
  if (!uuid(r.id) || !uuid(r.session) || !time(r.seen) || (r.resolved !== undefined && !time(r.resolved)) ||
      !member(r.discovery, discoveries) || (r.skeletal !== undefined && typeof r.skeletal !== 'boolean') || typeof r.gap !== 'boolean' || typeof r.missing !== 'boolean' || !member(r.action, actions) ||
      !Array.isArray(r.operations) || r.operations.length > operations.length || !r.operations.every((op) => member(op, operations)) ||
      !count(r.resources) || !count(r.duplicates) || typeof r.truncated !== 'boolean' || typeof r.save !== 'boolean' ||
      typeof r.required !== 'boolean' || !member(r.source, ['tool', 'unknown'] as const) ||
      !member(r.worker, ['subagent', 'unknown'] as const) || (r.reply !== undefined && !member(r.reply, replies)) ||
      (r.decision !== undefined && !member(r.decision, decisions)) || !member(r.attempt, attempts)) return;
  return { id: r.id, session: r.session, seen: r.seen, ...(r.resolved !== undefined ? { resolved: r.resolved as number } : {}),
    discovery: r.discovery, ...(r.skeletal === true ? { skeletal: true } : {}), gap: r.gap, missing: r.missing, action: r.action, operations: [...new Set(r.operations as Operation[])],
    resources: r.resources, duplicates: r.duplicates, truncated: r.truncated, save: r.save, required: r.required,
    source: r.source, worker: r.worker, ...(r.reply !== undefined ? { reply: r.reply as Reply } : {}),
    ...(r.decision !== undefined ? { decision: r.decision as Decision } : {}), attempt: r.attempt };
}

function classify(value: string): Operation {
  // Whole-resource matches only. Do not parse or retain unknown commands, program names or arguments.
  if (/^\s*select-object\s+-first\s+\d{1,4}\s*$/i.test(value)) return 'select-first';
  if (/^\s*select-object\s*$/i.test(value)) return 'select';
  if (/^\s*git\s+status\s*$/i.test(value)) return 'git-status';
  if (/^\s*git\s+diff\s*$/i.test(value)) return 'git-diff';
  if (/^\s*(?:rg|grep)\s*$/i.test(value)) return 'search';
  return 'other';
}

const validId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 1024;

function project(input: any, subagent: boolean): ProjectedRequest | undefined {
  if (!validId(input?.id) || !validId(input?.sessionID)) return;
  const all = Array.isArray(input.resources) ? input.resources : [];
  const inspected = all.slice(0, 16).filter((entry: unknown): entry is string => typeof entry === 'string' && entry.length <= 256);
  return {
    id: input.id, sessionID: input.sessionID, action: member(input.action, actions) ? input.action : 'other',
    operations: [...new Set<Operation>(inspected.map(classify))], resources: Math.min(all.length, 10000),
    duplicates: inspected.length - new Set(inspected).size, truncated: all.length !== inspected.length,
    save: Array.isArray(input.save) && input.save.length > 0, required: input.metadata?.required === true || input.required === true,
    source: input.source?.type === 'tool' || input.toolSource === true ? 'tool' : 'unknown', worker: subagent ? 'subagent' : 'unknown',
  };
}

/** Encode each record once, retaining the newest suffix within the byte ceiling. */
export function encodeApprovalSnapshot(records: readonly ApprovalRecord[], limit = APPROVAL_MAX_BYTES): { data: string; evicted: number } {
  const encoded = records.map((record) => JSON.stringify(record));
  const header = '{"version":1,"records":[';
  const footer = ']}';
  let bytes = Buffer.byteLength(header + footer, 'utf8');
  let start = encoded.length;
  while (start > 0) {
    const next = Buffer.byteLength(encoded[start - 1], 'utf8') + (start < encoded.length ? 1 : 0);
    if (bytes + next > limit) break;
    bytes += next;
    start--;
  }
  return { data: header + encoded.slice(start).join(',') + footer, evicted: start };
}

export class ApprovalDiagnostics {
  private active = false;
  private generation = 0;
  private records: ApprovalRecord[] = [];
  private requests = new Map<string, ApprovalRecord>();
  private recordKeys = new WeakMap<ApprovalRecord, string>();
  private sessions = new Map<string, string>();
  private dropped = 0;
  private evicted = 0;
  private malformed = 0;
  private scheduled?: ReturnType<typeof setImmediate>;
  private listPending = false;
  private clearing = false;
  private dirtyDuringClear = false;

  constructor(private readonly store: ApprovalStore) {}
  get enabled(): boolean { return this.active; }

  async enable(): Promise<void> {
    if (this.active) return;
    await this.store.acquire();
    try {
      const raw = await this.store.read();
      let existing: unknown[] = [];
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1 || !Array.isArray((parsed as { records?: unknown }).records)) throw new Error('Approval diagnostic storage is invalid.');
        existing = (parsed as { records: unknown[] }).records;
        if (existing.length > 5000) throw new Error('Approval diagnostic storage is invalid.');
      }
      this.records = existing.flatMap((item) => { const record = readRecord(item); if (!record) this.malformed++; return record ? [record] : []; });
      this.generation++;
      this.active = true;
    } catch (error) { await this.store.release(); throw error; }
  }

  async disable(): Promise<void> {
    this.disconnect();
    if (this.scheduled) { clearImmediate(this.scheduled); this.scheduled = undefined; this.flush(); }
    this.active = false;
    this.generation++;
    this.listPending = false;
    this.requests.clear();
    this.sessions.clear();
    await this.store.release();
  }

  async clear(): Promise<void> {
    const wasActive = this.active;
    if (!wasActive) await this.store.acquire();
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = undefined;
    this.active = wasActive;
    this.generation++;
    this.listPending = false;
    this.requests.clear(); this.sessions.clear(); this.records = [];
    this.dropped = this.evicted = this.malformed = 0;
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
    // This runs outside approval handling. Records contain fixed fields only.
    try {
      const { data, evicted } = encodeApprovalSnapshot(this.records);
      if (evicted) this.evict(evicted);
      this.store.save(data);
    } catch { this.dropped++; }
  }

  private evict(count = 1): void {
    for (const record of this.records.splice(0, count)) {
      const key = this.recordKeys.get(record);
      if (key && this.requests.get(key) === record) this.requests.delete(key);
      this.evicted++;
    }
  }

  private key(session: string, id: string): string { return JSON.stringify([session, id]); }
  has(session: unknown, id: unknown): boolean { return this.active && validId(session) && validId(id) && this.requests.has(this.key(session, id)); }

  observe(input: any, discovery: 'event' | 'list', subagent = false): void {
    if (!this.active) return;
    try {
      const safe = project(input, subagent);
      if (!safe) { this.dropped++; return; }
      this.observeProjected(safe, discovery);
    } catch { this.dropped++; }
  }

  private observeProjected(input: ProjectedRequest, discovery: 'event' | 'list'): void {
      const key = this.key(input.sessionID, input.id);
      const existing = this.requests.get(key);
      if (existing) {
        if (existing.discovery === 'reply-only' || existing.skeletal) {
          const lateReplyOnly = existing.discovery === 'reply-only';
          Object.assign(existing, { ...(lateReplyOnly ? { discovery, seen: Date.now(), gap: true } : {}), skeletal: false, action: input.action, operations: input.operations,
            resources: input.resources, duplicates: input.duplicates, truncated: input.truncated, save: input.save,
            required: input.required, source: input.source, worker: input.worker });
          this.persist();
        } else if (existing.worker === 'unknown' && input.worker === 'subagent') {
          existing.worker = 'subagent'; this.persist();
        }
        return;
      }
      if (this.records.length >= 5000) this.evict();
      let session = this.sessions.get(input.sessionID);
      if (!session) { session = randomUUID(); if (this.sessions.size >= 5000) this.sessions.clear(); this.sessions.set(input.sessionID, session); }
      const record: ApprovalRecord = {
        id: randomUUID(), session, seen: Date.now(), discovery, gap: false, missing: false, action: input.action,
        operations: input.operations, resources: input.resources, duplicates: input.duplicates, truncated: input.truncated,
        save: input.save, required: input.required, source: input.source, worker: input.worker, attempt: 'none',
      };
      this.records.push(record); this.requests.set(key, record); this.recordKeys.set(record, key); this.persist();
  }

  reply(session: unknown, id: unknown, reply: unknown): void {
    if (!this.active || !validId(session) || !validId(id) || !member(reply, replies)) return;
    try {
      let record = this.requests.get(this.key(session, id));
      if (!record) {
        this.observe({ sessionID: session, id }, 'list');
        record = this.requests.get(this.key(session, id));
        if (!record) return;
        record.discovery = 'reply-only';
      }
      if (record.resolved !== undefined) return;
      record.reply = reply; record.resolved = Date.now(); this.persist();
    } catch { this.dropped++; }
  }

  attempt(session: string, id: string, decision: Decision): ((result: 'acknowledged' | 'failed') => void) | undefined {
    if (!this.active) return;
    try {
      if (!validId(session) || !validId(id)) { this.dropped++; return; }
      let record = this.requests.get(this.key(session, id));
      if (!record) {
        this.observe({ sessionID: session, id }, 'list');
        record = this.requests.get(this.key(session, id));
        if (!record) { this.dropped++; return; }
        record.skeletal = true;
      } else if (record.discovery === 'reply-only') {
        record.discovery = 'list'; record.skeletal = true; record.gap = true; record.seen = Date.now();
      }
      const generation = this.generation;
      if (record.attempt !== 'none') { record.attempt = 'ambiguous'; this.persist(); return; }
      record.attempt = 'pending'; record.decision = decision; this.persist();
      return (result) => { try { if (this.active && generation === this.generation && record.attempt === 'pending') { record.attempt = result; this.persist(); } } catch { this.dropped++; } };
    } catch { this.dropped++; return; }
  }

  disconnect(): void {
    if (!this.active) return;
    try { for (const record of this.requests.values()) if (!record.resolved || record.attempt === 'failed') record.gap = true; this.persist(); } catch { this.dropped++; }
  }

  /** List observations never run in the approval reconciliation path. One bounded list at a time. */
  queueList(list: readonly any[], started: number, isSubagent: (sessionID: string) => boolean): void {
    if (!this.active) return;
    try {
      if (this.listPending) { this.dropped++; return; }
      const snapshot: ProjectedRequest[] = [];
      const inspected = Math.min(list.length, 25);
      let complete = list.length === inspected;
      for (let i = 0; i < inspected; i++) {
        const candidate = list[i];
        const safe = project(candidate, isSubagent(candidate?.sessionID));
        if (safe) snapshot.push(safe); else { this.dropped++; complete = false; }
      }
      if (!complete) this.dropped += Math.max(0, list.length - inspected);
      this.listPending = true;
      this.scheduleList(snapshot, started, complete, this.generation);
    } catch { this.listPending = false; this.dropped++; }
  }

  private scheduleList(snapshot: ProjectedRequest[], started: number, complete: boolean, generation: number): void {
    setImmediate(() => {
      try {
        if (!this.active || generation !== this.generation) return;
        for (const request of snapshot) this.observeProjected(request, 'list');
        if (complete) this.reconcile(snapshot, started);
        this.listPending = false;
      } catch { this.dropped++; this.listPending = false; }
    });
  }

  reconcile(list: readonly any[], started: number): void {
    if (!this.active) return;
    try {
      // Never make absence claims from an oversized snapshot we did not inspect in full.
      if (list.length > 5000) { this.dropped++; return; }
      const present = new Set<string>();
      for (const item of list) if (validId(item?.sessionID) && validId(item?.id)) present.add(this.key(item.sessionID, item.id));
      let changed = false;
      for (const [key, record] of this.requests) {
        if ((!record.resolved || record.attempt === 'failed') && record.seen < started && !present.has(key) && !record.missing) { record.missing = true; changed = true; }
      }
      if (changed) this.persist();
    } catch { this.dropped++; }
  }

  async summary(): Promise<string> {
    let records = this.records;
    let malformedInSnapshot = 0;
    if (!this.active) {
      const raw = await this.store.read();
      if (!raw) return 'No approval diagnostics have been retained.';
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1 || !Array.isArray((parsed as { records?: unknown }).records) || (parsed as { records: unknown[] }).records.length > 5000) throw new Error('Approval diagnostic storage is invalid.');
      records = (parsed as { records: unknown[] }).records.flatMap((value) => { const r = readRecord(value); if (!r) malformedInSnapshot++; return r ? [r] : []; });
    }
    const tally = (name: string, values: string[]) => `${name}: ${Object.entries(values.reduce<Record<string, number>>((acc, x) => { acc[x] = (acc[x] ?? 0) + 1; return acc; }, {})).map(([key, n]) => `${key}=${n}`).join(', ') || 'none'}`;
    const requests = records.filter((r) => r.discovery !== 'reply-only');
    const detailed = requests.filter((r) => !r.skeletal);
    const waits = requests.filter((r) => r.discovery === 'event' && !r.gap && !r.missing && r.resolved !== undefined && r.attempt !== 'failed' && r.attempt !== 'pending' && r.attempt !== 'ambiguous').map((r) => Math.max(0, r.resolved! - r.seen)).sort((a, b) => a - b);
    const origin = (r: ApprovalRecord) => r.reply && r.attempt === 'acknowledged' && (r.decision === r.reply || (r.reply === 'once' && (r.decision === 'session' || r.decision === 'automatic'))) ? `correlated-${r.decision}` : r.reply ? 'unknown-origin' : 'unresolved';
    return [
      'Approval diagnostics (local, structural only)', ...(!this.active ? ['Retained snapshot only; another window may be capturing and this summary may be stale.'] : []),
      `Retained request observations: ${requests.length}; reply-only observations: ${records.length - requests.length}; invalid records omitted from this snapshot: ${malformedInSnapshot}`,
      `Request observations without structural details: ${requests.length - detailed.length}`,
      tally('Request actions', detailed.map((r) => r.action)), tally('Request operation categories', detailed.flatMap((r) => r.operations)),
      tally('Observed reply / correlated local decision', records.map(origin)), tally('Observed replies (origin may be unknown)', records.flatMap((r) => r.reply ? [r.reply] : [])),
      tally('Acknowledged local decisions (independent of observed reply)', records.flatMap((r) => r.attempt === 'acknowledged' && r.decision ? [r.decision] : [])),
      tally('Local reply attempts', records.map((r) => r.attempt)), tally('Discovery', records.map((r) => r.discovery)),
      tally('Worker attribution for request observations', requests.map((r) => r.worker)),
      `Requests with persistence offered: ${detailed.filter((r) => r.save).length}; reported required flag: ${detailed.filter((r) => r.required).length}`,
      `Associated resource count: ${detailed.reduce((sum, r) => sum + r.resources, 0)}; duplicates inspected: ${detailed.reduce((sum, r) => sum + r.duplicates, 0)}; truncated requests: ${detailed.filter((r) => r.truncated).length}`,
      `Observed ask-to-reply event latency (no observed gap or failed local attempt): ${waits.length}${waits.length ? `; median ${waits[Math.floor(waits.length / 2)]} ms; maximum ${waits[waits.length - 1]} ms` : ''}`,
      `Partial or interrupted requests: ${requests.filter((r) => r.discovery !== 'event' || r.gap || r.missing || !r.resolved || r.attempt === 'failed' || r.attempt === 'pending' || r.attempt === 'ambiguous').length}; absent from a later list after an incomplete observation: ${requests.filter((r) => r.missing).length}`,
      `This window only — dropped: ${this.dropped}; evicted: ${this.evicted}; malformed on load: ${this.malformed}; storage failures: ${this.store.failures}`,
      'Model attribution: unknown. Worker attribution is limited to known subagents; missing parent evidence is unknown.',
      'Operation categories describe associated resources, not which resource triggered approval. Local correlation does not prove reply origin.',
      'An observed reply event does not confirm completion of a local reply. Separate capture episodes can count the same request again.',
    ].join('\n');
  }
}
