// Reconnects, late answers and streaming updates.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appended, Transcript } from '../core/transcript';
import { fakeClient, readyHub } from './fakes';

const named = (calls: { method: string; input: any }[], method: string) =>
  calls.filter((call) => call.method === method);
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const model = { providerID: 'lmstudio', id: 'qwen' };

test('a reconnect reads the running sessions once for every tab', async () => {
  const { hub, chat } = await readyHub();
  const tabs = [chat, hub.createChat(() => {}), hub.createChat(() => {}), hub.createChat(() => {}), hub.createChat(() => {})];
  for (const tab of tabs) await tab.open('ses_1');
  const next = fakeClient();
  hub.onStatus('connecting');
  hub.onStatus('ready', '2.6.4');
  await hub.onReady(next.client);
  assert.equal(named(next.calls, 'session.active').length, 1);
  assert.equal(named(next.calls, 'session.get').length, tabs.length);
  hub.dispose();
});

test('nothing is sent until the catalog has been read again after a reconnect', async () => {
  const { hub, chat } = await readyHub();
  await chat.open('ses_1');
  const next = fakeClient();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const plugins = next.client.plugin.list;
  next.client.plugin.list = async (input: unknown) => {
    await gate;
    return plugins(input);
  };
  hub.onStatus('connecting');
  hub.onStatus('ready', '2.6.4');
  const ready = hub.onReady(next.client);
  await settle();
  await chat.send('too early');
  assert.equal(named(next.calls, 'session.prompt').length, 0);
  release();
  await ready;
  await chat.send('now');
  assert.equal(named(next.calls, 'session.prompt').length, 1);
  hub.dispose();
});

test('a late answer from an old connection changes nothing', async () => {
  const { hub } = await readyHub();
  const old = fakeClient();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  old.client.session.active = async () => {
    await gate;
    return { ses_old: {} };
  };
  hub.onStatus('ready', '2.6.4');
  const late = hub.onReady(old.client);
  const next = fakeClient();
  await hub.onReady(next.client);
  release();
  await late;
  assert.equal(hub.active.has('ses_old'), false);
  assert.equal(hub.catalogFresh, true);
  hub.dispose();
});

test('an older list of requests never replaces a newer one', async () => {
  const { hub, client } = await readyHub();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const list = client.permission.request.list;
  let first = true;
  client.permission.request.list = async (input: unknown) => {
    if (!first) return { data: [] };
    first = false;
    await gate;
    return list(input).then(() => ({ data: [{ id: 'per_old', sessionID: 'x', action: 'bash', resources: [] }] }));
  };
  const stale = hub.refreshRequests();
  await hub.refreshRequests();
  release();
  await stale;
  assert.equal(hub.permissions.length, 0);
  hub.dispose();
});

test('renaming a running chat does not mark it idle', async () => {
  const { hub } = await readyHub();
  hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'ses_1' } });
  hub.onEvent({ type: 'session.renamed', data: { sessionID: 'ses_1', title: 'New name' } });
  assert.equal(hub.active.has('ses_1'), true);
  hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
  assert.equal(hub.active.has('ses_1'), false);
  hub.dispose();
});

test('unloading this folder reads it again, and another folder is ignored', async () => {
  const { hub, calls } = await readyHub();
  const loads = () => named(calls, 'model.list').length;
  const before = loads();
  hub.onEvent({ type: 'location.shutdown', data: {}, location: { directory: '/elsewhere' } });
  await settle(600);
  assert.equal(loads(), before);
  hub.onEvent({ type: 'location.shutdown', data: {}, location: { directory: '/work' } });
  await settle(600);
  assert.equal(loads(), before + 1);
  hub.dispose();
});

test('streamed text is sent as additions, not as the whole reply again', async () => {
  const { hub, chat, posted } = await readyHub();
  await chat.open('ses_1');
  chat.onEvent('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model });
  chat.onEvent('session.text.started', { sessionID: 'ses_1', assistantMessageID: 'a1', ordinal: 0 });
  chat.flush();
  posted.length = 0;
  for (let index = 0; index < 100; index++) {
    chat.onEvent('session.text.delta', { sessionID: 'ses_1', assistantMessageID: 'a1', ordinal: 0, delta: 'word ' });
    chat.flush();
  }
  const sent = JSON.stringify(posted.filter((message) => message.type === 'item' || message.type === 'append'));
  assert.equal(posted.filter((message) => message.type === 'item').length, 0);
  assert.equal(posted.filter((message) => message.type === 'append').length, 100);
  assert.ok(sent.length < 100 * 120, `sent ${sent.length} characters`);
  hub.dispose();
});

test('anything but added text sends the item again', () => {
  const transcript = new Transcript();
  const data = { assistantMessageID: 'a1', ordinal: 0 };
  const first = transcript.apply('session.step.started', { assistantMessageID: 'a1', agent: 'plan', model })!;
  const started = transcript.apply('session.text.started', data)!;
  assert.equal(appended(first, started), undefined, 'a new part');
  const grown = transcript.apply('session.text.delta', { ...data, delta: 'hi' })!;
  assert.deepEqual(appended(started, grown), [{ key: 'text:0', text: 'hi' }]);
  const replaced = transcript.apply('session.text.ended', { ...data, text: 'bye' })!;
  assert.equal(appended(grown, replaced), undefined, 'text that was rewritten');
  assert.equal(appended(undefined, grown), undefined);
});
