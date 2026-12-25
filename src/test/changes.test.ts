import assert from 'node:assert/strict';
import test from 'node:test';
import { join, resolve } from 'node:path';
import { diffLines, parseChangesRequest, type ChangesSnapshot } from '../core/changes-protocol';
import { inGitRepository, readInsights, summarizeChanges } from '../host/insights';
import { readyHub, until } from './fakes';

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

  // One long turn whose first message is further back than what is loaded.
  const longTurn = await readInsights(client, 'ses_1', undefined, { partial: true });
  assert.equal(longTurn.files.length, 1);
  assert.equal(longTurn.diffScope, 'turn');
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
  const { hub, client, chat } = await readyHub();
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
  chat.onShowChanges = (snap: ChangesSnapshot) => shown.push(snap);
  chat.onChangesUpdated = (snap: ChangesSnapshot) => updated.push(snap);

  await chat.open('ses_1');
  await until(() => updated.length > 0);

  const state = chat.state();
  assert.deepEqual(state.changes, { files: 2, added: 11, removed: 3, scope: 'session' });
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
  assert.match(chat.changesSnapshot().error ?? '', /diff unavailable/);
  hub.dispose();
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

  const { hub, client: hubClient, chat } = await readyHub();
  (hubClient.session as any).diff = async () => [];
  await chat.open('ses_1');
  await chat.refreshChanges();
  assert.deepEqual(chat.state().changes, { files: 0, added: 0, removed: 0, scope: 'session' });
  assert.equal(chat.state().changesUnavailable, undefined);
  hub.dispose();
});

test('changes are read again after a step and after a tool that can change files, once for a burst', async () => {
  const { hub, client, chat } = await readyHub();
  client.message.list = async () => ({
    data: [{ id: 'u1', type: 'user', text: 'edit it', time: { created: 1 } }],
    cursor: {},
  });
  const edited = (additions: number) => [{ file: 'src/edited.ts', status: 'modified', additions, deletions: 2, patch: '@@' }];
  let diff: unknown[] = [];
  let reads = 0;
  client.session.diff = async () => (reads++, diff);
  const base = { sessionID: 'ses_1', assistantMessageID: 'a1' };
  const event = (type: string, data: object = {}) => chat.onEvent(`session.${type}`, { ...base, ...data });
  /** As OpenCode reports a call: only its start names the tool. */
  const tool = (id: string, name: string) => {
    event('tool.input.started', { id, name });
    event('tool.called', { id, input: {} });
    event('tool.success', { id, content: [] });
  };

  await chat.open('ses_1');
  await until(() => chat.state().changes?.files === 0);
  const model = { providerID: 'opencode', id: 'mimo' };
  event('step.started', { agent: 'plan', model });

  reads = 0;
  tool('t1', 'read');
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(reads, 0, 'reading a file changes nothing');

  for (const name of ['edit', 'shell']) {
    reads = 0;
    diff = edited(name.length);
    tool(`${name}1`, name);
    tool(`${name}2`, name);
    tool(`${name}3`, name);
    await until(() => chat.state().changes?.added === name.length);
    assert.equal(reads, 1, name);
  }

  diff = edited(8);
  event('step.ended', { finish: 'stop', cost: 0, tokens: {} });
  await until(() => chat.state().changes?.added === 8);
  hub.dispose();
});

test('a folder is in a repository when it or a folder above it has a .git folder or file', () => {
  const root = resolve('/projects');
  const has = (...paths: string[]) => (path: string) => paths.some((entry) => join(root, entry, '.git') === path);
  assert.equal(inGitRepository(join(root, 'app'), has('app')), true, 'the root of a repository or worktree');
  assert.equal(inGitRepository(join(root, 'app', 'packages', 'web'), has('app')), true, 'a folder inside one');
  assert.equal(inGitRepository(root, has('app', 'lib')), false, 'a folder that only holds repositories');
  assert.equal(inGitRepository(join(root, 'notes'), has('app')), false);
});

test('edits OpenCode has no record of are said to be unknown, and only then', async () => {
  // No such folder, so nothing above it but the root of the drive can be a repository.
  const directory = resolve('/ignition-no-such-folder/project');
  const read = (diff: () => Promise<unknown[]>, range: object) =>
    readInsights({ experimental: { session: { contextUsage: async () => ({}) } }, session: { diff } } as never, 'ses_1', undefined, {
      from: 'u1',
      to: 'u1',
      directory,
      ...range,
    });
  const none = async () => [];
  assert.match((await read(none, { ranFileTools: true })).attributionNote ?? '', /Git repository/);
  assert.ok((await read(none, { partial: true })).attributionNote, 'something may have run in messages that are not loaded');
  assert.equal((await read(none, {})).attributionNote, undefined, 'nothing ran that could change a file');
  const recorded = async () => [{ file: 'a.ts', status: 'added', additions: 1, deletions: 0, patch: '' }];
  assert.equal((await read(recorded, { ranFileTools: true })).attributionNote, undefined);
  const failed = await read(async () => Promise.reject(new Error('boom')), { ranFileTools: true });
  assert.equal(failed.attributionNote, undefined, 'a failed read says that it failed');
  assert.equal(failed.filesUnavailable, true);
});

test('inside a hunk, a line that starts with dashes or pluses is still a change', () => {
  const patch = ['--- a/q.sql', '+++ b/q.sql', '@@ -1,3 +1,3 @@', ' select 1', '--- old comment', '+++ counter', '\\ No newline at end of file', ''].join('\n');
  assert.deepEqual(
    diffLines(patch).map((line) => line.kind),
    ['meta', 'meta', 'hunk', 'context', 'del', 'add', 'meta'],
  );
  const two = diffLines('@@ -1 +1 @@\n-a\n+b\ndiff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-c');
  assert.deepEqual(two.map((line) => line.kind), ['hunk', 'del', 'add', 'meta', 'meta', 'meta', 'hunk', 'del']);
  assert.deepEqual(diffLines(''), []);
});

test('parseChangesRequest validates webview requests', () => {
  assert.deepEqual(parseChangesRequest({ type: 'ready' }), { type: 'ready' });
  assert.deepEqual(parseChangesRequest({ type: 'refresh' }), { type: 'refresh' });
  assert.deepEqual(parseChangesRequest({ type: 'openPatch', file: 'src/a.ts' }), { type: 'openPatch', file: 'src/a.ts' });
  assert.equal(parseChangesRequest({ type: 'openPatch', file: '' }), undefined);
  assert.equal(parseChangesRequest({ type: 'unknown' }), undefined);
  assert.equal(parseChangesRequest(null), undefined);
});
