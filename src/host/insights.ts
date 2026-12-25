// How full the context is and what the session or turn changed. Read after a chat loads; either part may be missing.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { safeErrorText } from '../core/errors';
import type { DiffScope, SessionChangesSummary } from '../core/protocol';
import type { Client } from './connection';
import { within } from './deadline';

export interface ChangedFile {
  file: string;
  status: 'added' | 'deleted' | 'modified';
  additions: number;
  deletions: number;
  patch: string;
  /** OpenCode cut the patch short. */
  more?: boolean;
}

export interface DiffRange {
  from?: string;
  to?: string;
  /** True when earlier messages exist on the server that are not loaded yet. */
  partial?: boolean;
  /** Session workspace directory, used to detect non-Git parent folders when diffs return empty. */
  directory?: string;
  /** True when the loaded transcript contains completed file-modifying tool calls. */
  hasFileToolEdits?: boolean;
}

export interface CacheTokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ContextInfo {
  measured: number;
  limit: number;
  trigger?: number;
  model?: { providerID: string; id: string };
  cost?: number;
  compacted?: boolean;
  stale?: boolean;
  unavailable?: boolean;
  cache?: {
    last?: CacheTokens;
    session?: CacheTokens;
  };
}

export interface Insights {
  context?: ContextInfo;
  /** True when contextUsage failed or returned no window accounting. */
  contextUnavailable?: boolean;
  files: ChangedFile[];
  diffScope?: DiffScope;
  filesUnavailable?: boolean;
  attributionNote?: string;
  filesError?: string;
}

export function summarizeChanges(files: readonly ChangedFile[], scope: DiffScope): SessionChangesSummary {
  let added = 0;
  let removed = 0;
  for (const file of files) {
    added += file.additions;
    removed += file.deletions;
  }
  return { files: files.length, added, removed, scope };
}

function mapDiffEntries(diff: unknown): ChangedFile[] {
  if (!Array.isArray(diff)) return [];
  return diff.map((entry: any) => ({
    file: String(entry.file),
    status: entry.status === 'added' || entry.status === 'deleted' ? entry.status : 'modified',
    additions: Number(entry.additions) || 0,
    deletions: Number(entry.deletions) || 0,
    patch: String(entry.patch ?? ''),
    ...(entry.more ? { more: true } : {}),
  }));
}

function readCacheTokens(raw: any): CacheTokens | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const input = Number(raw.input);
  const cacheRead = Number(raw.cacheRead);
  const cacheWrite = Number(raw.cacheWrite);
  if (![input, cacheRead, cacheWrite].every((n) => Number.isFinite(n) && n >= 0)) return undefined;
  return { input, cacheRead, cacheWrite };
}

export async function readInsights(
  client: Client,
  sessionID: string,
  cost: unknown,
  range?: DiffRange,
): Promise<Insights> {
  // Context usage is experimental upstream, so anything unexpected only hides the meter or marks it unavailable.
  const context = async (): Promise<{ context?: ContextInfo; unavailable?: boolean }> => {
    const usage: any = await (client as any).experimental.session.contextUsage({ sessionID }, within());
    const window = usage?.window;
    const lastCache = readCacheTokens(usage?.cache?.last);
    const sessionCache = readCacheTokens(usage?.cache?.session);
    const cache = lastCache || sessionCache ? { ...(lastCache ? { last: lastCache } : {}), ...(sessionCache ? { session: sessionCache } : {}) } : undefined;
    if (window?.limit > 0 && window?.measured > 0) {
      return {
        context: {
          measured: Number(window.measured),
          limit: Number(window.limit),
          ...(window.compactionTrigger > 0 ? { trigger: Number(window.compactionTrigger) } : {}),
          ...(window.model ? { model: { providerID: String(window.model.providerID), id: String(window.model.id) } } : {}),
          ...(typeof cost === 'number' && cost > 0 ? { cost } : {}),
          ...(usage?.compacted ? { compacted: true } : {}),
          ...(cache ? { cache } : {}),
        },
      };
    }
    if (usage?.compacted) {
      return {
        context: {
          measured: 0,
          limit: Number(window?.limit ?? 0),
          compacted: true,
          ...(cache ? { cache } : {}),
        },
      };
    }
    return { unavailable: true };
  };
  const files = async (): Promise<{ files: ChangedFile[]; scope?: DiffScope; unavailable?: boolean; error?: string }> => {
    if (range && !range.from) {
      return { files: [], scope: 'session' };
    }
    const api = (client as any).session;
    if (range?.from) {
      const scope: DiffScope = range.partial ? 'loaded' : 'session';
      try {
        const query =
          range.to && range.to !== range.from
            ? { sessionID, from: range.from, to: range.to, context: 3 }
            : { sessionID, from: range.from, context: 3 };
        const diff = await api.diff(query, within(30_000));
        const mapped = mapDiffEntries(diff);
        if (mapped.length > 0 || !range.to || range.to === range.from) {
          return { files: mapped, scope };
        }
        // Multi-turn range returned empty (e.g. older boundary without snapshots); check default latest turn.
        const latest = await api.diff({ sessionID, context: 3 }, within(30_000)).catch(() => undefined);
        const latestMapped = mapDiffEntries(latest);
        if (latestMapped.length > 0) return { files: latestMapped, scope: 'turn' };
        return { files: [], scope };
      } catch (rangeError) {
        // Multi-turn range can fail (e.g. location change across turns); fall back to the latest turn if possible.
        try {
          const diff = await api.diff({ sessionID, context: 3 }, within(30_000));
          return { files: mapDiffEntries(diff), scope: 'turn' };
        } catch (turnError) {
          return { files: [], unavailable: true, error: safeErrorText(turnError ?? rangeError) };
        }
      }
    }
    try {
      const diff = await api.diff({ sessionID, context: 3 }, within(30_000));
      return { files: mapDiffEntries(diff), scope: 'turn' };
    } catch (error) {
      return { files: [], unavailable: true, error: safeErrorText(error) };
    }
  };
  const [usage, changed] = await Promise.all([
    context().catch(() => ({ context: undefined, unavailable: true })),
    files(),
  ]);
  const attributionNoteFor = (files: readonly ChangedFile[]): string | undefined => {
    if (files.length > 0 || !range?.hasFileToolEdits || !range.directory) return undefined;
    try {
      if (!existsSync(join(range.directory, '.git'))) {
        return 'OpenCode session.diff requires the session workspace to be a Git repository itself. Because this workspace is a parent folder containing nested repositories, OpenCode returned no session-level diffs even though file-modifying tools ran. Open the specific repository folder directly to enable session diffs.';
      }
    } catch {
      return undefined;
    }
    return undefined;
  };
  const note = attributionNoteFor(changed.files);
  return {
    ...(usage.context ? { context: usage.context } : {}),
    ...(usage.unavailable ? { contextUnavailable: true } : {}),
    files: changed.files,
    ...(changed.scope ? { diffScope: changed.scope } : {}),
    ...(changed.unavailable ? { filesUnavailable: true } : {}),
    ...(note ? { attributionNote: note } : {}),
    ...(changed.error ? { filesError: changed.error } : {}),
  };
}
