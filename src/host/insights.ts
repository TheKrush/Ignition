// How full the context is and what the last turn changed. Read after a chat loads; either part may be missing.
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

export interface Insights {
  context?: { measured: number; limit: number; trigger?: number; model?: { providerID: string; id: string }; cost?: number; compacted?: boolean };
  files: ChangedFile[];
}

export async function readInsights(client: Client, sessionID: string, cost: unknown): Promise<Insights> {
  // Context usage is experimental upstream, so anything unexpected only hides the meter.
  const context = async () => {
    const usage: any = await (client as any).experimental.session.contextUsage({ sessionID }, within());
    const window = usage?.window;
    if (!(window?.limit > 0)) return undefined;
    if (!(window.measured > 0)) return usage.compacted ? { measured: 0, limit: Number(window.limit), compacted: true } : undefined;
    return {
      measured: Number(window.measured),
      limit: Number(window.limit),
      ...(window.compactionTrigger > 0 ? { trigger: Number(window.compactionTrigger) } : {}),
      ...(window.model ? { model: { providerID: String(window.model.providerID), id: String(window.model.id) } } : {}),
      ...(typeof cost === 'number' && cost > 0 ? { cost } : {}),
    };
  };
  const files = async (): Promise<ChangedFile[]> => {
    const diff: any[] = await (client as any).session.diff({ sessionID, context: 3 }, within());
    return diff.map((entry) => ({
      file: String(entry.file),
      status: entry.status,
      additions: Number(entry.additions) || 0,
      deletions: Number(entry.deletions) || 0,
      patch: String(entry.patch ?? ''),
      ...(entry.more ? { more: true } : {}),
    }));
  };
  const [usage, changed] = await Promise.all([context().catch(() => undefined), files().catch(() => [])]);
  return { ...(usage ? { context: usage } : {}), files: changed };
}
