// Model truthfulness, staged reverts and workspace ownership, against the scripted client.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readyHub } from './fakes';

const QWEN = { providerID: 'lmstudio', id: 'qwen' };
const MIMO = { providerID: 'opencode', id: 'mimo' };
const named = (calls: { method: string; input: any }[], method: string) =>
  calls.filter((call) => call.method === method).map((call) => call.input);
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const errors = (posted: any[]) => posted.filter((message) => message.type === 'error').map((message) => message.text);

// --- model identity ------------------------------------------------------------------

test('an unsent chat keeps its own selection when another tab changes the remembered model', async () => {
  const { hub, calls, store, posted } = await readyHub({}, ['lmstudio/qwen']);
  store.set('lastAgent', 'free');
  const first = hub.createChat((message) => posted.push(message));
  const second = hub.createChat(() => {});
  assert.equal(first.state().selection.model, 'MiMo');
  await second.pickModel();
  assert.equal(second.state().selection.model, 'Qwen');
  assert.equal(first.state().selection.model, 'MiMo', 'the first tab must not follow the second tab');
  await first.send('hello');
  assert.deepEqual(named(calls, 'session.create')[0].model, MIMO);
  hub.dispose();
});

test('a new tab starts from the latest remembered choice', async () => {
  const { hub, store } = await readyHub();
  store.set('lastAgent', 'free');
  store.set('lastModel', QWEN);
  assert.equal(hub.createChat(() => {}).state().selection.model, 'Qwen');
  hub.dispose();
});

test('the chip follows the model OpenCode reports for the running step', async () => {
  const { hub, chat, client } = await readyHub();
  client.session.active = async () => ({ ses_1: {} });
  await chat.open('ses_1');
  assert.equal(chat.state().selection.model, 'Qwen');
  chat.onEvent('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: MIMO });
  assert.equal(chat.state().selection.model, 'MiMo');
  assert.equal(chat.state().selection.source, 'running');
  hub.dispose();
});

test('a running step on a different model than was submitted is called out', async () => {
  const { hub, chat } = await readyHub();
  await chat.send('hello');
  chat.onEvent('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: MIMO });
  const warnings = chat.state().selection.warnings.join(' ');
  assert.match(warnings, /Qwen/);
  assert.match(warnings, /MiMo/);
  hub.dispose();
});

test('each assistant step keeps the model it ran on', async () => {
  const { hub, chat, posted } = await readyHub();
  await chat.open('ses_1');
  chat.onEvent('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: MIMO });
  chat.onEvent('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'a2', agent: 'plan', model: QWEN });
  chat.postTranscript();
  const last = [...posted].reverse().find((message) => message.type === 'transcript') as any;
  assert.deepEqual(
    last.items.filter((item: any) => item.kind === 'assistant').map((item: any) => item.route.label),
    ['MiMo', 'Qwen'],
  );
  hub.dispose();
});

test('an external model change is shown, and a pending pick is kept and explained', async () => {
  const { hub, chat, calls } = await readyHub({}, ['opencode/mimo']);
  await chat.open('ses_1');
  chat.onEvent('session.model.selected', { sessionID: 'ses_1', model: { ...MIMO, variant: 'high' } });
  assert.equal(chat.state().selection.model, 'MiMo (high)');
  await chat.pickModel();
  chat.onEvent('session.model.selected', { sessionID: 'ses_1', model: QWEN });
  assert.equal(chat.state().selection.model, 'MiMo', 'the pending pick stays');
  assert.match(chat.state().selection.warnings.join(' '), /changed (elsewhere|outside)/i);
  await chat.send('go');
  assert.deepEqual(named(calls, 'session.switchModel'), [{ sessionID: 'ses_1', model: MIMO }]);
  hub.dispose();
});

test('after sending, the session is the source of truth again', async () => {
  const { hub, chat } = await readyHub({}, ['opencode/mimo']);
  await chat.open('ses_1');
  await chat.pickModel();
  await chat.send('go');
  chat.onEvent('session.execution.succeeded', { sessionID: 'ses_1' });
  await settle();
  chat.onEvent('session.model.selected', { sessionID: 'ses_1', model: QWEN });
  assert.equal(chat.state().selection.model, 'Qwen');
  assert.equal(chat.state().selection.source, 'this chat');
  hub.dispose();
});

test('reopening a chat shows the model another client left it on', async () => {
  const { hub, chat, client } = await readyHub();
  await chat.open('ses_1');
  assert.equal(chat.state().selection.model, 'Qwen');
  const get = client.session.get;
  client.session.get = async (input: unknown) => ({ ...(await get(input)), model: MIMO });
  await chat.open('ses_1');
  assert.equal(chat.state().selection.model, 'MiMo');
  hub.dispose();
});

test('a picked model that disappeared blocks sending instead of using another provider', async () => {
  const { hub, chat, client, calls, posted } = await readyHub({}, ['opencode/mimo']);
  await chat.pickModel();
  const list = client.model.list;
  client.model.list = async (input: unknown) => ({
    data: (await list(input)).data.filter((model: any) => model.id !== 'mimo'),
  });
  await hub.loadCatalog();
  assert.equal(chat.state().selection.model, undefined);
  assert.match(chat.state().selection.warnings.join(' '), /not available/);
  await chat.send('hello');
  assert.equal(named(calls, 'session.create').length, 0);
  assert.ok(errors(posted).length > 0);
  hub.dispose();
});

test('an agent whose pinned model is gone blocks sending instead of using the default', async () => {
  const { hub, chat, client, calls } = await readyHub();
  assert.equal(chat.state().selection.model, 'Qwen');
  const agents = client.agent.list;
  client.agent.list = async (input: unknown) => ({
    data: (await agents(input)).data.map((agent: any) =>
      agent.id === 'plan' ? { ...agent, model: { providerID: 'lmstudio', id: 'gone' } } : agent,
    ),
  });
  await hub.loadCatalog();
  assert.equal(chat.state().selection.model, undefined);
  assert.match(chat.state().selection.warnings.join(' '), /plan/);
  await chat.send('hello');
  assert.equal(named(calls, 'session.create').length, 0);
  hub.dispose();
});

test('a removed reasoning variant is dropped with a warning and never sent', async () => {
  const { hub, chat, client, calls } = await readyHub({}, ['opencode/mimo', 'high']);
  await chat.pickModel();
  await chat.pickVariant();
  assert.equal(chat.state().selection.variant, 'high');
  const list = client.model.list;
  client.model.list = async (input: unknown) => ({
    data: (await list(input)).data.map((model: any) => ({ ...model, variants: [] })),
  });
  await hub.loadCatalog();
  assert.match(chat.state().selection.warnings.join(' '), /high/);
  await chat.send('hello');
  assert.deepEqual(named(calls, 'session.create')[0].model, MIMO);
  hub.dispose();
});

test('an alias is submitted by its catalog id and shows the upstream model', async () => {
  const { hub, chat, client, calls } = await readyHub({}, ['opencode/alias']);
  const list = client.model.list;
  client.model.list = async (input: unknown) => ({
    data: [
      ...(await list(input)).data,
      { providerID: 'opencode', id: 'alias', modelID: 'upstream-model', name: 'Alias', enabled: true, variants: [] },
    ],
  });
  await hub.loadCatalog();
  await chat.pickModel();
  assert.match(chat.state().selection.modelDetail ?? '', /-> upstream-model/);
  await chat.send('hello');
  assert.deepEqual(named(calls, 'session.create')[0].model, { providerID: 'opencode', id: 'alias' });
  hub.dispose();
});

test('a follow-up during execution started elsewhere is queued and never switches anything', async () => {
  const { hub, chat, client, calls } = await readyHub({}, ['opencode/mimo']);
  client.session.active = async () => ({ ses_1: {} });
  await chat.open('ses_1');
  await chat.send('more');
  assert.equal(named(calls, 'session.create').length, 0);
  assert.equal(named(calls, 'session.switchModel').length, 0);
  assert.equal(named(calls, 'session.prompt')[0].delivery, 'queue');
  hub.dispose();
});

// --- staged reverts ------------------------------------------------------------------

const revert = { messageID: 'msg_1', files: [{ file: 'a.ts' }] };

test('a revert staged in another client blocks sending and is explained', async () => {
  const { hub, chat, calls, posted } = await readyHub({ info: { revert } });
  await chat.open('ses_1');
  assert.equal(chat.state().blocked?.kind, 'revert');
  assert.match(chat.state().blocked?.message ?? '', /permanently|final/i);
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.ok(errors(posted).some((text) => /revert/i.test(text)));
  hub.dispose();
});

test('a staged revert survives reconnecting and reopening', async () => {
  const { hub, chat } = await readyHub({ info: { revert } });
  await chat.open('ses_1');
  hub.onStatus('connecting');
  await hub.onReady((hub as any).client ?? (await readyHub({ info: { revert } })).client);
  await chat.open('ses_1');
  assert.equal(chat.state().blocked?.kind, 'revert');
  hub.dispose();
});

test('staging and clearing a revert live updates the block', async () => {
  const { hub, chat, calls } = await readyHub();
  await chat.open('ses_1');
  assert.equal(chat.state().blocked, undefined);
  chat.onEvent('session.revert.staged', { sessionID: 'ses_1', revert });
  assert.equal(chat.state().blocked?.kind, 'revert');
  chat.onEvent('session.revert.cleared', { sessionID: 'ses_1' });
  assert.equal(chat.state().blocked, undefined);
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 1);
  hub.dispose();
});

test('a revert staged since the last event is caught right before sending', async () => {
  const { hub, chat, client, calls } = await readyHub();
  await chat.open('ses_1');
  const get = client.session.get;
  client.session.get = async (input: unknown) => ({ ...(await get(input)), revert });
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.equal(chat.state().blocked?.kind, 'revert');
  hub.dispose();
});

// --- session and workspace ownership ---------------------------------------------------

test('a chat from another folder is not shown and cannot be sent to', async () => {
  const { hub, chat, calls } = await readyHub({ info: { location: { directory: '/other' } } });
  let title: string | undefined;
  chat.onTitle = (value) => (title = value);
  await chat.open('ses_1');
  assert.equal(chat.state().blocked?.kind, 'foreign');
  assert.equal(chat.sessionID, 'ses_1');
  assert.equal(title, 'Unavailable chat', 'a blocked tab is not called a new chat');
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.equal(named(calls, 'message.list').length, 0, 'its messages are never loaded');
  hub.dispose();
});

test('a session that cannot be verified is treated as foreign', async () => {
  const { hub, chat } = await readyHub({ info: { location: undefined } });
  await chat.open('ses_1');
  assert.equal(chat.state().blocked?.kind, 'foreign');
  hub.dispose();
});

test('folders match regardless of drive-letter case and separators', async () => {
  const { hub, chat } = await readyHub({ info: { location: { directory: '/work/' } } });
  await chat.open('ses_1');
  assert.equal(chat.state().blocked, undefined);
  hub.dispose();
});

test('a failed restore keeps the chat identity and never creates a replacement', async () => {
  const { hub, chat, client, calls } = await readyHub();
  client.session.get = async () => {
    throw new Error('boom');
  };
  await chat.open('ses_9');
  assert.equal(chat.state().blocked?.kind, 'loadError');
  assert.equal(chat.sessionID, 'ses_9');
  await chat.send('hello');
  assert.equal(named(calls, 'session.create').length, 0);
  await chat.handle({ type: 'startNewChat' });
  assert.equal(chat.sessionID, undefined);
  assert.equal(chat.state().blocked, undefined);
  await chat.send('hello');
  assert.equal(named(calls, 'session.create').length, 1);
  hub.dispose();
});

test('a failed restore can be retried', async () => {
  const { hub, chat, client } = await readyHub();
  const get = client.session.get;
  let fail = true;
  client.session.get = async (input: unknown) => {
    if (fail) throw new Error('boom');
    return get(input);
  };
  await chat.open('ses_1');
  assert.equal(chat.state().blocked?.kind, 'loadError');
  fail = false;
  await chat.handle({ type: 'refreshChat' });
  assert.equal(chat.state().blocked, undefined);
  assert.equal(chat.state().selection.model, 'Qwen');
  hub.dispose();
});

test('a session moved to another folder is blocked, and unblocked when it comes back', async () => {
  const { hub, chat, client } = await readyHub();
  await chat.open('ses_1');
  const get = client.session.get;
  client.session.get = async (input: unknown) => ({ ...(await get(input)), location: { directory: '/other' } });
  chat.onEvent('session.moved', { sessionID: 'ses_1', location: { directory: '/other' } });
  await settle();
  assert.equal(chat.state().blocked?.kind, 'foreign');
  client.session.get = get;
  chat.onEvent('session.moved', { sessionID: 'ses_1', location: { directory: '/work' } });
  await settle();
  assert.equal(chat.state().blocked, undefined);
  hub.dispose();
});

test('a model switched in another client before sending is shown instead of being overwritten', async () => {
  const { hub, chat, client, calls, posted } = await readyHub();
  await chat.open('ses_1');
  assert.equal(chat.state().selection.model, 'Qwen');
  const get = client.session.get;
  client.session.get = async (input: unknown) => ({ ...(await get(input)), model: MIMO });
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.equal(named(calls, 'session.switchModel').length, 0, 'the other client\'s choice is not undone');
  assert.equal(chat.state().selection.model, 'MiMo');
  assert.ok(errors(posted).some((text) => /changed in another client/.test(text)));
  assert.ok(posted.some((message: any) => message.type === 'draft' && message.text === 'hello'));
  await chat.send('hello');
  assert.deepEqual(named(calls, 'session.prompt').length, 1);
  hub.dispose();
});
