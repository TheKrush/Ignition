// What subagents run into, from the events every session's run sends. A parent chat is told nothing while
// OpenCode retries for its subagent, and only that it failed afterwards.
import { classifyProviderCongestion } from '../core/congestion';
import { formatOpenCodeFailure } from '../core/errors';
import type { RetryView } from '../core/protocol';

/** Enough for any real chat, and a bound on what a long-lived window keeps. */
const MAX_SESSIONS = 300;
const MAX_REASON = 300;

export interface WorkerTrouble {
  /** OpenCode is waiting to try the same request again by itself. */
  retry?: RetryView;
  /** Why the last run ended. */
  failure?: string;
  /** It is the confirmed shared-pool congestion that chats can recover from. */
  congested?: boolean;
}

export class WorkerTroubles {
  private known = new Map<string, WorkerTrouble>();

  get(sessionID: string): WorkerTrouble | undefined {
    return this.known.get(sessionID);
  }

  clear(): void {
    this.known.clear();
  }

  /** True when what is known of this session changed. */
  observe(type: string, data: { sessionID?: unknown; attempt?: unknown; at?: unknown; error?: unknown }): boolean {
    const { sessionID } = data;
    if (typeof sessionID !== 'string') return false;
    switch (type) {
      case 'session.retry.scheduled':
        return this.set(sessionID, {
          retry: {
            ...(typeof data.attempt === 'number' ? { attempt: data.attempt } : {}),
            ...(typeof data.at === 'number' ? { at: data.at } : {}),
            reason: reasonOf(data.error),
          },
          ...congestion(data.error),
        });
      case 'session.execution.failed':
        return this.set(sessionID, { failure: reasonOf(data.error), ...congestion(data.error) });
      // A try that got through, or another run.
      case 'session.step.started':
      case 'session.execution.started':
      case 'session.execution.succeeded':
      case 'session.execution.interrupted':
      case 'session.deleted':
        return this.known.delete(sessionID);
      default:
        return false;
    }
  }

  private set(sessionID: string, trouble: WorkerTrouble): true {
    this.known.delete(sessionID);
    this.known.set(sessionID, trouble);
    if (this.known.size > MAX_SESSIONS) this.known.delete(this.known.keys().next().value!);
    return true;
  }
}

const reasonOf = (error: unknown) => formatOpenCodeFailure(error).slice(0, MAX_REASON);
const congestion = (error: unknown) => (classifyProviderCongestion(error) ? { congested: true } : {});

/** A message for the parent chat to start the work of a failed subagent anew. The user reads it, changes it and sends it, or not. */
export function redelegationDraft(worker: { title: string; agent?: string; id: string; congested?: boolean }): string {
  const title = worker.title.replace(/\s+/g, ' ').slice(0, 120);
  const why = worker.congested ? 'because its provider was congested and OpenCode used up its retries' : 'before it was done';
  return [
    `The subagent "${title}"${worker.agent ? ` (${worker.agent})` : ''} stopped ${why}. Its session was ${worker.id}, and that assignment is over.`,
    'Check what it already finished, then delegate what is left as a new assignment, with the same scope, limits and permissions as before. Do not repeat work that succeeded.',
  ].join(' ');
}
