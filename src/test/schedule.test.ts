import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { TESTED_OPENCODE } from '../core/compatibility';
import { GRACE_MS, prune, readSchedules, scheduleError, type ScheduledPrompt } from '../core/schedule';
import { fileClaims, Scheduler, type Claim } from '../host/scheduler';
import { parseMessage } from '../host/validate';
import { readyHub } from './fakes';

const START = 1_800_000_000_000;
const MINUTE = 60_000;

function memory(initial?: unknown) {
  let stored = initial;
  return {
    get: <T>() => structuredClone(stored) as T | undefined,
    update: async (_key: string, value: unknown) => void (stored = structuredClone(value)),
    read: () => stored as ScheduledPrompt[],
  };
}

function claims(): Claim {
  const taken = new Map<string, string>();
  const take = async (key: string, messageID: string) => {
    const holder = taken.get(key);
    if (holder === undefined) taken.set(key, messageID);
    return holder;
  };
  return Object.assign(take, { release: async (key: string) => void taken.delete(key) });
}

const tagged = (tag: string) => Object.assign(new Error(tag), { _tag: tag });

async function setup(options: { info?: Record<string, unknown> } = {}) {
  const base = await readyHub(options);
  const clock = { now: START };
  const store = memory();
  const claim = claims();
  const attention: ScheduledPrompt[] = [];
  const open = (from = store) =>
    new Scheduler(base.hub, from, claim, { now: () => clock.now, attention: (entry) => attention.push(entry) });
  const scheduler = open();
  const sent = () => base.calls.filter((call) => call.method === 'session.prompt').map((call) => call.input);
  const entry = () => scheduler.list()[0];
  /** Schedules one prompt for ten minutes from now. */
  const schedule = async (text = 'do the thing') => {
    assert.equal(await scheduler.create('ses_1', text, clock.now + 10 * MINUTE), undefined);
    return scheduler.list()[0].id;
  };
  /** Moves the clock on in small steps, as the heartbeat would see it. */
  const advance = async (minutes: number, using = scheduler) => {
    for (let i = 0; i < minutes; i++) {
      clock.now += MINUTE;
      await using.tick();
    }
  };
  return { ...base, clock, store, claim, attention, open, scheduler, sent, entry, schedule, advance };
}

test('stored schedules that are malformed or repeated are dropped, and old finished ones pruned', () => {
  const good = { id: 'a', sessionID: 's', directory: '/work', text: 't', at: 1, updatedAt: 1, status: 'pending' };
  assert.equal(readSchedules([good, good, null, 7, { ...good, id: 'b', status: 'soon' }, { ...good, id: 'c', at: 'x' }]).length, 1);
  assert.deepEqual(readSchedules({}), []);
  const done = { ...good, title: '', status: 'submitted' as const };
  const old = { ...done, id: 'old', updatedAt: 0 };
  const failed = { ...old, id: 'failed', status: 'failed' as const };
  assert.deepEqual(prune([old, failed, { ...done, updatedAt: START }], START).map((entry) => entry.id), ['failed', 'a']);
  assert.ok(scheduleError('  ', START + 1, START));
  assert.ok(scheduleError('x', START, START));
  assert.equal(scheduleError('x', START + 1, START), undefined);
});

test('a due prompt is sent once, queued rather than steered, and is kept in storage', async () => {
  const { scheduler, sent, entry, schedule, advance, store, hub } = await setup();
  await schedule();
  await advance(9);
  assert.equal(sent().length, 0);
  assert.equal(store.read()[0].status, 'pending');
  await advance(5);
  await scheduler.tick();
  assert.equal(sent().length, 1);
  assert.equal(sent()[0].delivery, 'queue');
  assert.equal(sent()[0].text, 'do the thing');
  assert.equal(sent()[0].metadata.ignition.requested, 'lmstudio/qwen');
  assert.equal(entry().status, 'submitted');
  assert.equal(store.read()[0].messageID, sent()[0].id);
  hub.dispose();
});

test('a busy chat is waited for, and sent to once when the response ends', async () => {
  const { sent, entry, schedule, advance, hub, scheduler } = await setup();
  await schedule();
  hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'ses_1' } } as any);
  await advance(40);
  assert.equal(entry().status, 'waiting');
  assert.equal(sent().length, 0);
  hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } } as any);
  await scheduler.tick();
  await scheduler.tick();
  assert.equal(sent().length, 1);
  assert.equal(entry().status, 'submitted');
  hub.dispose();
});

test('a pending permission request also holds it back', async () => {
  const { sent, entry, schedule, advance, hub } = await setup();
  await schedule();
  hub.permissions = [{ id: 'per_1', sessionID: 'ses_1', action: 'bash', resources: [] }];
  await advance(12);
  assert.equal(entry().status, 'waiting');
  assert.equal(sent().length, 0);
  hub.dispose();
});

test('a cancelled prompt is not sent, including one cancelled while being checked', async () => {
  const { scheduler, sent, entry, schedule, advance, client, clock, hub } = await setup();
  const id = await schedule();
  await scheduler.cancel(id);
  await advance(12);
  assert.equal(sent().length, 0);
  await scheduler.restore(id);
  assert.equal(entry().status, 'missed');

  assert.equal(await scheduler.edit(id, 'again', clock.now + MINUTE), undefined);
  const active = client.session.active;
  client.session.active = async () => {
    await scheduler.cancel(id);
    return {};
  };
  await advance(2);
  client.session.active = active;
  assert.equal(entry().status, 'cancelled');
  assert.equal(sent().length, 0);
  hub.dispose();
});

test('after a reload a slightly late prompt is sent and an old one is marked missed', async () => {
  const soon = await setup();
  await soon.schedule();
  soon.clock.now += 14 * MINUTE;
  const reopened = soon.open();
  await reopened.tick();
  assert.equal(soon.sent().length, 1);
  soon.hub.dispose();

  const late = await setup();
  await late.schedule();
  late.clock.now += 10 * MINUTE + GRACE_MS + 1;
  await late.open().tick();
  assert.equal(late.sent().length, 0);
  assert.equal(late.store.read()[0].status, 'missed');
  assert.equal(late.attention.length, 1);
  late.hub.dispose();
});

test('a waiting prompt is not fired after the computer slept', async () => {
  const { sent, entry, schedule, advance, clock, hub, scheduler } = await setup();
  await schedule();
  hub.active.add('ses_1');
  await advance(12);
  hub.active.delete('ses_1');
  clock.now += 6 * 60 * MINUTE;
  await scheduler.tick();
  assert.equal(entry().status, 'missed');
  assert.equal(sent().length, 0);
  assert.equal(await scheduler.sendNow(entry().id), undefined);
  assert.equal(sent().length, 1);
  hub.dispose();
});

test('while disconnected nothing is sent, and it becomes missed after the grace window', async () => {
  const { scheduler, sent, entry, schedule, advance, hub } = await setup();
  const id = await schedule();
  hub.onStatus('error', 'gone');
  assert.ok(await scheduler.sendNow(id));
  assert.equal(entry().status, 'pending');
  await advance(12);
  assert.equal(entry().status, 'pending');
  await advance(5);
  assert.equal(entry().status, 'missed');
  assert.equal(sent().length, 0);
  hub.dispose();
});

test('a send cut off by a reload is never repeated without being asked', async () => {
  const { sent, schedule, advance, client, store, open, clock, hub } = await setup();
  await schedule();
  client.session.prompt = () => new Promise(() => {});
  clock.now += 10 * MINUTE;
  void open().tick();
  while (store.read()[0].status !== 'sending') await new Promise((resolve) => setImmediate(resolve));
  const next = open(memory(store.read()));
  await advance(3, next);
  assert.equal(next.list()[0].status, 'failed');
  assert.equal(next.list()[0].uncertain, true);
  assert.equal(sent().length, 0);
  assert.ok(await next.edit(next.list()[0].id, 'other', clock.now + MINUTE));
  hub.dispose();
});

test('an unknown outcome is checked, not resent, and a retry reuses the id', async () => {
  const { scheduler, sent, entry, schedule, advance, client, calls, hub } = await setup();
  await schedule();
  const prompt = client.session.prompt;
  client.session.prompt = async (input: any) => {
    await prompt(input);
    throw new Error('socket hang up');
  };
  await advance(20);
  assert.equal(sent().length, 1);
  assert.equal(entry().status, 'failed');
  assert.equal(entry().uncertain, true);

  client.session.prompt = prompt;
  assert.equal(await scheduler.sendNow(entry().id), undefined);
  assert.ok(calls.some((call) => call.method === 'session.message.get'));
  assert.equal(sent().length, 2);
  assert.equal(sent()[1].id, sent()[0].id);
  assert.equal(entry().status, 'submitted');
  hub.dispose();
});

test('a retry of a message that did arrive sends nothing', async () => {
  const { scheduler, sent, entry, schedule, advance, client, hub } = await setup();
  await schedule();
  const prompt = client.session.prompt;
  client.session.prompt = async (input: any) => {
    await prompt(input);
    throw new Error('timeout');
  };
  await advance(11);
  client.session.message.get = async () => ({ id: entry().messageID });
  await scheduler.sendNow(entry().id);
  assert.equal(sent().length, 1);
  assert.equal(entry().status, 'submitted');
  hub.dispose();
});

test('two windows holding the same schedule send it once', async () => {
  const { sent, schedule, store, open, clock, hub } = await setup();
  await schedule();
  const first = open(memory(store.read()));
  const second = open(memory(store.read()));
  clock.now += 10 * MINUTE;
  await Promise.all([first.tick(), second.tick()]);
  assert.equal(sent().length, 1);
  const statuses = [first.list()[0].status, second.list()[0].status].sort();
  assert.deepEqual(statuses, ['failed', 'submitted']);
  hub.dispose();
});

test('a claim file can be taken only once', async () => {
  const directory = await mkdtemp(join(__dirname, 'claims-'));
  const [a, b] = [fileClaims(directory), fileClaims(directory)];
  const results = await Promise.all([a('x.1', 'msg_a'), b('x.1', 'msg_b')]);
  assert.equal(results.filter((result) => result === undefined).length, 1);
  assert.equal(await a('x.2', 'msg_c'), undefined);
  await rm(directory, { recursive: true, force: true });
});

test('a staged revert, another folder, a deleted chat and a refusal fail without sending', async () => {
  const cases: [string, (client: any) => void, RegExp][] = [
    ['revert', (c) => (c.session.get = async () => ({ revert: {}, location: { directory: '/work' } })), /revert/],
    ['folder', (c) => (c.session.get = async () => ({ location: { directory: '/elsewhere' } })), /folder/],
    ['deleted', (c) => (c.session.get = async () => Promise.reject(tagged('SessionNotFoundError'))), /no longer exists/],
    ['refused', (c) => (c.session.prompt = async () => Promise.reject(tagged('InvalidRequestError'))), /did not accept/],
  ];
  for (const [name, break_, expected] of cases) {
    const { sent, entry, schedule, advance, client, hub } = await setup();
    await schedule();
    break_(client);
    await advance(11);
    assert.equal(entry().status, 'failed', name);
    assert.match(entry().note!, expected, name);
    assert.ok(!entry().uncertain, name);
    assert.equal(sent().length, 0, name);
    hub.dispose();
  }
});

test("another folder's schedule is neither shown nor sent", async () => {
  const { open, sent, clock, hub } = await setup();
  const other = { id: 'x', sessionID: 'ses_9', directory: '/elsewhere', text: 't', at: START, updatedAt: START, status: 'pending' };
  const store = memory([other]);
  const scheduler = open(store);
  clock.now += MINUTE;
  await scheduler.tick();
  assert.equal(scheduler.list().length, 0);
  assert.equal(sent().length, 0);
  assert.equal(store.read().length, 1);
  hub.dispose();
});

test('a tab schedules only for the chat it shows, and commands are refused', async () => {
  const { chat, posted, scheduler, clock, hub } = await setup();
  await chat.open('ses_1');
  await chat.handle({ type: 'schedulePrompt', sessionID: 'ses_other', text: 'hi', at: clock.now + MINUTE });
  await chat.handle({ type: 'schedulePrompt', sessionID: 'ses_1', text: '/compact', at: clock.now + MINUTE });
  assert.equal(scheduler.list().length, 0);
  assert.equal(posted.filter((m) => m.type === 'scheduled' && m.error).length, 2);
  await chat.handle({ type: 'schedulePrompt', sessionID: 'ses_1', text: 'hi', at: clock.now + MINUTE });
  assert.equal(chat.state().scheduled?.[0].text, 'hi');
  await chat.handle({ type: 'scheduledAction', action: 'cancel', id: scheduler.list()[0].id });
  assert.equal(chat.state().scheduled?.[0].status, 'cancelled');
  assert.ok('error' in parseMessage({ type: 'schedulePrompt', sessionID: 'ses_1', text: 'hi', at: 'soon' }));
  assert.ok('error' in parseMessage({ type: 'scheduledAction', action: 'constructor', id: 'x' }));
  hub.dispose();
});

test('the extension loads at startup, and only a prompt still to be sent asks for a connection', async () => {
  const manifest = JSON.parse(await readFile(join(__dirname, '..', 'package.json'), 'utf8'));
  assert.ok(manifest.activationEvents.includes('onStartupFinished'));
  const { scheduler, schedule, clock, hub } = await setup();
  assert.equal(scheduler.needsConnection(), false);
  const id = await schedule();
  assert.equal(scheduler.needsConnection(), true);
  clock.now += 10 * MINUTE + GRACE_MS + 1;
  assert.equal(scheduler.needsConnection(), false);
  await scheduler.cancel(id);
  assert.equal(scheduler.needsConnection(), false);
  hub.dispose();
});

test('an unknown outcome stays unknown through a later failure or miss', async () => {
  const { scheduler, sent, entry, schedule, advance, client, clock, hub } = await setup();
  await schedule();
  const prompt = client.session.prompt;
  client.session.prompt = async (input: any) => {
    await prompt(input);
    throw new Error('timeout');
  };
  await advance(11);
  const get = client.session.get;
  client.session.get = async () => ({ revert: {}, location: { directory: '/work' } });
  await scheduler.sendNow(entry().id);
  client.session.get = get;
  const check = () => {
    assert.equal(entry().uncertain, true);
    assert.match(entry().note!, /not known whether/);
    assert.equal(entry().messageID, sent()[0].id);
  };
  assert.match(entry().note!, /revert/);
  check();

  hub.active.add('ses_1');
  await scheduler.sendNow(entry().id);
  assert.equal(entry().status, 'waiting');
  check();
  clock.now += 6 * 60 * MINUTE;
  await scheduler.tick();
  assert.equal(entry().status, 'missed');
  check();
  assert.ok(await scheduler.edit(entry().id, 'other', clock.now + MINUTE));
  assert.equal(sent().length, 1);
  hub.dispose();
});

test('sleep during a pass does not send what has since become too late', async () => {
  for (const sleepAt of [1, 2]) {
    const { sent, entry, schedule, advance, client, clock, hub } = await setup();
    await schedule();
    let reads = 0;
    client.session.active = async () => {
      if (++reads === sleepAt) clock.now += 6 * 60 * MINUTE;
      return {};
    };
    await advance(10);
    assert.equal(entry().status, 'missed', String(sleepAt));
    assert.equal(sent().length, 0);
    hub.dispose();
  }
});

test('a revert, a response or a permission request that appears just before sending holds it back', async () => {
  for (const kind of ['revert', 'busy', 'permission', 'unreadable']) {
    const { sent, entry, schedule, advance, client, hub, scheduler } = await setup();
    await schedule();
    const get = client.session.get;
    const active = client.session.active;
    let reads = 0;
    client.session.active = async () => {
      // The second read is the one made after the claim.
      if (++reads !== 2) return {};
      if (kind === 'busy') return { ses_1: {} };
      if (kind === 'unreadable') throw new Error('socket hang up');
      if (kind === 'permission') hub.permissions = [{ id: 'per_1', sessionID: 'ses_1', action: 'bash', resources: [] }];
      return {};
    };
    if (kind === 'revert') {
      let gets = 0;
      client.session.get = async (input: any) => ({ ...(await get(input)), ...(++gets === 2 ? { revert: {} } : {}) });
    }
    await advance(10);
    assert.equal(sent().length, 0, kind);
    assert.equal(entry().status, { revert: 'failed', busy: 'waiting', permission: 'waiting', unreadable: 'pending' }[kind], kind);
    assert.ok(!entry().uncertain, kind);
    const messageID = entry().messageID;

    // The claim was given back, so a later attempt sends once, under the same message id.
    client.session.get = get;
    client.session.active = active;
    hub.permissions = [];
    if (kind === 'revert') await scheduler.sendNow(entry().id);
    else await scheduler.tick();
    assert.equal(sent().length, 1, kind);
    assert.equal(sent()[0].id, messageID, kind);
    assert.equal(entry().status, 'submitted', kind);
    hub.dispose();
  }
});

test('a prompt being edited is held until its dialog or view is gone', async () => {
  for (const end of ['closed', 'reloaded', 'removed']) {
    const { chat, scheduler, sent, entry, schedule, advance, hub } = await setup();
    await chat.open('ses_1');
    const id = await schedule();
    await chat.handle({ type: 'editingScheduled', id });
    await advance(20);
    assert.equal(sent().length, 0, end);
    assert.equal(entry().status, 'pending', end);
    if (end === 'closed') await chat.handle({ type: 'editingScheduled' });
    else if (end === 'reloaded') await chat.handle({ type: 'ready' });
    else hub.removeChat(chat);
    await scheduler.tick();
    // Held past the grace window, it is reported rather than sent late.
    assert.equal(entry().status, 'missed', end);
    hub.dispose();
  }

  const { chat, sent, schedule, advance, client, hub, scheduler, entry } = await setup();
  await chat.open('ses_1');
  const id = await schedule();
  // Opened while the send was being prepared.
  client.session.switchModel = async () => {};
  const active = client.session.active;
  let reads = 0;
  client.session.active = async () => {
    if (++reads === 2) await chat.handle({ type: 'editingScheduled', id });
    return {};
  };
  await advance(11);
  assert.equal(sent().length, 0);
  assert.equal(entry().status, 'pending');
  client.session.active = active;
  await chat.handle({ type: 'editingScheduled' });
  await scheduler.tick();
  assert.equal(sent().length, 1);
  hub.dispose();
});

test('a prompt that lapsed while waiting is missed even if it was being edited', async () => {
  const { chat, scheduler, sent, entry, schedule, advance, clock, client, hub } = await setup();
  await chat.open('ses_1');
  const id = await schedule();
  client.session.active = async () => ({ ses_1: { type: 'busy' } });
  await advance(11);
  assert.equal(entry().status, 'waiting');
  await chat.handle({ type: 'editingScheduled', id });
  // Hours pass with no pass in between, as during sleep.
  clock.now += 300 * MINUTE;
  await scheduler.tick();
  client.session.active = async () => ({});
  await chat.handle({ type: 'editingScheduled' });
  await scheduler.tick();
  assert.equal(sent().length, 0);
  assert.equal(entry().status, 'missed');
  hub.dispose();
});

test('sendNow explains when another view is editing the prompt', async () => {
  const { chat, scheduler, sent, entry, schedule, hub } = await setup();
  await chat.open('ses_1');
  const id = await schedule();
  await chat.handle({ type: 'editingScheduled', id });
  const err = await scheduler.sendNow(id);
  assert.match(err ?? '', /being edited/);
  assert.equal(sent().length, 0);
  assert.equal(entry().status, 'pending');
  await chat.handle({ type: 'editingScheduled' });
  hub.dispose();
});

test('a due prompt while disconnected explains the delay and sends if reconnected within grace', async () => {
  const { chat, scheduler, sent, entry, schedule, advance, hub, client } = await setup();
  await chat.open('ses_1');
  await schedule();
  hub.onStatus('error', 'lost');
  await advance(11);
  assert.equal(entry().status, 'pending');
  assert.match(entry().note ?? '', /Waiting for OpenCode to reconnect/);
  assert.equal(sent().length, 0);

  hub.onStatus('ready', TESTED_OPENCODE);
  await hub.onReady(client);
  await scheduler.tick();
  assert.equal(entry().status, 'submitted');
  assert.equal(entry().note, undefined);
  assert.equal(sent().length, 1);
  hub.dispose();
});

test('a prompt held behind an unconfirmed message in the tab records why it is waiting', async () => {
  const { chat, client, sent, entry, schedule, advance, hub } = await setup();
  await chat.open('ses_1');
  await schedule();
  const lost = async () => {
    throw Object.assign(new Error('fetch failed'), { name: 'ClientError', reason: 'Transport' });
  };
  const { prompt } = client.session;
  Object.assign(client.session, { prompt: lost });
  await chat.send('did this arrive?');
  assert.equal(chat.state().blocked?.kind, 'unconfirmed');
  Object.assign(client.session, { prompt });
  await advance(11);
  assert.equal(entry().status, 'waiting');
  assert.match(entry().note ?? '', /unconfirmed/);
  assert.equal(sent().length, 0);
  hub.dispose();
});

test('rescheduling an entry updates its time and text and dispatches cleanly without duplicate sends', async () => {
  const { chat, scheduler, sent, entry, schedule, clock, hub } = await setup();
  await chat.open('ses_1');
  const id = await schedule('first');
  const err = await scheduler.edit(id, 'updated prompt', clock.now + 20 * MINUTE);
  assert.equal(err, undefined);
  assert.equal(entry().text, 'updated prompt');
  assert.equal(entry().status, 'pending');

  clock.now += 15 * MINUTE;
  await scheduler.tick();
  assert.equal(sent().length, 0);

  clock.now += 6 * MINUTE;
  await scheduler.tick();
  assert.equal(sent().length, 1);
  assert.equal(sent()[0].text, 'updated prompt');
  assert.equal(entry().status, 'submitted');
  hub.dispose();
});
