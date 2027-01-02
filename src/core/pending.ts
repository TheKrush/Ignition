// Unified ordering and deduplication for pending messages (steering, queued, and scheduled).
// Preserves authoritative execution ownership while presenting next-expected delivery at the top.
import type { AttachmentView } from './attachments';
import type { Delivery, ScheduledView } from './protocol';

export interface InboxPending {
  id: string;
  text: string;
  delivery?: Delivery;
  files: AttachmentView[];
}

export type UnifiedPendingItem =
  | { kind: 'inbox'; id: string; item: InboxPending; inboxIndex: number }
  | { kind: 'scheduled'; id: string; item: ScheduledView };

function scheduledRank(entry: ScheduledView, now: number): number {
  if (entry.status === 'sending' || entry.status === 'waiting' || (entry.status === 'pending' && entry.at <= now)) {
    return 2;
  }
  if (entry.status === 'pending') return 3;
  // Missed, failed, uncertain, or cancelled remain visible at the bottom until acted upon.
  return 4;
}

/**
 * Orders pending messages with the next expected delivery at the top:
 * 1. Native steering messages (authoritative inbox order)
 * 2. Native queued messages (authoritative inbox order)
 * 3. Due / dispatching / waiting scheduled prompts (soonest first)
 * 4. Future scheduled prompts (soonest first)
 * 5. Unresolved / missed / failed / cancelled scheduled prompts (soonest first)
 *
 * Filters out submitted scheduled prompts and any scheduled prompt whose `messageID`
 * is already present in the native inbox so transitions never show duplicate cards.
 */
export function orderPendingItems(
  queued: readonly InboxPending[],
  scheduled: readonly ScheduledView[] | undefined,
  now: number,
): UnifiedPendingItem[] {
  const inboxIDs = new Set(queued.map((entry) => entry.id));
  const steer: UnifiedPendingItem[] = [];
  const queue: UnifiedPendingItem[] = [];

  for (const entry of queued) {
    if (entry.delivery === 'steer') {
      steer.push({ kind: 'inbox', id: entry.id, item: entry, inboxIndex: steer.length });
    } else {
      queue.push({ kind: 'inbox', id: entry.id, item: entry, inboxIndex: queue.length });
    }
  }

  // Recompute inboxIndex in overall native-inbox order (steer first, then queue).
  const inbox = [...steer, ...queue].map((entry, index) => ({ ...entry, inboxIndex: index }));

  const sched = (scheduled ?? [])
    .filter((entry) => entry.status !== 'submitted' && !(entry.messageID && inboxIDs.has(entry.messageID)))
    .sort((a, b) => scheduledRank(a, now) - scheduledRank(b, now) || a.at - b.at)
    .map((entry): UnifiedPendingItem => ({ kind: 'scheduled', id: entry.id, item: entry }));

  return [...inbox, ...sched];
}
