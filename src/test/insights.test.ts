import assert from 'node:assert/strict';
import test from 'node:test';
import { readInsights } from '../host/insights';

const client = (contextUsage: () => unknown, diff: () => unknown) =>
  ({ experimental: { session: { contextUsage: async () => contextUsage() } }, session: { diff: async () => diff() } }) as never;

test('context and changed files are read, and a reading that is missing is left out', async () => {
  const usage = { window: { measured: 76_400, limit: 200_000, compactionTrigger: 160_000 } };
  const changed = [{ file: 'a.ts', status: 'modified', additions: 2, deletions: 1, patch: '@@' }];
  const read = await readInsights(client(() => usage, () => changed), 'ses_1', 0.14);
  assert.deepEqual(read.context, { measured: 76_400, limit: 200_000, trigger: 160_000, cost: 0.14 });
  assert.deepEqual(read.files, changed);

  const unmeasured = await readInsights(client(() => ({ window: { measured: 0, limit: 200_000 } }), () => []), 'ses_1', 0);
  assert.equal(unmeasured.context, undefined);
});

test('a server without these reads marks context and files unavailable and keeps files empty', async () => {
  const fail = () => {
    throw new Error('not found');
  };
  const first = await readInsights(client(fail, fail), 'ses_1', undefined);
  assert.equal(first.contextUnavailable, true);
  assert.equal(first.filesUnavailable, true);
  assert.equal(first.filesError, 'not found');
  assert.deepEqual(first.files, []);

  const second = await readInsights({} as never, 'ses_1', undefined);
  assert.equal(second.contextUnavailable, true);
  assert.equal(second.filesUnavailable, true);
  assert.deepEqual(second.files, []);
});

test('historical compaction keeps current measured context and observed cache stats', async () => {
  const usage = {
    compacted: true,
    window: { measured: 107_167, limit: 200_000, compactionTrigger: 160_000 },
    cache: {
      last: { input: 320, cacheRead: 106_847, cacheWrite: 0 },
      session: { input: 500, cacheRead: 200_000, cacheWrite: 1_000 },
    },
  };
  const read = await readInsights(client(() => usage, () => []), 'ses_1', 0.25);
  assert.deepEqual(read.context, {
    measured: 107_167,
    limit: 200_000,
    trigger: 160_000,
    cost: 0.25,
    compacted: true,
    cache: {
      last: { input: 320, cacheRead: 106_847, cacheWrite: 0 },
      session: { input: 500, cacheRead: 200_000, cacheWrite: 1_000 },
    },
  });
});
