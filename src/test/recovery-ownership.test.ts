// Recovery as a conversation's own setting: what keeps it, what ends it, and what happens without a tab.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recovering, withoutPendingFailure } from '../core/presentation';
import { readyHub, until } from './fakes';

const GLM = { providerID: 'openrouter', id: 'z-ai/glm-5.3:free' };
const MODEL = { ...GLM, modelID: GLM.id, name: 'GLM', enabled: true, variants: [] };
const ERROR = {
  message: 'Provider returned error',
  status: 429,
  retryAfterMs: 5000,
  response: { body: JSON.stringify({ error: { code: 429, metadata: { limit_source: 'upstream_provider_shared_pool', provider_error_code: 'overloaded' } } }) },
};
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup(info: Record<string, unknown> = {}) {
  const timers: (() => void)[] = [];
  const base = await readyHub(
    { info: { model: GLM, agent: 'plan', ...info }, models: [MODEL] },
    [],
    {
      random: () => 0,
      schedule: (run) => (timers.push(run), run as any),
      cancel: (run) => void timers.splice(timers.indexOf(run as any), 1),
    },
  );
  const told: [string, string | undefined][] = [];
  base.hub.onUnwatchedRecovery = (id, stopped) => told.push([id, stopped]);
  await base.chat.open('ses_1');
  const count = (method: string) => base.calls.filter((call) => call.method === method).length;
  const event = (type: string, data: Record<string, unknown> = {}, sessionID = 'ses_1') =>
    base.hub.onEvent({ type: `session.${type}`, data: { sessionID, ...data } } as any);
  const begin = (sessionID = 'ses_1') => {
    event('execution.started', {}, sessionID);
    event('step.started', { assistantMessageID: 'a', agent: 'plan', model: GLM }, sessionID);
  };
  const fail = (sessionID = 'ses_1') => (begin(sessionID), event('execution.failed', { error: ERROR }, sessionID));
  const view = () => base.hub.recovery.view('ses_1');
  return { ...base, timers, told, count, event, begin, fail, view, fire: () => timers.shift()!() };
}
const on = (chat: { handle(message: unknown): Promise<void> }) => chat.handle({ type: 'setCongestionRecovery', enabled: true });

test('sending, stopping, compacting and finishing each end the wait but not the choice', async () => {
  const s = await setup();
  await on(s.chat);
  const ways: Record<string, () => unknown> = {
    send: () => s.chat.send('something else'),
    stop: () => s.chat.stop(),
    compact: () => ((s.client.session.compact = async () => {}), s.chat.handle({ type: 'compact' })),
    success: () => s.event('execution.succeeded'),
  };
  for (const [name, run] of Object.entries(ways)) {
    s.fail();
    assert.equal(s.view().waiting?.attempt, 1, name);
    await run();
    assert.deepEqual(s.view(), { enabled: true }, name);
    assert.equal(s.timers.length, 0, name);
  }
  assert.equal(s.count('session.synthetic'), 0);
  await s.chat.handle({ type: 'setCongestionRecovery', enabled: false });
  s.fail();
  assert.equal(s.view().waiting, undefined);
  s.hub.dispose();
});

test('a response the user stopped is not recovered when it fails before the stop lands', async () => {
  const s = await setup();
  await on(s.chat);
  s.begin();
  await s.chat.stop();
  s.event('step.started', { assistantMessageID: 'b', agent: 'plan', model: GLM });
  s.event('execution.failed', { error: ERROR });
  assert.deepEqual(s.view(), { enabled: true });
  s.fail();
  assert.equal(s.view().waiting?.attempt, 1, 'the next one is');
  s.hub.dispose();
});

test('a continuation cancelled before it started is not recovered when it runs and fails', async () => {
  const s = await setup();
  await on(s.chat);
  s.fail();
  s.fire();
  await until(() => s.count('session.synthetic') === 1);
  await s.chat.handle({ type: 'cancelCongestionRecovery' });
  s.fail();
  assert.deepEqual(s.view(), { enabled: true });
  s.hub.dispose();
});

test('a message sent while a continuation is being submitted withdraws it without interrupting the message', async () => {
  const s = await setup();
  await on(s.chat);
  s.fail();
  let accept!: (value: unknown) => void;
  let id = '';
  s.client.session.synthetic = (input: any) => ((id = input.id), new Promise((resolve) => (accept = resolve)));
  s.fire();
  await until(() => !!id);
  await s.chat.send('new work');
  accept({ id, sessionID: 'ses_1' });
  await until(() => s.count('session.inbox.cancel') === 1);
  await settle();
  assert.equal(s.count('session.interrupt'), 0);
  assert.deepEqual(s.view(), { enabled: true });
  s.hub.dispose();
});

test('a cancelled continuation whose delivery is unknown turns recovery off and says why', async () => {
  const s = await setup();
  await on(s.chat);
  s.fail();
  let lose!: (error: Error) => void;
  s.client.session.synthetic = () => new Promise((_, reject) => (lose = reject));
  s.fire();
  await until(() => !!lose);
  await s.chat.stop();
  lose(new Error('network lost'));
  await until(() => !s.view().enabled);
  assert.match(s.view().stopped ?? '', /not known whether/);
  s.hub.dispose();
});

test('closing the tab keeps a wait going, says so once, and reopening shows it', async () => {
  const s = await setup();
  await on(s.chat);
  s.fail();
  s.hub.removeChat(s.chat);
  await settle();
  assert.deepEqual(s.told, [['ses_1', undefined]]);
  s.fire();
  await until(() => s.count('session.synthetic') === 1);
  s.fail();
  await settle();
  assert.equal(s.view().waiting?.attempt, 2);
  assert.equal(s.told.length, 1);
  const again = s.hub.createChat(() => {});
  await again.open('ses_1');
  assert.equal(again.state().recovery?.waiting?.attempt, 2);
  s.hub.dispose();
  assert.equal(s.timers.length, 0);
});

test('a failure after the tab closed is recovered, and its end is reported', async () => {
  const s = await setup();
  await on(s.chat);
  s.begin();
  s.hub.removeChat(s.chat);
  await settle();
  assert.deepEqual(s.told, [], 'nothing is being recovered yet');
  s.event('execution.failed', { error: ERROR });
  await until(() => s.told.length === 1);
  s.client.session.active = async () => ({ ses_1: {} });
  s.fire();
  await until(() => s.told.length === 2);
  assert.match(s.told[1][1] ?? '', /already running/);
  assert.equal(s.count('session.synthetic'), 0);
  s.hub.dispose();
});

test('without a tab, queued input OpenCode reports ends the wait, and nothing is sent while it cannot say', async () => {
  const s = await setup();
  await on(s.chat);
  s.hub.removeChat(s.chat);
  s.client.session.inbox.list = async () => [{ id: 'u', type: 'user' }];
  s.fail();
  await until(() => !!s.view().stopped);
  assert.match(s.view().stopped ?? '', /already queued/);
  s.client.session.inbox.list = async () => { throw new Error('unreadable'); };
  s.fail();
  await settle();
  assert.equal(s.view().waiting?.attempt, 1);
  s.fire();
  await until(() => !!s.view().stopped);
  assert.match(s.view().stopped ?? '', /could not be verified/);
  s.client.session.inbox.list = async () => [];
  s.fail();
  s.event('inbox.enqueued', { inboxID: 'u2', item: { type: 'user', payload: { text: 'from elsewhere' } } });
  assert.deepEqual(s.view(), { enabled: true });
  assert.equal(s.count('session.synthetic'), 0);
  s.hub.dispose();
});

test('an unwatched wait or continuation can be cancelled, and turned off, without opening the chat', async () => {
  const s = await setup();
  await on(s.chat);
  s.fail();
  s.hub.removeChat(s.chat);
  await s.hub.cancelRecovery('ses_1');
  assert.deepEqual(s.view(), { enabled: true });
  assert.equal(s.count('session.interrupt'), 0);
  s.fail();
  s.fire();
  await until(() => s.count('session.synthetic') === 1);
  await settle();
  await s.hub.cancelRecovery('ses_1', true);
  assert.equal(s.count('session.interrupt'), 1);
  assert.equal(s.view().enabled, false);
  s.hub.dispose();
});

test('a subagent is never recovered unwatched, and nothing it does follows from its parent', async () => {
  const s = await setup({ parentID: 'ses_parent' });
  const parent = s.hub.createChat(() => {});
  s.client.session.get = async ({ sessionID }: any) => ({ id: sessionID, title: 'Chat', agent: 'plan', model: GLM, location: { directory: '/work' }, ...(sessionID === 'ses_1' ? { parentID: 'ses_parent' } : {}) });
  await parent.open('ses_parent');
  await on(parent);
  s.fail();
  assert.deepEqual(s.view(), { enabled: false }, 'the parent being on turns nothing on below it');
  await on(s.chat);
  s.fail();
  assert.equal(s.view().waiting?.attempt, 1, 'an open subagent the user turned on is followed');
  s.hub.removeChat(s.chat);
  assert.deepEqual(s.view(), { enabled: false });
  s.fail();
  assert.equal(s.timers.length, 0);
  assert.equal(s.count('session.synthetic'), 0);
  s.hub.dispose();
});

test('a chat that turns out to be a subagent is not continued without a tab', async () => {
  const s = await setup();
  await on(s.chat);
  s.fail();
  s.hub.removeChat(s.chat);
  const get = s.client.session.get;
  s.client.session.get = async (input: any) => ({ ...(await get(input)), parentID: 'ses_parent' });
  s.fire();
  await until(() => !!s.view().stopped);
  assert.match(s.view().stopped ?? '', /belongs to another/);
  assert.equal(s.view().enabled, false);
  assert.equal(s.count('session.synthetic'), 0);
  s.hub.dispose();
});

test('deleting, moving and disconnecting clean up after a closed tab, and reconnecting revives nothing', async () => {
  const s = await setup();
  for (const [type, data] of [['deleted', {}], ['moved', { location: { directory: '/elsewhere' } }]] as const) {
    const chat = s.hub.createChat(() => {});
    s.hub.elsewhere.clear();
    await chat.open('ses_1');
    await on(chat);
    s.fail();
    s.hub.removeChat(chat);
    s.hub.removeChat(s.chat);
    s.event(type, data);
    assert.deepEqual(s.view(), { enabled: false }, type);
    assert.equal(s.timers.length, 0, type);
  }
  s.hub.elsewhere.clear();
  const chat = s.hub.createChat(() => {});
  await chat.open('ses_1');
  await on(chat);
  s.fail();
  s.hub.removeChat(chat);
  s.hub.onStatus('connecting');
  s.hub.onStatus('ready');
  await s.hub.onReady(s.client);
  assert.equal(s.view().enabled, false);
  s.fail();
  assert.equal(s.timers.length, 0);
  s.hub.dispose();
});

test('whenever recovery hides the failure it works on, the line that stands in for it is shown', () => {
  const failed = [{ kind: 'notice' as const, id: 'n', tone: 'error' as const, outcome: 'failed' as const, text: 'Congested' }];
  assert.deepEqual(withoutPendingFailure(failed), { items: [], reason: 'Congested' });
  assert.equal(recovering({ enabled: true, waiting: { attempt: 1, at: 1 } }), true);
  assert.equal(recovering({ enabled: true, continuing: { attempt: 1 } }), true, 'also before the continuation has started');
  assert.equal(recovering({ enabled: true, stopped: 'why' }), false);
});

test('text that is never sent leaves a pending recovery alone', async () => {
  const s = await setup();
  await on(s.chat);
  s.fail();
  s.ui.pick = async () => undefined;
  await s.chat.send('/model');
  assert.equal(s.view().waiting?.attempt, 1, 'one of Ignition\'s own actions');
  s.hub.catalogFresh = false;
  await s.chat.send('not now');
  assert.equal(s.view().waiting?.attempt, 1, 'a message that was given back');
  s.hub.catalogFresh = true;
  s.client.session.get = async () => Promise.reject(new Error('no answer'));
  await s.chat.send('not now either');
  assert.equal(s.view().waiting?.attempt, 1, 'a message whose chat could not be checked');
  assert.equal(s.count('session.prompt'), 0);
  s.hub.dispose();
});

test('a continuation that was cancelled and may still have arrived is interrupted, and that is said', async () => {
  const s = await setup();
  await on(s.chat);
  s.fail();
  s.hub.removeChat(s.chat);
  await settle();
  let lose!: (error: Error) => void;
  let sent = false;
  s.client.session.synthetic = () => ((sent = true), new Promise((_, reject) => (lose = reject)));
  s.fire();
  await until(() => sent);
  await s.hub.cancelRecovery('ses_1');
  lose(new Error('timed out'));
  await until(() => s.count('session.interrupt') > 0);
  assert.match(s.told.at(-1)?.[1] ?? '', /not known whether/);
  assert.equal(s.view().enabled, false);
  s.hub.dispose();
});

test('losing the connection is said of a chat that recovers without a tab', async () => {
  const s = await setup();
  await on(s.chat);
  s.fail();
  s.hub.removeChat(s.chat);
  await settle();
  s.hub.onStatus('error', 'gone');
  assert.equal(s.told.length, 2);
  assert.match(s.told[1][1] ?? '', /disconnected/);
  assert.equal(s.view().enabled, false);
  s.hub.dispose();
});

test('a tab that is still reading the chat stands in the way of neither recovery nor cancelling it', async () => {
  const s = await setup();
  await on(s.chat);
  s.fail();
  s.hub.removeChat(s.chat);
  await settle();
  const get = s.client.session.get;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let reads = 0;
  s.client.session.get = async (input: any) => (reads++ ? get(input) : (await held, get(input)));
  const opening = s.hub.createChat(() => {});
  const opened = opening.open('ses_1');
  assert.equal(opening.shows('ses_1'), true);
  s.fire();
  await until(() => s.count('session.synthetic') === 1);
  // It was accepted and has not started, so it is taken out of the queue too.
  await s.hub.cancelRecovery('ses_1', true);
  assert.equal(s.count('session.inbox.cancel'), 1);
  assert.equal(s.count('session.interrupt'), 1);
  assert.equal(s.view().enabled, false);
  release();
  await opened;
  s.hub.dispose();
});

test('a cancelled continuation is interrupted when it arrives late, unless the user has started something since', async () => {
  for (const then of ['nothing', 'on again', 'compact'] as const) {
    const s = await setup();
    await on(s.chat);
    s.fail();
    let arrive!: (value: unknown) => void;
    let sent = false;
    s.client.session.synthetic = () => ((sent = true), new Promise((resolve) => (arrive = resolve)));
    s.client.session.compact = async () => undefined;
    s.fire();
    await until(() => sent);
    s.hub.recovery.setEnabled('ses_1', false);
    if (then === 'on again') s.hub.recovery.setEnabled('ses_1', true);
    if (then === 'compact') await s.chat.handle({ type: 'compact' });
    arrive({ sessionID: 'ses_1' });
    await until(() => s.count('session.inbox.cancel') > 0);
    await settle();
    assert.equal(s.count('session.interrupt'), then === 'compact' ? 0 : 1, then);
    s.hub.dispose();
  }
});

test('what the user starts while a cancelled continuation is being withdrawn is not interrupted', async () => {
  for (const [then, lost] of [['message', false], ['on again', true], ['notice dismissed', true]] as const) {
    const s = await setup();
    await on(s.chat);
    s.fail();
    let settleSent!: () => void;
    let sent = false;
    s.client.session.synthetic = () => ((sent = true), new Promise((resolve, reject) => (settleSent = () => (lost ? reject(new Error('timed out')) : resolve({ sessionID: 'ses_1' })))));
    const withdraw = s.client.session.inbox.cancel;
    let withdrawing = false;
    let withdrawn!: () => void;
    s.client.session.inbox.cancel = async (input: any) => ((withdrawing = true), await new Promise<void>((resolve) => (withdrawn = resolve)), withdraw(input));
    s.fire();
    await until(() => sent);
    s.hub.recovery.setEnabled('ses_1', false);
    if (then === 'on again') s.hub.recovery.setEnabled('ses_1', true);
    if (then === 'notice dismissed') s.hub.recovery.dismissNotice('ses_1');
    settleSent();
    await until(() => withdrawing);
    if (then === 'message') s.hub.recovery.onUserInput('ses_1');
    withdrawn();
    await settle();
    await settle();
    assert.equal(s.count('session.interrupt'), then === 'message' ? 0 : 1, then);
    s.hub.dispose();
  }
});
