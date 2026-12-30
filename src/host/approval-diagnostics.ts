// Approval observations are structural only. Runtime identifiers and resource text never enter records.
import { randomUUID } from 'node:crypto';
import { ApprovalStore, APPROVAL_MAX_BYTES } from './approval-store';

type Action = 'shell' | 'read' | 'edit' | 'external_directory' | 'other';
type Operation = 'select-first' | 'select' | 'git-status' | 'git-diff' | 'search' | 'other';
type Reply = 'once' | 'always' | 'reject';
type Decision = Reply | 'session' | 'automatic';
type Attempt = 'none' | 'pending' | 'acknowledged' | 'failed' | 'ambiguous';
type Discovery = 'event' | 'list' | 'reply-only';

// Only these literal labels may be persisted. No user-supplied token becomes a label.
const patternNames = ['git status', 'git diff', 'git log', 'git show', 'git branch', 'git add', 'git commit', 'git restore', 'git checkout', 'git switch', 'git pull', 'git push', 'git fetch', 'git config', 'git other', 'select-object', 'get-content', 'get-childitem', 'test-path', 'get-item', 'set-content', 'add-content', 'remove-item', 'copy-item', 'move-item', 'new-item', 'where-object', 'sort-object', 'format-table', 'format-list', 'out-file', 'invoke-expression', 'invoke-command', 'invoke-webrequest', 'invoke-restmethod', 'start-process', 'rg', 'grep', 'curl', 'ssh', 'npm run', 'npm test', 'npm install', 'npm exec', 'npm', 'node', 'wildcard', 'unknown'] as const;
const patternFlags = ['--short', '--porcelain', '--oneline', '--stat', '--name-only', '--name-status', '--cached', '--staged', '--no-pager', '--all', '--files', '--hidden', '--no-ignore', '--force', '--recursive', '--global', '--local', '--system', '--list', '--version', '--help', '-first', '-last', '-skip', '-property', '-literalpath', '-path', '-filter', '-recurse', '-force', '-depth', '-raw', '-totalcount', '-tail', '-erroraction', '-whatif', '-confirm', '-encoding'] as const;
type PatternName = typeof patternNames[number];
type PatternFlag = typeof patternFlags[number];
interface Pattern { name: PatternName; flags: PatternFlag[]; wildcard: boolean; omitted: boolean }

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
  /** Missing on records captured before pattern representations were added. */
  resourcePatterns?: Pattern[];
  savePatterns?: Pattern[];
  saveTruncated?: boolean;
}

// Only bounded identifiers and already-classified fields can enter the deferred list queue.
interface ProjectedRequest {
  id: string; sessionID: string; action: Action; operations: Operation[]; resources: number; duplicates: number;
  truncated: boolean; save: boolean; required: boolean; source: 'tool' | 'unknown'; worker: 'subagent' | 'unknown';
  resourcePatterns: Pattern[]; savePatterns: Pattern[]; saveTruncated: boolean;
}

interface DisplaySnapshot {
  records: ApprovalRecord[]; malformed: number; evicted: number; evictionHistoryComplete: boolean; active: boolean;
  dropped: number; malformedOnLoad: number; storageFailures: number;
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

function readPattern(value: unknown): Pattern | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const p = value as Record<string, unknown>;
  if (!member(p.name, patternNames) || !Array.isArray(p.flags) || p.flags.length > 8 || !p.flags.every((flag) => member(flag, patternFlags)) || typeof p.wildcard !== 'boolean' || typeof p.omitted !== 'boolean') return;
  return { name: p.name, flags: [...new Set(p.flags as PatternFlag[])], wildcard: p.wildcard, omitted: p.omitted };
}

function readPatterns(value: unknown): Pattern[] | undefined {
  if (!Array.isArray(value) || value.length > 16) return;
  const result = value.map(readPattern);
  return result.every((p): p is Pattern => !!p) ? result : undefined;
}

/** Classify only literal operation names and fixed flags; never retain arbitrary arguments. */
function pattern(value: unknown, action: Action): Pattern {
  if (typeof value !== 'string' || action !== 'shell') return { name: 'unknown', flags: [], wildcard: false, omitted: true };
  const truncated = value.length > 256;
  let prefix = value.slice(0, 256);
  if (truncated && !/\s/.test(prefix.at(-1) ?? '') && !/\s/.test(value[256])) {
    const boundary = prefix.search(/\s+\S*$/);
    prefix = boundary < 0 ? '' : prefix.slice(0, boundary);
  }
  const tokens = prefix.trim().split(/\s+/);
  const first = tokens[0]?.toLowerCase();
  let name: PatternName = 'unknown';
  let start = 1;
  const flags: PatternFlag[] = [];
  if (first === '*') return { name: 'wildcard', flags: [], wildcard: true, omitted: truncated || tokens.length > 1 };
  else if (first === 'git') {
    let commandIndex = 1;
    if (tokens[1]?.toLowerCase() === '--no-pager') { flags.push('--no-pager'); commandIndex++; }
    const command = `git ${tokens[commandIndex]?.toLowerCase() ?? ''}`;
    name = member(command, patternNames) ? command : 'git other';
    start = name === 'git other' ? 1 : commandIndex + 1;
  } else if (first === 'npm' && member(`npm ${tokens[1]?.toLowerCase() ?? ''}`, patternNames)) {
    name = `npm ${tokens[1].toLowerCase()}` as PatternName;
    start = 2;
  } else if (member(first, patternNames) && first !== 'unknown' && first !== 'wildcard') name = first;
  let omitted = name === 'unknown' || name === 'git other';
  let wildcard = name === 'wildcard';
  const rest = tokens.slice(start);
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    const flag = token.toLowerCase();
    if (token === '*' && !omitted) { wildcard = true; if (i < rest.length - 1) omitted = true; break; }
    else if (!omitted && member(flag, patternFlags)) {
      if (!flags.includes(flag) && flags.length < 8) flags.push(flag); else if (!flags.includes(flag)) omitted = true;
      if (['-first', '-last', '-skip', '-property', '-literalpath', '-path', '-filter', '-depth', '-totalcount', '-tail', '-erroraction', '-encoding'].includes(flag)) omitted = true;
    } else omitted = true;
  }
  return { name, flags, wildcard, omitted: omitted || truncated };
}

function patternLabel(p: Pattern): string {
  return [p.name, ...p.flags, ...(p.wildcard && p.name !== 'wildcard' ? ['*'] : []), ...(p.omitted ? ['[details omitted]'] : [])].join(' ');
}

function partial(r: ApprovalRecord): boolean {
  return r.discovery !== 'event' || r.gap || r.missing || r.resolved === undefined || r.attempt === 'failed' || r.attempt === 'pending' || r.attempt === 'ambiguous';
}

function origin(r: ApprovalRecord): string {
  return r.reply && r.attempt === 'acknowledged' && (r.decision === r.reply || (r.reply === 'once' && (r.decision === 'session' || r.decision === 'automatic'))) ? `correlated-${r.decision}` : r.reply ? 'unknown-origin' : 'unresolved';
}

export type FrequencySort = 'requests' | 'operator' | 'automatic' | 'rejected' | 'maxWait';

/** Group normalized representations; occurrences and requests are deliberately different denominators. */
function patternFrequency(records: ApprovalRecord[], key: 'resourcePatterns' | 'savePatterns', page = 1, sort: FrequencySort = 'requests'): string[] {
  const groups = new Map<string, { occurrences: number; requests: number; automatic: number; operator: number; session: number; always: number; rejected: number; unresolved: number; partial: number; multi: number; maxWait: number; waitCount: number }>();
  for (const record of records) {
    const values = record[key];
    if (!values) continue;
    const unique = new Set<string>();
    for (const value of values) {
      const label = `${record.action}: ${patternLabel(value)}`;
      let group = groups.get(label);
      if (!group) { group = { occurrences: 0, requests: 0, automatic: 0, operator: 0, session: 0, always: 0, rejected: 0, unresolved: 0, partial: 0, multi: 0, maxWait: 0, waitCount: 0 }; groups.set(label, group); }
      group.occurrences++;
      unique.add(label);
    }
    for (const label of unique) {
      const group = groups.get(label)!;
      group.requests++;
      if (record.attempt === 'acknowledged') {
        if (record.decision === 'automatic') group.automatic++;
        else if (record.decision) group.operator++;
        if (record.decision === 'session') group.session++;
        if (record.decision === 'always') group.always++;
      }
      if (record.reply === 'reject') group.rejected++;
      if (record.resolved === undefined) group.unresolved++;
      if (partial(record)) group.partial++;
      if (record.resources > 1) group.multi++;
      if (record.discovery === 'event' && !record.gap && !record.missing && record.resolved !== undefined && record.attempt !== 'failed' && record.attempt !== 'pending' && record.attempt !== 'ambiguous') { group.waitCount++; group.maxWait = Math.max(group.maxWait, Math.max(0, record.resolved - record.seen)); }
    }
  }
  const ordered = [...groups.entries()].sort((a, b) => b[1][sort] - a[1][sort] || b[1].requests - a[1].requests || b[1].occurrences - a[1].occurrences || a[0].localeCompare(b[0]));
  const pageSize = 50;
  const offset = (page - 1) * pageSize;
  const lines = ordered.slice(offset, offset + pageSize).map(([label, n]) => `${label}: occurrences=${n.occurrences}, requests=${n.requests}, acknowledged automatic=${n.automatic}, acknowledged operator=${n.operator}, acknowledged session choice=${n.session}, acknowledged project choice=${n.always}, observed reject=${n.rejected}, no reply event=${n.unresolved}, partial=${n.partial}, multi-resource=${n.multi}, observed event waits=${n.waitCount}${n.waitCount ? `, max=${n.maxWait} ms` : ''}`);
  if (ordered.length) lines.unshift(`Page ${page}, sorted by ${sort}; showing ${lines.length} of ${ordered.length} groups.`);
  if (offset + pageSize < ordered.length) lines.push(`More groups available on page ${page + 1}.`);
  return lines.length ? lines : ['none captured'];
}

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
  const resourcePatterns = readPatterns(r.resourcePatterns);
  const savePatterns = readPatterns(r.savePatterns);
  const details = resourcePatterns && savePatterns && typeof r.saveTruncated === 'boolean'
    ? { resourcePatterns: r.action === 'shell' ? resourcePatterns : resourcePatterns.map(() => pattern(undefined, 'other')), savePatterns: r.action === 'shell' ? savePatterns : savePatterns.map(() => pattern(undefined, 'other')), saveTruncated: r.saveTruncated } : {};
  return { id: r.id, session: r.session, seen: r.seen, ...(r.resolved !== undefined ? { resolved: r.resolved as number } : {}),
    discovery: r.discovery, ...(r.skeletal === true ? { skeletal: true } : {}), gap: r.gap, missing: r.missing, action: r.action, operations: [...new Set(r.operations as Operation[])],
    resources: r.resources, duplicates: r.duplicates, truncated: r.truncated, save: r.save, required: r.required,
    source: r.source, worker: r.worker, ...(r.reply !== undefined ? { reply: r.reply as Reply } : {}),
    ...(r.decision !== undefined ? { decision: r.decision as Decision } : {}), attempt: r.attempt, ...details };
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
  const saves = Array.isArray(input.save) ? input.save : [];
  const action: Action = member(input.action, actions) ? input.action : 'other';
  return {
    id: input.id, sessionID: input.sessionID, action,
    operations: [...new Set<Operation>(action === 'shell' ? inspected.map(classify) : [])], resources: Math.min(all.length, 10000),
    duplicates: inspected.length - new Set(inspected).size, truncated: all.length !== inspected.length,
    save: Array.isArray(input.save) && input.save.length > 0, required: input.metadata?.required === true || input.required === true,
    source: input.source?.type === 'tool' || input.toolSource === true ? 'tool' : 'unknown', worker: subagent ? 'subagent' : 'unknown',
    resourcePatterns: all.slice(0, 16).map((value: unknown) => pattern(value, action)), savePatterns: saves.slice(0, 16).map((value: unknown) => pattern(value, action)),
    saveTruncated: saves.length > 16 || saves.slice(0, 16).some((entry: unknown) => typeof entry !== 'string' || entry.length > 256),
  };
}

/** Encode each record once, retaining the newest suffix within the byte ceiling. */
const MAX_EVICTIONS = 1_000_000_000;
const evictionCount = (value: unknown): number | undefined => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_EVICTIONS ? value as number : undefined;
const supportedSnapshot = (version: unknown): boolean => version === 1 || version === 2;

export function encodeApprovalSnapshot(records: readonly ApprovalRecord[], limit = APPROVAL_MAX_BYTES, previousEvictions = 0, historyComplete = true): { data: string; evicted: number } {
  const encoded = records.map((record) => JSON.stringify(record));
  // Reserve the largest counter before selecting a suffix, so the final encoding stays bounded.
  const reservedHeader = `{"version":2,"evicted":${MAX_EVICTIONS},"evictionHistoryComplete":false,"records":[`;
  const footer = ']}';
  let bytes = Buffer.byteLength(reservedHeader + footer, 'utf8');
  let start = encoded.length;
  while (start > 0) {
    const next = Buffer.byteLength(encoded[start - 1], 'utf8') + (start < encoded.length ? 1 : 0);
    if (bytes + next > limit) break;
    bytes += next;
    start--;
  }
  const total = Math.min(MAX_EVICTIONS, previousEvictions + start);
  return { data: `{"version":2,"evicted":${total},"evictionHistoryComplete":${historyComplete},"records":[` + encoded.slice(start).join(',') + footer, evicted: start };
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
  private evictionHistoryComplete = true;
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
        if (!parsed || typeof parsed !== 'object' || !supportedSnapshot((parsed as { version?: unknown }).version) || !Array.isArray((parsed as { records?: unknown }).records)) throw new Error('Approval diagnostic storage is invalid.');
        existing = (parsed as { records: unknown[] }).records;
        if (existing.length > 5000) throw new Error('Approval diagnostic storage is invalid.');
        const savedEvictions = evictionCount((parsed as { evicted?: unknown }).evicted);
        this.evicted = savedEvictions ?? 0;
        this.evictionHistoryComplete = savedEvictions !== undefined && (parsed as { evictionHistoryComplete?: unknown }).evictionHistoryComplete === true;
      } else {
        this.evicted = 0;
        this.evictionHistoryComplete = true;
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
    this.evictionHistoryComplete = true;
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
      const { data, evicted } = encodeApprovalSnapshot(this.records, APPROVAL_MAX_BYTES, this.evicted, this.evictionHistoryComplete);
      if (evicted) this.evict(evicted);
      this.store.save(data);
    } catch { this.dropped++; }
  }

  private evict(count = 1): void {
    for (const record of this.records.splice(0, count)) {
      const key = this.recordKeys.get(record);
      if (key && this.requests.get(key) === record) this.requests.delete(key);
      this.evicted = Math.min(MAX_EVICTIONS, this.evicted + 1);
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
            required: input.required, source: input.source, worker: input.worker, resourcePatterns: input.resourcePatterns,
            savePatterns: input.savePatterns, saveTruncated: input.saveTruncated });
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
        resourcePatterns: input.resourcePatterns, savePatterns: input.savePatterns, saveTruncated: input.saveTruncated,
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

  private async displayRecords(): Promise<{ records: ApprovalRecord[]; malformed: number; evicted: number; evictionHistoryComplete: boolean }> {
    let records = this.records;
    let malformedInSnapshot = 0;
    let evicted = this.evicted;
    let evictionHistoryComplete = this.evictionHistoryComplete;
    if (!this.active) {
      const raw = await this.store.read();
      if (!raw) return { records: [], malformed: 0, evicted: 0, evictionHistoryComplete: true };
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !supportedSnapshot((parsed as { version?: unknown }).version) || !Array.isArray((parsed as { records?: unknown }).records) || (parsed as { records: unknown[] }).records.length > 5000) throw new Error('Approval diagnostic storage is invalid.');
      records = (parsed as { records: unknown[] }).records.flatMap((value) => { const r = readRecord(value); if (!r) malformedInSnapshot++; return r ? [r] : []; });
      const savedEvictions = evictionCount((parsed as { evicted?: unknown }).evicted);
      evicted = savedEvictions ?? 0;
      evictionHistoryComplete = savedEvictions !== undefined && (parsed as { evictionHistoryComplete?: unknown }).evictionHistoryComplete === true;
    }
    return { records, malformed: malformedInSnapshot, evicted, evictionHistoryComplete };
  }

  /** Materialize only bounded sanitized data while serialized with capture controls. */
  async snapshot(): Promise<DisplaySnapshot> {
    const data = await this.displayRecords();
    const clone = (values: Pattern[] | undefined) => values?.map((p) => ({ ...p, flags: [...p.flags] }));
    return { ...data, records: data.records.map((record) => ({ ...record, operations: [...record.operations], resourcePatterns: clone(record.resourcePatterns), savePatterns: clone(record.savePatterns) })),
      active: this.active, dropped: this.dropped, malformedOnLoad: this.malformed, storageFailures: this.store.failures };
  }

  async summary(snapshot?: DisplaySnapshot): Promise<string> {
    const { records, malformed: malformedInSnapshot, evicted, evictionHistoryComplete, active, dropped, malformedOnLoad, storageFailures } = snapshot ?? await this.snapshot();
    if (!active && !records.length && !malformedInSnapshot) return 'No approval diagnostics have been retained.';
    const tally = (name: string, values: string[]) => `${name}: ${Object.entries(values.reduce<Record<string, number>>((acc, x) => { acc[x] = (acc[x] ?? 0) + 1; return acc; }, {})).map(([key, n]) => `${key}=${n}`).join(', ') || 'none'}`;
    const requests = records.filter((r) => r.discovery !== 'reply-only');
    const detailed = requests.filter((r) => !r.skeletal);
    const waits = requests.filter((r) => r.discovery === 'event' && !r.gap && !r.missing && r.resolved !== undefined && r.attempt !== 'failed' && r.attempt !== 'pending' && r.attempt !== 'ambiguous').map((r) => Math.max(0, r.resolved! - r.seen)).sort((a, b) => a - b);
    return [
      'Approval diagnostics (local, sanitized representations)', ...(!active ? ['Retained snapshot only; another window may be capturing and this summary may be stale.'] : []),
      `Retained request observations: ${requests.length}; reply-only observations: ${records.length - requests.length}; invalid records omitted from this snapshot: ${malformedInSnapshot}`,
      `Request observations without structural details: ${requests.length - detailed.length}`,
      tally('Request actions', detailed.map((r) => r.action)), tally('Shell request operation categories', detailed.filter((r) => r.action === 'shell').flatMap((r) => r.operations)),
      tally('Observed reply / correlated local decision', records.map(origin)), tally('Observed replies (origin may be unknown)', records.flatMap((r) => r.reply ? [r.reply] : [])),
      tally('Acknowledged local decisions (independent of observed reply)', records.flatMap((r) => r.attempt === 'acknowledged' && r.decision ? [r.decision] : [])),
      tally('Local reply attempts', records.map((r) => r.attempt)), tally('Discovery', records.map((r) => r.discovery)),
      tally('Worker attribution for request observations', requests.map((r) => r.worker)),
      `Requests with persistence offered: ${detailed.filter((r) => r.save).length}; reported required flag: ${detailed.filter((r) => r.required).length}`,
      `Associated resource count: ${detailed.reduce((sum, r) => sum + r.resources, 0)}; duplicates inspected: ${detailed.reduce((sum, r) => sum + r.duplicates, 0)}; truncated requests: ${detailed.filter((r) => r.truncated).length}`,
      `Observed ask-to-reply event latency (no observed gap or failed local attempt): ${waits.length}${waits.length ? `; median ${waits[Math.floor(waits.length / 2)]} ms; maximum ${waits[waits.length - 1]} ms` : ''}`,
      `Partial or interrupted requests: ${requests.filter(partial).length}; absent from a later list after an incomplete observation: ${requests.filter((r) => r.missing).length}`,
      `Requests with pattern details: ${detailed.filter((r) => r.resourcePatterns !== undefined).length}; historical observations without pattern details: ${detailed.filter((r) => r.resourcePatterns === undefined).length}; truncated proposed-pattern lists: ${detailed.filter((r) => r.saveTruncated).length}`,
      'Associated resource representations (occurrences and distinct requests):', ...patternFrequency(detailed, 'resourcePatterns'),
      'Proposed persistence representations (occurrences and distinct requests):', ...patternFrequency(detailed, 'savePatterns'),
      `Recorded evictions: ${evicted}${evicted === MAX_EVICTIONS ? ' (counter capped)' : ''}; ${evictionHistoryComplete ? 'since the last clear' : 'earlier eviction history unavailable'}. Write failures can leave persisted counts stale. This window only — dropped: ${dropped}; malformed on load: ${malformedOnLoad}; storage failures: ${storageFailures}`,
      'Model attribution: unknown. Worker attribution is limited to known subagents; missing parent evidence is unknown.',
      'Operation categories describe associated resources, not which resource triggered approval. Local correlation does not prove reply origin.',
      'Representations omit arbitrary values and may group different underlying inputs; frequency is not a safety judgment. Operator counts are acknowledged local choices, not every observed reply.',
      'An observed reply event does not confirm completion of a local reply. Separate capture episodes can count the same request again.',
    ].join('\n');
  }

  async frequencies(kind: 'resources' | 'persistence', page: number, sort: FrequencySort, snapshot?: DisplaySnapshot): Promise<string> {
    if (!Number.isSafeInteger(page) || page < 1 || page > 1600 || !['requests', 'operator', 'automatic', 'rejected', 'maxWait'].includes(sort) || !['resources', 'persistence'].includes(kind)) throw new Error('Invalid frequency view.');
    const { records } = snapshot ?? await this.snapshot();
    const requests = records.filter((r) => r.discovery !== 'reply-only' && !r.skeletal);
    return [`${kind === 'resources' ? 'Associated resources' : 'Proposed persistence patterns'} — sanitized representations`, 'Counts describe associated requests, not proof of which resource caused approval; representations can group different inputs.', ...patternFrequency(requests, kind === 'resources' ? 'resourcePatterns' : 'savePatterns', page, sort)].join('\n');
  }

  /** Pages are newest first; display data never contains the raw server identifiers or resource text. */
  async details(page: number, snapshot?: DisplaySnapshot): Promise<string> {
    const { records, malformed } = snapshot ?? await this.snapshot();
    if (!Number.isSafeInteger(page) || page < 1 || page > 250) throw new Error('Choose a page from 1 to 250.');
    const size = 20;
    const newest = records.slice().reverse();
    const first = (page - 1) * size;
    const slice = newest.slice(first, first + size);
    const lines = [`Approval observations: page ${page}; showing ${slice.length} of ${records.length} retained observations; ${malformed} invalid omitted.`, 'Newest first. Resources and proposed patterns are sanitized representations, not proof of what caused an ask.'];
    for (let index = 0; index < slice.length; index++) {
      const r = slice[index];
      const list = (values: Pattern[] | undefined) => values === undefined ? 'not captured (older or incomplete observation)' : values.length ? values.map(patternLabel).join(' | ') : 'none captured';
      const wait = r.resolved !== undefined && r.discovery === 'event' && !r.gap && !r.missing && r.attempt !== 'failed' && r.attempt !== 'pending' && r.attempt !== 'ambiguous' ? `${Math.max(0, r.resolved - r.seen)} ms observed event latency` : 'unavailable or incomplete';
      const unknownDetails = r.skeletal || r.discovery === 'reply-only';
      lines.push('', `Observation ${first + index + 1}: seen=${new Date(r.seen).toISOString()}; reply event=${r.resolved === undefined ? 'not observed' : new Date(r.resolved).toISOString()}; local session=${r.session}; action=${unknownDetails ? 'unknown' : r.action}; discovery=${r.discovery}; worker=${r.worker}; source=${r.source}`,
        `Resources (${unknownDetails ? 'count unknown' : `${r.resources} associated; ${r.duplicates} inspected duplicates; truncated=${r.truncated}`}): ${list(unknownDetails ? undefined : r.resourcePatterns)}`,
        `Proposed persistence patterns (truncated=${unknownDetails ? 'unknown' : r.saveTruncated ?? 'unknown'}): ${list(unknownDetails ? undefined : r.savePatterns)}`,
        `Local choice=${r.decision ?? 'none observed'}; attempt=${r.attempt}; observed reply=${r.reply ?? 'none'}; correlation=${origin(r)} (does not prove origin); reported required flag=${unknownDetails ? 'unknown' : r.required}; partial=${partial(r)}; missing=${r.missing}; gap=${r.gap}; wait=${wait}`);
    }
    if (first + slice.length < records.length) lines.push('', `More observations available: request page ${page + 1}.`);
    return lines.join('\n');
  }
}
