import assert from 'node:assert/strict';
import test from 'node:test';
import { parseChangesRequest, type ChangesSnapshot } from '../core/changes-protocol';
import { readInsights, summarizeChanges } from '../host/insights';
import { readyHub } from './fakes';

test('readInsights queries full session range when from/to are provided and falls back to turn on range error', async () => {
  const queries: any[] = [];
  const client = {
    experimental: { session: { contextUsage: async () => ({}) } },
    session: {
      diff: async (q: any) => {
        queries.push(q);
        if (q.from && q.to) throw new Error('location changed');
        return [{ file: 'src/a.ts', status: 'modified', additions: 5, deletions: 2, patch: '@@ -1 +1 @@\n-a\n+b' }];
      },
    },
  } as never;

  const fallback = await readInsights(client, 'ses_1', undefined, { from: 'u1', to: 'u2', partial: false });
  assert.equal(queries.length, 2);
  assert.equal(queries[0].from, 'u1');
  assert.equal(queries[0].to, 'u2');
  assert.equal(queries[1].from, undefined);
  assert.equal(fallback.diffScope, 'turn');
  assert.deepEqual(summarizeChanges(fallback.files, fallback.diffScope!), {
    files: 1,
    added: 5,
    removed: 2,
    scope: 'turn',
  });

  const emptyUsers = await readInsights(client, 'ses_1', undefined, { partial: false });
  assert.equal(queries.length, 2);
  assert.deepEqual(emptyUsers.files, []);
  assert.equal(emptyUsers.diffScope, 'session');
});

test('readInsights reports loaded scope when earlier turns are not yet loaded', async () => {
  const client = {
    experimental: { session: { contextUsage: async () => ({}) } },
    session: {
      diff: async () => [
        { file: 'a/index.ts', status: 'added', additions: 10, deletions: 0, patch: '+line' },
        { file: 'b/index.ts', status: 'deleted', additions: 0, deletions: 4, patch: '-line' },
      ],
    },
  } as never;

  const res = await readInsights(client, 'ses_1', undefined, { from: 'u1', to: 'u3', partial: true });
  assert.equal(res.diffScope, 'loaded');
  assert.deepEqual(summarizeChanges(res.files, res.diffScope!), {
    files: 2,
    added: 10,
    removed: 4,
    scope: 'loaded',
  });
});

test('Chat exposes session-attributed change summary, triggers onShowChanges, and guards against unavailable diff', async () => {
  const { client, chat } = await readyHub();
  const baseMessageList = client.message.list;
  client.message.list = async (input: any) => {
    if (input?.sessionID === 'ses_1') {
      return {
        data: [
          { id: 'u1', type: 'user', text: 'hi', time: { created: 1 } },
          { id: 'u2', type: 'user', text: 'next', time: { created: 2 } },
        ],
        cursor: {},
      };
    }
    return baseMessageList(input);
  };
  let failDiff = false;
  (client.session as any).diff = async () => {
    if (failDiff) throw new Error('diff unavailable');
    return [
      { file: 'src/one.ts', status: 'modified', additions: 7, deletions: 3, patch: '@@' },
      { file: 'src/two.ts', status: 'added', additions: 4, deletions: 0, patch: '@@' },
    ];
  };

  const shown: ChangesSnapshot[] = [];
  const updated: ChangesSnapshot[] = [];
  let resolveFirstUpdate: (() => void) | undefined;
  const firstUpdate = new Promise<void>((resolve) => {
    resolveFirstUpdate = resolve;
  });
  chat.onShowChanges = (snap: ChangesSnapshot) => shown.push(snap);
  chat.onChangesUpdated = (snap: ChangesSnapshot) => {
    updated.push(snap);
    resolveFirstUpdate?.();
    resolveFirstUpdate = undefined;
  };

  await chat.open('ses_1');
  await firstUpdate;

  const state = chat.state();
  assert.deepEqual(state.changes, { files: 2, added: 11, removed: 3, scope: 'session' });
  assert.equal(updated.length >= 1, true);
  assert.equal(updated[updated.length - 1].sessionID, 'ses_1');
  assert.equal(updated[updated.length - 1].added, 11);

  await chat.handle({ type: 'showChanges' });
  assert.equal(shown.length, 1);
  assert.equal(shown[0].files.length, 2);

  failDiff = true;
  await chat.refreshChanges();
  assert.equal(chat.state().changes, undefined);
  assert.equal(chat.state().changesUnavailable, true);
  assert.equal(chat.changesSnapshot().unavailable, true);
  assert.equal(chat.changesSnapshot().error, 'diff unavailable');
});

test('readInsights checks latest turn when multi-turn range returns empty, and Chat distinguishes zero changes from unavailable', async () => {
  const queries: any[] = [];
  const client = {
    experimental: { session: { contextUsage: async () => ({}) } },
    session: {
      diff: async (q: any) => {
        queries.push(q);
        if (q.from && q.to) return [];
        return [{ file: 'src/latest.ts', status: 'modified', additions: 3, deletions: 1, patch: '@@' }];
      },
    },
  } as never;

  const res = await readInsights(client, 'ses_1', undefined, { from: 'u1', to: 'u2', partial: false });
  assert.equal(queries.length, 2);
  assert.equal(res.diffScope, 'turn');
  assert.equal(res.files.length, 1);

  const { client: hubClient, chat } = await readyHub();
  (hubClient.session as any).diff = async () => [];
  await chat.open('ses_1');
  await chat.refreshChanges();
  assert.deepEqual(chat.state().changes, { files: 0, added: 0, removed: 0, scope: 'session' });
  assert.equal(chat.state().changesUnavailable, undefined);
});

test('Chat refreshes session changes on session.step.ended and file-modifying session.tool.success events', async () => {
  const { hub, client, chat } = await readyHub();
  client.message.list = async () => ({
    data: [{ id: 'u1', type: 'user', text: 'edit it', time: { created: 1 } }],
    cursor: {},
  });
  let diffList: any[] = [];
  (client.session as any).diff = async () => diffList;

  await chat.open('ses_1');
  await chat.refreshChanges();
  assert.equal(chat.state().changes?.files, 0);

  diffList = [{ file: 'src/edited.ts', status: 'modified', additions: 4, deletions: 2, patch: '@@' }];
  // Read-only tool should not trigger an extra diff refresh, whereas edit/write and step.ended should.
  hub.onEvent({ type: 'session.tool.success', data: { sessionID: 'ses_1', name: 'read' } });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(chat.state().changes?.files, 0);

  hub.onEvent({ type: 'session.tool.success', data: { sessionID: 'ses_1', name: 'edit' } });
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(chat.state().changes, { files: 1, added: 4, removed: 2, scope: 'session' });

  diffList = [{ file: 'src/edited.ts', status: 'modified', additions: 8, deletions: 2, patch: '@@' }];
  hub.onEvent({ type: 'session.step.ended', data: { sessionID: 'ses_1' } });
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(chat.state().changes, { files: 1, added: 8, removed: 2, scope: 'session' });
});

test('readInsights marks non-Git parent directories with file tool edits as attributionUnavailable rather than zero changes', async () => {
  const os = await import('node:os');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ignition-nongit-'));
  try {
    const client = {
      experimental: { session: { contextUsage: async () => ({}) } },
      session: { diff: async () => [] },
    } as never;
    const res = await readInsights(client, 'ses_1', undefined, {
      from: 'u1',
      to: 'u1',
      directory: nonGitDir,
      hasFileToolEdits: true,
    });
    assert.equal(res.files.length, 0);
    assert.match(res.attributionNote ?? '', /parent folder containing nested repositories/);
  } finally {
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test('parseChangesRequest validates webview requests', () => {
  assert.deepEqual(parseChangesRequest({ type: 'ready' }), { type: 'ready' });
  assert.deepEqual(parseChangesRequest({ type: 'refresh' }), { type: 'refresh' });
  assert.deepEqual(parseChangesRequest({ type: 'openPatch', file: 'src/a.ts' }), { type: 'openPatch', file: 'src/a.ts' });
  assert.equal(parseChangesRequest({ type: 'openPatch', file: '' }), undefined);
  assert.equal(parseChangesRequest({ type: 'unknown' }), undefined);
  assert.equal(parseChangesRequest(null), undefined);
});
