import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { TESTED_OPENCODE } from '../core/compatibility';
import { GRACE_MS, prune, readSchedules, repeatLabel, scheduleError, validRepeat, type ScheduledPrompt } from '../core/schedule';
import { ScheduleStore } from '../host/schedule-store';
import { Scheduler } from '../host/scheduler';
import { parseMessage } from '../host/validate';
import { readyHub } from './fakes';

const START = 1_800_000_000_000;
const MINUTE = 60_000;

const directories: string[] = [];
after(async () => {
  for (const directory of directories) {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  }
});

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { release = resolve; });
  return { reached, release };
}

const tagged = (tag: string) => Object.assign(new Error(tag), { _tag: tag });

async function setup(options: { info?: Record<string, unknown> } = {}, initial?: unknown) {
  const base = await readyHub(options);
  const clock = { now: START };
  const directory = await mkdtemp(join(tmpdir(), 'ignition-schedule-'));
  directories.push(directory);
  const store = new ScheduleStore(directory, () => initial);
  const attention: ScheduledPrompt[] = [];
  const open = (hub = base.hub) => new Scheduler(hub, new ScheduleStore(directory, () => initial), {
    now: () => clock.now, attention: (entry) => attention.push(entry),
  });
  const scheduler = new Scheduler(base.hub, store, { now: () => clock.now, attention: entry => attention.push(entry) });
  const sent = () => base.calls.filter((call) => call.method === 'session.prompt').map((call) => call.input);
  const entry = () => scheduler.list()[0];
  /** Schedules one prompt for ten minutes from now. */
  const schedule = async (text = 'do the thing') => {
    assert.equal(await scheduler.create('ses_1', text, clock.now + 10 * MINUTE), undefined);
    return scheduler.list().find((entry) => entry.text === text)!.id;
  };
  /** Moves the clock on in small steps, as the heartbeat would see it. */
  const advance = async (minutes: number, using = scheduler) => {
    for (let i = 0; i < minutes; i++) {
      clock.now += MINUTE;
      await using.tick();
    }
  };
  return { ...base, clock, directory, store, attention, open, scheduler, sent, entry, schedule, advance };
}

test('stop markers are validated and optional only for recurring prompts', () => {
  const base = { type: 'schedulePrompt', text: 'task', at: START, repeat: 5 };
  for (const marker of ['', 'x\nrun', 'x'.repeat(65), 'two words']) {
    assert.ok('error' in parseMessage({ ...base, stop: { marker, append: true } }));
  }
  assert.ok('error' in parseMessage({ ...base, repeat: undefined, stop: { marker: 'DONE', append: true } }));
  assert.ok('message' in parseMessage({ ...base, stop: { marker: 'DONE', append: false } }));
});

test('a completed answer stops only the matching recurring occurrence and survives restart', async () => {
  const { scheduler, open, hub, client, sent, advance, entry } = await setup();
  const stop = { marker: 'JOB_FINISHED', append: true };
  await scheduler.create('ses_1', 'task', START, 5, 'available', undefined, stop);
  await scheduler.tick();
  assert.equal(sent().length, 1);
  assert.equal(entry().text, 'task');
  assert.equal(sent()[0].text.split('JOB_FINISHED').length, 2);
  const input = { type: 'user', id: sent()[0].id };
  const answer = { type: 'assistant', finish: 'stop', content: [{ type: 'text', text: 'Done\r\nJOB_FINISHED' }] };
  const report = async (data: unknown[]) => {
    client.message.list = async () => ({ data, cursor: {} });
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    await scheduler.tick();
  };
  for (const other of [
    [{ ...answer, finish: undefined }, input],
    [{ ...answer, content: [{ type: 'reasoning', text: stop.marker }, { type: 'tool', id: stop.marker }] }, input],
    [{ ...answer, content: [{ type: 'text', text: 'Mention JOB_FINISHED' }] }, input],
    [answer, { type: 'user', id: 'other' }, input],
  ]) {
    await report(other);
    assert.equal(entry().status, 'pending');
  }
  await report([answer, { type: 'assistant', finish: 'tool-calls' }, input]);
  assert.equal(entry().status, 'paused');
  assert.match(entry().note!, /JOB_FINISHED/);
  scheduler.dispose();
  const restored = open();
  await advance(10, restored);
  assert.equal(restored.list()[0].status, 'paused');
  assert.equal(sent().length, 1);
  await restored.resume(restored.list()[0]);
  await advance(5, restored);
  assert.equal(sent().length, 2);
  assert.equal(sent()[0].text, sent()[1].text);
  restored.dispose();
  hub.dispose();
});

test('a busy stop check cannot race an idle delivery check and send before the answer is verified', async () => {
  const { scheduler, client, hub, advance, sent, entry } = await setup();
  await scheduler.create('ses_1', 'task', START, 5, 'available', undefined, { marker: 'DONE', append: true });
  await scheduler.tick();
  let first = true;
  client.session.active = async () => {
    if (!first) return {};
    first = false;
    return { ses_1: {} };
  };
  await advance(5);
  assert.equal(sent().length, 1);
  assert.equal(entry().status, 'waiting');
  client.message.list = async () => ({ data: [
    { type: 'assistant', finish: 'stop', content: [{ type: 'text', text: 'DONE' }] },
    { type: 'user', id: sent()[0].id },
  ], cursor: {} });
  await scheduler.tick();
  assert.equal(sent().length, 1);
  assert.match(entry().note!, /Stopped on marker/);
  scheduler.dispose();
  hub.dispose();
});

test('unattributable answers cannot silently start another occurrence', async () => {
  const { scheduler, client, hub, advance, sent, entry } = await setup();
  await scheduler.create('ses_1', 'task', START, 5, 'available', undefined, { marker: 'DONE', append: false });
  await scheduler.tick();
  client.message.list = async () => ({ data: [
    { type: 'assistant', finish: 'stop', content: [{ type: 'text', text: 'Unrelated' }] },
    { type: 'user', id: 'different' },
  ], cursor: {} });
  await advance(5);
  assert.equal(entry().status, 'paused');
  assert.equal(sent().length, 1);
  assert.equal(sent()[0].text, 'task');
  scheduler.dispose();
  hub.dispose();
});

test('a transient session mismatch cannot bypass marker verification', async () => {
  const { scheduler, client, hub, advance, sent, entry } = await setup();
  await scheduler.create('ses_1', 'task', START, 5, 'available', undefined, { marker: 'DONE', append: true });
  await scheduler.tick();
  const get = client.session.get;
  let first = true;
  client.session.get = async (input: unknown) => {
    const info = await get(input);
    if (!first) return info;
    first = false;
    return { ...info, id: 'different' };
  };
  await advance(5);
  assert.equal(entry().status, 'failed');
  assert.equal(sent().length, 1);
  scheduler.dispose();
  hub.dispose();
});

test('an answer beyond the marker inspection window holds the schedule for review', async () => {
  const { scheduler, client, hub, advance, sent, entry } = await setup();
  await scheduler.create('ses_1', 'task', START, 5, 'available', undefined, { marker: 'DONE', append: true });
  await scheduler.tick();
  client.message.list = async () => ({ data: [
    { type: 'assistant', finish: 'stop', content: [{ type: 'text', text: 'DONE' }] },
    ...Array.from({ length: 99 }, () => ({ type: 'assistant', finish: 'tool-calls' })),
  ], cursor: { next: 'older' } });
  await advance(5);
  assert.equal(entry().status, 'paused');
  assert.match(entry().note!, /Could not associate/);
  assert.equal(sent().length, 1);
  scheduler.dispose();
  hub.dispose();
});

test('recurrence keeps a single identity and follows the grid through busy work and downtime', async () => {
  const { scheduler, clock, advance, entry, sent, hub, open } = await setup();
  const at = START + 10 * MINUTE;
  assert.equal(await scheduler.create('ses_1', 'continue', at, 30), undefined);
  const id = entry().id;
  await advance(10);
  assert.equal(entry().at, at + 30 * MINUTE);
  hub.active.add('ses_1');
  await advance(72);
  assert.equal(entry().status, 'waiting');
  assert.equal(sent().length, 1);
  hub.active.clear();
  await scheduler.tick();
  assert.equal(sent().length, 2);
  assert.equal(entry().at, at + 90 * MINUTE);
  assert.equal(entry().id, id);
  assert.notEqual(sent()[0].id, sent()[1].id);
  clock.now += 200 * MINUTE;
  const reopened = open();
  await reopened.tick();
  assert.equal(sent().length, 2);
  assert.equal(entry().id, id);
  assert.equal(reopened.list()[0].at, at + 300 * MINUTE);
  await Promise.all([scheduler.tick(), reopened.tick()]);
  assert.equal(sent().length, 2);
  hub.dispose();
});

test('pause removes the previous native inbox occurrence only, and resume skips missed times', async () => {
  const { scheduler, clock, entry, advance, sent, hub, client, calls } = await setup();
  await scheduler.create('ses_1', 'continue', START + MINUTE, 60);
  await advance(1);
  const id = sent()[0].id;
  client.session.inbox.list = async () => [{ id }, { id: 'unrelated' }];
  const removed: string[] = [];
  client.session.inbox.cancel = async ({ inboxID }: { inboxID: string }) => removed.push(inboxID);
  await advance(60);
  assert.equal(entry().status, 'waiting');
  assert.equal(sent().length, 1);
  assert.equal(await scheduler.pause(entry()), undefined);
  assert.deepEqual(removed, [id]);
  assert.equal(entry().status, 'paused');
  clock.now += 150 * MINUTE;
  await scheduler.tick();
  assert.equal(await scheduler.resume(entry()), undefined);
  assert.equal(entry().at, START + 241 * MINUTE);
  assert.equal(await scheduler.cancel(entry()), undefined);
  assert.equal(scheduler.list().length, 0);
  assert.equal(calls.some(call => call.method === 'session.interrupt'), false);
  hub.dispose();
});

test('recurring edits replace the pending slot and stale controls cannot claim it', async () => {
  const { scheduler, entry, advance, sent, hub, chat } = await setup();
  await chat.open('ses_1');
  await scheduler.create('ses_1', 'old', START + MINUTE, 30);
  const original = entry();
  chat.onEvent('session.retry.scheduled', { sessionID: 'ses_1', attempt: 1, error: 'rate limit', next: START + 20 * MINUTE });
  await advance(1);
  assert.equal(entry().status, 'waiting');
  assert.equal(sent().length, 0);
  assert.equal(await scheduler.edit(entry(), 'new', START + 5 * MINUTE, 180), undefined);
  assert.equal(entry().id, original.id);
  assert.ok(await scheduler.cancel(original));
  await advance(4);
  assert.equal(sent().length, 0);
  chat.onEvent('session.execution.succeeded', { sessionID: 'ses_1' });
  await scheduler.tick();
  assert.equal(sent().length, 1);
  assert.equal(sent()[0].text, 'new');
  assert.equal(sent()[0].sessionID, 'ses_1');
  assert.equal(entry().at, START + 185 * MINUTE);
  hub.dispose();
});

test('uncertain second occurrence stays readable after restart and late receipt checks never resend', async () => {
  const { scheduler, entry, advance, sent, client, hub, clock, open, store } = await setup();
  await scheduler.create('ses_1', 'continue', START + MINUTE, 30);
  await advance(1);
  let attempts = 0;
  client.session.prompt = async () => { attempts++; throw new Error('No response'); };
  await advance(30);
  assert.equal(entry().uncertain, true);
  assert.equal(entry().previousID, undefined);
  clock.now += 120 * MINUTE;
  const reopened = open();
  assert.ok(await reopened.sendNow(reopened.list()[0]));
  assert.equal(attempts, 1);
  assert.equal(store.read()[0].status, 'failed');
  assert.equal(await reopened.dismiss(reopened.list()[0]), undefined);
  assert.equal(store.read().length, 0);
  assert.equal(sent().length, 1);
  hub.dispose();
});

test('interrupted pause holds the schedule until the inbox can be checked again', async () => {
  const { scheduler, entry, advance, client, hub, open } = await setup();
  await scheduler.create('ses_1', 'continue', START + MINUTE, 60);
  await advance(1);
  client.session.inbox.list = async () => { throw new Error('unavailable'); };
  assert.ok(await scheduler.pause(entry()));
  const reopened = open();
  assert.equal(reopened.list()[0].status, 'paused');
  assert.ok(await reopened.resume(reopened.list()[0]));
  client.session.inbox.list = async () => [];
  assert.equal(await reopened.resume(reopened.list()[0]), undefined);
  assert.equal(reopened.list()[0].status, 'pending');
  hub.dispose();
});

test('two recurring schedules retain distinct targets across chat switches and concurrent passes', async () => {
  const { scheduler, clock, sent, client, hub, chat, open } = await setup();
  const get = client.session.get;
  client.session.get = async (request: { sessionID: string }) => ({ ...await get(request), id: request.sessionID });
  await chat.open('ses_1');
  await scheduler.create('ses_1', 'first', START + MINUTE, 30);
  await scheduler.create('ses_2', 'second', START + MINUTE, 60);
  await chat.open('ses_2');
  const other = open();
  clock.now += MINUTE;
  await Promise.all([scheduler.tick(), other.tick()]);
  assert.deepEqual(sent().map(item => [item.sessionID, item.text]).sort(), [['ses_1', 'first'], ['ses_2', 'second']]);
  scheduler.reload();
  assert.equal(new Set(scheduler.list().map(item => item.id)).size, 2);
  assert.deepEqual(scheduler.list().map(item => item.at), [START + 31 * MINUTE, START + 61 * MINUTE]);
  hub.permissions = [{ id: 'per_1', sessionID: 'ses_1', action: 'shell', resources: [] }];
  clock.now += 30 * MINUTE;
  await scheduler.tick();
  assert.equal(scheduler.forSession('ses_1')[0].status, 'waiting');
  assert.equal(sent().length, 2);
  hub.dispose();
});

test('interval bounds and labels cover existing and custom schedules', () => {
  for (const minutes of [5, 10, 30, 60, 180, 1440, 43200]) assert.ok(validRepeat(minutes));
  for (const invalid of [0, 4, 5.5, 43201, Infinity, '10']) assert.equal(validRepeat(invalid), false);
  assert.equal(repeatLabel(180), 'Every 3 hours');
  assert.equal(repeatLabel(1440), 'Every 1 day');
  assert.equal(repeatLabel(10, true), 'Every 10m');
  const message = { type: 'schedulePrompt', sessionID: 'ses_1', text: 'hi', at: 0 };
  assert.ok('error' in parseMessage({ ...message, start: 'available' }));
  assert.ok('error' in parseMessage({ ...message, start: 'keep', repeat: 10 }));
  assert.ok('error' in parseMessage({ ...message, start: 'invalid', repeat: 10 }));
});

test('relative starts use save time and editing preserves the exact stored occurrence', async () => {
  const { scheduler, hub, clock, client, entry, open, sent } = await setup();
  const get = client.session.get;
  client.session.get = async (request: unknown) => { clock.now += 1234; return get(request); };
  assert.equal(await scheduler.create('ses_1', 'first', 0, 10, 'interval'), undefined);
  const due = clock.now + 10 * MINUTE;
  assert.equal(entry().at, due);
  assert.equal(await scheduler.edit(entry(), 'edited', 0, 10, 'keep'), undefined);
  assert.equal(open().list()[0].at, due);
  assert.equal(await scheduler.edit(entry(), 'edited', 0, 10, 'available'), undefined);
  hub.active.add('ses_1');
  await scheduler.tick();
  assert.equal(entry().status, 'waiting');
  assert.equal(sent().length, 0);
  hub.active.clear();
  await scheduler.tick();
  assert.equal(sent().length, 1);
  assert.equal(entry().at, due);
  hub.dispose();
});

test('editing a blocked recurrence without a new start does not retry it', async () => {
  const { scheduler, hub, entry } = await setup();
  await scheduler.create('ses_1', 'old', 0, 10, 'available');
  let attempts = 0;
  hub.client!.session.prompt = async () => {
    attempts++;
    throw tagged('InvalidRequestError');
  };
  await scheduler.tick();
  assert.equal(attempts, 1);
  assert.equal(entry().status, 'failed');
  const note = entry().note;
  assert.equal(await scheduler.edit(entry(), 'new', 0, 10, 'keep'), undefined);
  assert.equal(entry().note, note);
  assert.equal(entry().status, 'failed');
  await scheduler.tick();
  assert.equal(attempts, 1);
  assert.equal(entry().status, 'failed');
  hub.dispose();
});

test('invalid recurrence cannot become a one-time prompt', async () => {
  const { scheduler, hub } = await setup();
  assert.ok('error' in parseMessage({ type: 'schedulePrompt', sessionID: 'ses_1', text: 'hi', at: START + MINUTE, repeat: 0 }));
  assert.deepEqual(readSchedules([{ id: 'x', sessionID: 's', directory: '/work', text: 'hi', at: START, updatedAt: START, status: 'pending', repeat: -1 }]), []);
  assert.equal(scheduler.list().length, 0);
  hub.dispose();
});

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

test('an empty workspace does not notify listeners on every heartbeat', async () => {
  const { scheduler, hub } = await setup();
  let changes = 0;
  scheduler.onDidChange(() => changes++);
  await scheduler.tick();
  await scheduler.tick();
  assert.equal(changes, 0);
  hub.dispose();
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
  await schedule();
  await scheduler.cancel(entry());
  await advance(12);
  assert.equal(sent().length, 0);
  await scheduler.restore(entry());
  assert.equal(entry().status, 'missed');

  assert.equal(await scheduler.edit(entry(), 'again', clock.now + MINUTE), undefined);
  const active = client.session.active;
  client.session.active = async () => {
    await scheduler.cancel(entry());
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
  assert.equal(await scheduler.sendNow(entry()), undefined);
  assert.equal(sent().length, 1);
  hub.dispose();
});

test('while disconnected nothing is sent, and it becomes missed after the grace window', async () => {
  const { scheduler, sent, entry, schedule, advance, hub } = await setup();
  await schedule();
  hub.onStatus('error', 'gone');
  assert.ok(await scheduler.sendNow(entry()));
  assert.equal(entry().status, 'pending');
  await advance(12);
  assert.equal(entry().status, 'pending');
  await advance(5);
  assert.equal(entry().status, 'missed');
  assert.equal(sent().length, 0);
  hub.dispose();
});

test('a send cut off by a reload is never repeated without being asked', async () => {
  const { sent, schedule, advance, client, open, clock, hub, scheduler } = await setup();
  await schedule();
  const called = barrier();
  const finish = barrier();
  const prompt = client.session.prompt;
  client.session.prompt = async (input: any) => {
    await prompt(input);
    called.release();
    await finish.reached;
    throw new Error('connection lost');
  };
  clock.now += 10 * MINUTE;
  const owner = scheduler.tick();
  await called.reached;
  const resumed = await readyHub();
  const next = open(resumed.hub);
  assert.match((await next.dismiss(next.list()[0]))!, /may still be in progress/);
  assert.equal(next.list()[0].messageID, sent()[0].id);
  scheduler.dispose();
  await advance(3, next);
  assert.equal(next.list()[0].status, 'sending');
  assert.equal(next.list()[0].uncertain, true);
  assert.equal(sent().length, 1);
  assert.ok(await next.edit(next.list()[0], 'other', clock.now + MINUTE));
  assert.match((await next.dismiss(next.list()[0]))!, /may still be in progress/);
  assert.match((await next.sendNow(next.list()[0]))!, /may still be in progress/);
  assert.equal(resumed.calls.filter(({ method }) => method === 'session.prompt').length, 0);
  resumed.client.session.message.get = async () => ({ id: sent()[0].id });
  assert.equal(await next.sendNow(next.list()[0]), undefined);
  assert.equal(next.list()[0].status, 'submitted');
  finish.release();
  await owner;
  next.reload();
  assert.equal(next.list()[0].status, 'submitted');
  resumed.hub.dispose();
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
  assert.equal(await scheduler.sendNow(entry()), undefined);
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
  await scheduler.sendNow(entry());
  assert.equal(sent().length, 1);
  assert.equal(entry().status, 'submitted');
  hub.dispose();
});

test('an explicit retry waiting for a busy chat is not re-armed by reopening the workspace', async () => {
  const { scheduler, schedule, client, advance, entry, open, sent, hub } = await setup();
  await schedule();
  const prompt = client.session.prompt;
  client.session.prompt = async (input: any) => {
    await prompt(input);
    throw new Error('connection lost');
  };
  await advance(10);
  hub.active.add('ses_1');
  assert.equal(await scheduler.sendNow(entry()), undefined);
  assert.equal(entry().status, 'waiting');
  assert.equal(entry().uncertain, true);
  scheduler.dispose();
  const reopened = await readyHub();
  const next = open(reopened.hub);
  await next.tick();
  assert.equal(next.list()[0].status, 'failed');
  assert.equal(next.list()[0].uncertain, true);
  assert.equal(reopened.calls.filter(({ method }) => method === 'session.prompt').length, 0);
  assert.equal(await next.sendNow(next.list()[0]), undefined);
  const retried = reopened.calls.filter(({ method }) => method === 'session.prompt');
  assert.equal(retried.length, 1);
  assert.equal(retried[0].input.id, sent()[0].id);
  reopened.hub.dispose();
  hub.dispose();
});

test('two windows holding the same schedule send it once', async () => {
  const { sent, schedule, open, clock, hub, scheduler, client } = await setup();
  await schedule();
  const other = await readyHub();
  const second = open(other.hub);
  const firstReady = barrier();
  const secondReady = barrier();
  const go = barrier();
  for (const [participant, ready] of [[client, firstReady], [other.client, secondReady]] as const) {
    const get = participant.session.get;
    let reads = 0;
    participant.session.get = async (input: unknown) => {
      if (++reads === 2) {
        ready.release();
        await go.reached;
      }
      return get(input);
    };
  }
  clock.now += 10 * MINUTE;
  const attempts = [scheduler.tick(), second.tick()];
  await Promise.all([firstReady.reached, secondReady.reached]);
  go.release();
  await Promise.all(attempts);
  assert.equal(sent().length + other.calls.filter(({ method }) => method === 'session.prompt').length, 1);
  scheduler.reload();
  second.reload();
  assert.equal(scheduler.list()[0].status, 'submitted');
  assert.equal(second.list()[0].status, 'submitted');
  other.hub.dispose();
  hub.dispose();
});

test('a locked or invalid authoritative store blocks delivery and edits', async () => {
  const { directory, scheduler, schedule, clock, hub, sent, entry } = await setup();
  await schedule();
  clock.now += 10 * MINUTE;
  await writeFile(join(directory, 'schedules.lock'), '');
  await scheduler.tick();
  assert.match((await scheduler.cancel(entry()))!, /locked/);
  assert.equal(sent().length, 0);
  await rm(join(directory, 'schedules.lock'));
  const path = join(directory, 'schedules.json');
  const saved = JSON.parse(await readFile(path, 'utf8'));
  for (const corrupt of ['{', JSON.stringify({ ...saved, entries: [{ ...saved.entries[0], route: {} }] })]) {
    await writeFile(path, corrupt);
    await scheduler.tick();
    assert.match((await scheduler.sendNow(entry()))!, /Could not read/);
    assert.equal(sent().length, 0);
  }
  hub.dispose();
});

test('a stale window cannot send across cancellation, rescheduling or Send Now', async () => {
  for (const action of ['cancel', 'edit', 'sendNow'] as const) {
    const { client, hub, scheduler, schedule, open, clock, sent } = await setup();
    await schedule('original');
    const other = await readyHub();
    const writer = open(other.hub);
    const waiting = barrier();
    const resume = barrier();
    const get = client.session.get;
    let reads = 0;
    client.session.get = async (input: unknown) => {
      if (++reads === 2) {
        waiting.release();
        await resume.reached;
      }
      return get(input);
    };
    clock.now += 10 * MINUTE;
    const stale = scheduler.tick();
    await waiting.reached;
    const shown = writer.list()[0];
    if (action === 'edit') assert.equal(await writer.edit(shown, 'edited', clock.now + 2 * MINUTE), undefined);
    else if (action === 'sendNow') await Promise.all([writer.sendNow(shown), writer.sendNow(shown)]);
    else assert.equal(await writer.cancel(shown), undefined);
    resume.release();
    await stale;
    assert.equal(sent().length, 0, action);
    clock.now += 2 * MINUTE;
    await writer.tick();
    assert.deepEqual(other.calls.filter(({ method }) => method === 'session.prompt').map(({ input }) => input.text),
      { cancel: [], edit: ['edited'], sendNow: ['original'] }[action]);
    assert.equal([...other.calls].filter(({ method }) => /session\.switch/.test(method)).length, 0);
    other.hub.dispose();
    hub.dispose();
  }
});

test('separate schedules remain distinct and legacy schedules require renewed authorization', async () => {
  const legacy = { id: 'legacy', sessionID: 'ses_1', directory: '/work', text: 'legacy', at: START, updatedAt: START, status: 'pending' };
  const { scheduler, schedule, advance, sent, hub } = await setup({}, [legacy]);
  const first = await schedule('first');
  const second = await schedule('second');
  assert.notEqual(first, second);
  await advance(12);
  assert.deepEqual(sent().map(({ text }) => text).sort(), ['first', 'second']);
  assert.notEqual(sent()[0].id, sent()[1].id);
  assert.match(scheduler.list().find(({ id }) => id === legacy.id)!.note!, /no verified delivery route/);
  assert.match((await scheduler.sendNow(scheduler.list().find(({ id }) => id === legacy.id)!))!, /no verified delivery route/);
  hub.dispose();
});

test('stale Send Now and edit messages cannot revive a cancellation or overwrite a revision', async () => {
  for (const action of ['cancel', 'revise']) {
    const { chat, scheduler, schedule, open, clock, sent, posted, hub } = await setup();
    await chat.open('ses_1');
    const id = await schedule();
    const { revision } = chat.state().scheduled![0];
    const other = await readyHub();
    const writer = open(other.hub);
    const displayed = writer.list()[0];
    if (action === 'cancel') assert.equal(await writer.cancel(displayed), undefined);
    else assert.equal(await writer.edit(displayed, 'new revision', clock.now + MINUTE), undefined);

    await chat.handle({ type: 'scheduledAction', action: 'sendNow', id, revision });
    await chat.handle({ type: 'schedulePrompt', sessionID: 'ses_1', id, revision, text: 'stale edit', at: clock.now + MINUTE });
    assert.ok(posted.some((m) => m.type === 'error' && /prompt changed/.test(m.text)), action);
    assert.ok(posted.some((m) => m.type === 'scheduled' && /prompt changed/.test(m.error ?? '')), action);
    assert.equal(scheduler.list()[0].status, action === 'cancel' ? 'cancelled' : 'pending', action);
    assert.equal(scheduler.list()[0].text, action === 'cancel' ? 'do the thing' : 'new revision', action);
    assert.equal(sent().length, 0, action);
    other.hub.dispose();
    hub.dispose();
  }
});

test('final session, agent, provider, model and reasoning mismatches fail without a switch or prompt', async () => {
  const model = { providerID: 'opencode', id: 'mimo', variant: 'high' };
  for (const [kind, patch] of Object.entries({
    session: { id: 'ses_other' },
    agent: { agent: 'free' },
    provider: { model: { providerID: 'lmstudio', id: 'qwen' } },
    model: { model: { ...model, id: 'other-model' } },
    variant: { model: { ...model, variant: 'default' } },
    unavailable: { model: { ...model, variant: 'removed' } },
    missing: { model: undefined },
  })) {
    const { client, hub, calls, schedule, advance, sent, entry } = await setup({ info: { model } });
    hub.catalog!.models.push({ ...hub.catalog!.models[0], id: 'other-model' });
    await schedule();
    const get = client.session.get;
    let reads = 0;
    client.session.get = async (input: unknown) => ({ ...await get(input), ...(++reads >= 2 ? patch : {}) });
    await advance(10);
    assert.equal(reads, 2, kind);
    assert.equal(sent().length, 0, kind);
    assert.equal(calls.filter(({ method }) => /session\.switch/.test(method)).length, 0, kind);
    assert.equal(entry().status, 'failed', kind);
    assert.match(entry().note!, /could not be verified|changed/, kind);
    hub.dispose();
  }
});

test('a different tab pick during preparation is held without changing or clearing that pick', async () => {
  const { chat, client, calls, hub, schedule, advance, sent, entry } = await setup();
  await chat.open('ses_1');
  await schedule();
  const get = client.session.get;
  let reads = 0;
  hub.ui.pick = async () => 'opencode/mimo';
  client.session.get = async (input: unknown) => {
    if (++reads === 2) await chat.handle({ type: 'pickModel' });
    return get(input);
  };
  await advance(10);
  assert.equal(sent().length, 0);
  assert.equal(calls.filter(({ method }) => /session\.switch/.test(method)).length, 0);
  assert.equal(chat.selectionFor('ses_1')?.model?.providerID, 'opencode');
  assert.match(entry().note!, /selected route differs/);
  hub.dispose();
});

test('a staged revert, another folder, a deleted chat and a refusal fail without sending', async () => {
  const cases: [string, (client: any) => void, RegExp][] = [
    ['revert', (c) => (c.session.get = async () => ({ id: 'ses_1', revert: {}, location: { directory: '/work' } })), /revert/],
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
  const other = { id: 'x', sessionID: 'ses_9', directory: '/elsewhere', text: 't', at: START, updatedAt: START, status: 'pending' };
  const { scheduler, store, sent, clock, hub } = await setup({}, [other]);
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
  const { id, revision } = scheduler.list()[0];
  await chat.handle({ type: 'scheduledAction', action: 'cancel', id, revision });
  assert.equal(chat.state().scheduled?.[0].status, 'cancelled');
  assert.ok('error' in parseMessage({ type: 'schedulePrompt', sessionID: 'ses_1', text: 'hi', at: 'soon' }));
  assert.ok('error' in parseMessage({ type: 'scheduledAction', action: 'constructor', id: 'x' }));
  hub.dispose();
});

test('a first prompt creates and binds a chat without inference for one-time and recurring schedules', async () => {
  for (const repeat of [undefined, 30]) {
    const { chat, client, calls, clock, scheduler, sent, hub } = await setup();
    let created: any;
    client.session.create = async (input: any) => {
      calls.push({ method: 'session.create', input });
      created = { id: input.id, agent: input.agent, model: input.model, location: { directory: '/work' } };
      return created;
    };
    client.session.get = async () => created;
    await chat.handle({ type: 'schedulePrompt', text: 'first', at: clock.now + MINUTE, repeat });
    assert.equal(chat.sessionID, created.id);
    assert.equal(scheduler.list()[0].text, 'first');
    assert.equal(scheduler.list()[0].repeat, repeat);
    assert.equal(sent().length, 0);
    assert.equal(calls.filter((call) => call.method === 'session.create').length, 1);
    hub.dispose();
  }
});

test('first prompt creation is idempotent on retry and ignores concurrent scheduling', async () => {
  const { chat, client, calls, clock, scheduler, hub } = await setup();
  const gate = barrier();
  const ids: string[] = [];
  let attempt = 0;
  let created: any;
  client.session.create = async (input: any) => {
    ids.push(input.id);
    if (++attempt === 1) throw new Error('lost response');
    await gate.reached;
    return (created = { id: input.id, agent: input.agent, model: input.model, location: { directory: '/work' } });
  };
  client.session.get = async () => created;
  const request = { type: 'schedulePrompt' as const, text: 'first', at: clock.now + MINUTE };
  await chat.handle(request);
  const pending = chat.handle(request);
  await chat.handle(request);
  gate.release();
  await pending;
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.equal(scheduler.list().length, 1);
  assert.equal(calls.filter((call) => call.method === 'session.prompt').length, 0);
  hub.dispose();
});

test('switching chats during first scheduling does not leave a schedule behind', async () => {
  const { chat, client, clock, scheduler, posted, hub } = await setup();
  const gate = barrier();
  let created: any;
  client.session.create = async (input: any) => (created = { id: input.id, agent: input.agent, model: input.model, location: { directory: '/work' } });
  client.session.get = async () => { await gate.reached; return created; };
  const pending = chat.handle({ type: 'schedulePrompt', text: 'first', at: clock.now + MINUTE });
  await new Promise((resolve) => setImmediate(resolve));
  chat.reset();
  gate.release();
  await pending;
  assert.equal(scheduler.list().length, 0);
  assert.ok(posted.some((message) => message.type === 'scheduled' && message.error));
  hub.dispose();
});

test('closing a tab before either first-schedule read returns prevents persistence', async () => {
  for (const stage of ['create', 'get']) {
    const { chat, client, clock, scheduler, hub, sent } = await setup();
    const gate = barrier();
    let created: any;
    client.session.create = async (input: any) => {
      if (stage === 'create') await gate.reached;
      return (created = { id: input.id, agent: input.agent, model: input.model, location: { directory: '/work' } });
    };
    client.session.get = async () => { if (stage === 'get') await gate.reached; return created; };
    const pending = chat.handle({ type: 'schedulePrompt', text: 'first', at: clock.now + MINUTE });
    await new Promise(resolve => setImmediate(resolve));
    hub.removeChat(chat);
    gate.release();
    await pending;
    assert.equal(scheduler.list().length, 0, stage);
    assert.equal(sent().length, 0);
    hub.dispose();
  }
});

test('a committed schedule survives a cleanup error without inviting a duplicate retry', async () => {
  const { scheduler, clock, store, hub } = await setup();
  const update = store.update.bind(store);
  store.update = (change) => {
    update(change);
    throw new Error('cleanup failed');
  };
  assert.equal(await scheduler.create('ses_1', 'first', clock.now + MINUTE), undefined);
  assert.equal(scheduler.list().length, 1);
  hub.dispose();
});

test('a retry checks the attempted schedule after a failed write confirmation', async () => {
  const { scheduler, clock, store, hub } = await setup();
  const update = store.update.bind(store);
  const read = store.read.bind(store);
  store.update = change => {
    update(change);
    throw new Error('cleanup failed');
  };
  store.read = () => { throw new Error('storage unavailable'); };
  const create = () => scheduler.create('ses_1', 'first', clock.now + MINUTE);
  assert.match((await create())!, /may have been saved/);
  assert.match((await create())!, /could not be confirmed/);
  store.read = read;
  assert.match((await create())!, /previous schedule was saved/);
  assert.equal(scheduler.list().length, 1);
  hub.dispose();
});

test('a scheduling failure after chat creation leaves the chat bound for retry', async () => {
  const { chat, client, clock, scheduler, posted, hub } = await setup();
  client.session.create = async (input: any) => ({ id: input.id, agent: input.agent, model: input.model, location: { directory: '/work' } });
  client.session.get = async () => { throw new Error('unavailable'); };
  await chat.handle({ type: 'schedulePrompt', text: 'first', at: clock.now + MINUTE });
  assert.ok(chat.sessionID);
  assert.equal(scheduler.list().length, 0);
  assert.ok(posted.some((message) => message.type === 'scheduled' && message.createdSessionID === chat.sessionID && /chat was created/.test(message.error ?? '')));
  assert.ok('message' in parseMessage({ type: 'schedulePrompt', text: 'first', at: clock.now + MINUTE }));
  assert.ok('error' in parseMessage({ type: 'schedulePrompt', id: 'x', revision: 'r', text: 'first', at: clock.now + MINUTE }));
  hub.dispose();
});

test('first scheduling refuses a different returned chat or verified route', async () => {
  for (const mismatch of ['id', 'route']) {
    const { chat, client, clock, scheduler, posted, hub } = await setup();
    let created: any;
    client.session.create = async (input: any) => (created = { id: mismatch === 'id' ? 'ses_other' : input.id, agent: input.agent, model: input.model, location: { directory: '/work' } });
    client.session.get = async () => ({ ...created, model: { providerID: 'opencode', id: 'mimo' } });
    await chat.handle({ type: 'schedulePrompt', text: 'first', at: clock.now + MINUTE });
    assert.equal(scheduler.list().length, 0, mismatch);
    assert.ok(posted.some((message) => message.type === 'scheduled' && message.error), mismatch);
    hub.dispose();
  }
});

test('the extension loads at startup, and only a prompt still to be sent asks for a connection', async () => {
  const manifest = JSON.parse(await readFile(join(__dirname, '..', 'package.json'), 'utf8'));
  assert.ok(manifest.activationEvents.includes('onStartupFinished'));
  const { scheduler, schedule, clock, hub } = await setup();
  assert.equal(scheduler.needsConnection(), false);
  await schedule();
  assert.equal(scheduler.needsConnection(), true);
  clock.now += 10 * MINUTE + GRACE_MS + 1;
  assert.equal(scheduler.needsConnection(), false);
  await scheduler.cancel(scheduler.list()[0]);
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
  client.session.get = async () => ({ id: 'ses_1', revert: {}, location: { directory: '/work' } });
  await scheduler.sendNow(entry());
  client.session.get = get;
  const check = () => {
    assert.equal(entry().uncertain, true);
    assert.match(entry().note!, /not known whether/);
    assert.equal(entry().messageID, sent()[0].id);
  };
  assert.match(entry().note!, /revert/);
  check();

  hub.active.add('ses_1');
  await scheduler.sendNow(entry());
  assert.equal(entry().status, 'waiting');
  check();
  clock.now += 6 * 60 * MINUTE;
  await scheduler.tick();
  assert.equal(entry().status, 'missed');
  check();
  assert.ok(await scheduler.edit(entry(), 'other', clock.now + MINUTE));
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
      // The second read is the one made before the final route read and claim.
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
    assert.equal(entry().messageID, undefined);

    // No claim was made, so a later attempt can send once.
    client.session.get = get;
    client.session.active = active;
    hub.permissions = [];
    if (kind === 'revert') await scheduler.sendNow(entry());
    else await scheduler.tick();
    assert.equal(sent().length, 1, kind);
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
  const err = await scheduler.sendNow(entry());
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
  await schedule('first');
  const err = await scheduler.edit(entry(), 'updated prompt', clock.now + 20 * MINUTE);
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
