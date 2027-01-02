import assert from 'node:assert/strict';
import test from 'node:test';
import { orderPendingItems } from '../core/pending';
import type { ScheduledView } from '../core/protocol';

test('orderPendingItems orders steering > queued > due/waiting > future scheduled > stopped/cancelled', () => {
  const now = 1_000_000;
  const queued = [
    { id: 'q1', text: 'Queued 1', delivery: 'queue' as const, files: [] },
    { id: 's1', text: 'Steer 1', delivery: 'steer' as const, files: [] },
    { id: 'q2', text: 'Queued 2', delivery: 'queue' as const, files: [{ name: 'notes.md' }] },
    { id: 's2', text: 'Steer 2', delivery: 'steer' as const, files: [] },
  ];
  const scheduled: ScheduledView[] = [
    { id: 'fut2', revision: '1', text: 'Future later', at: now + 60_000, status: 'pending' },
    { id: 'miss', revision: '1', text: 'Missed', at: now - 400_000, status: 'missed' },
    { id: 'fut1', revision: '1', text: 'Future sooner', at: now + 30_000, status: 'pending' },
    { id: 'wait', revision: '1', text: 'Waiting behind turn', at: now - 5_000, status: 'waiting' },
    { id: 'due', revision: '1', text: 'Due now', at: now, status: 'pending' },
    { id: 'fail', revision: '1', text: 'Failed', at: now - 10_000, status: 'failed', uncertain: true },
  ];

  const ordered = orderPendingItems(queued, scheduled, now);
  assert.deepEqual(
    ordered.map((entry) => entry.id),
    ['s1', 's2', 'q1', 'q2', 'wait', 'due', 'fut1', 'fut2', 'miss', 'fail'],
  );
  assert.deepEqual(
    ordered.slice(0, 4).map((entry) => (entry.kind === 'inbox' ? entry.inboxIndex : -1)),
    [0, 1, 2, 3],
  );
});

test('orderPendingItems hides submitted schedules and deduplicates schedules already in native inbox', () => {
  const now = 1_000_000;
  const queued = [{ id: 'msg_42', text: 'Already in inbox', delivery: 'queue' as const, files: [] }];
  const scheduled: ScheduledView[] = [
    { id: 'sched_done', revision: '1', text: 'Done', at: now - 1000, status: 'submitted', submittedAt: now },
    { id: 'sched_in_flight', revision: '1', text: 'Transitioning', at: now, status: 'sending', messageID: 'msg_42' },
    { id: 'sched_next', revision: '1', text: 'Next', at: now + 5000, status: 'pending' },
  ];

  const ordered = orderPendingItems(queued, scheduled, now);
  assert.deepEqual(
    ordered.map((entry) => entry.id),
    ['msg_42', 'sched_next'],
  );
});
