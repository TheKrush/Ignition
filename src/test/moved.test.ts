// Chats that move to another workspace folder: moved by their own agent, by another client, or while
// nobody was listening. The fake keeps where each chat is, so what is refused is refused for that reason.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { unlinked, visible } from '../core/plain';
import { sameFolder } from '../host/hub';
import { readInsights } from '../host/insights';
import { folderProblem, isNetworkPath } from '../host/paths';
import { ScheduleStore } from '../host/schedule-store';
import { Scheduler } from '../host/scheduler';
import { fakeUi, readyHub, until } from './fakes';

const ID = 'ses_1';
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
/** Everything that would change a chat or make it do something. */
const CHANGES =
  /^session\.(prompt|command|compact|update|remove|move|interrupt|switchModel|switchAgent|create|inbox\.(update|cancel))$|^permission\.reply$|^session\.form\.(reply|cancel)$/;

async function world(options: Parameters<typeof readyHub>[0] = {}) {
  const base = await readyHub(options);
  const { hub, chat, client, calls, ui } = base;
  const at = { directory: '/work', running: false, asking: [] as any[], questions: [] as any[], inbox: [] as any[] };
  const said = { logs: [] as string[], notes: [] as string[], confirms: [] as string[], folders: [] as string[], agree: true };
  const get = client.session.get;
  client.session.get = async (input: unknown) => ({ ...(await get(input)), location: { directory: at.directory } });
  client.session.active = async () => (at.running ? { [ID]: {} } : {});
  client.permission.list = async (input: unknown) => (calls.push({ method: 'permission.list', input }), at.asking);
  client.session.form.list = async () => at.questions;
  client.session.inbox = {
    list: async () => at.inbox,
    update: async (input: unknown) => void calls.push({ method: 'session.inbox.update', input }),
    cancel: async (input: any) => {
      calls.push({ method: 'session.inbox.cancel', input });
      at.inbox = at.inbox.filter((entry) => entry.id !== input.inboxID);
    },
  };
  client.session.compact = async (input: unknown) => void calls.push({ method: 'session.compact', input });
  client.session.update = async (input: unknown) => void calls.push({ method: 'session.update', input });
  client.message.list = async (input: unknown) => {
    calls.push({ method: 'message.list', input });
    return {
      data: [
        { id: 'msg_a', type: 'assistant', agent: 'plan', model: { id: 'm', providerID: 'p' }, time: { created: 2, completed: 3 }, content: [{ type: 'text', text: 'the answer' }], finish: 'stop' },
        { id: 'msg_u', type: 'user', text: 'the question', time: { created: 1 } },
      ],
      cursor: {},
    };
  };
  ui.log = (text) => void said.logs.push(text);
  ui.notify = (text) => void said.notes.push(text);
  ui.confirm = async (text) => (said.confirms.push(text), said.agree);
  ui.openFolder = async (directory) => void said.folders.push(directory);
  const event = (type: string, data: object = {}) => hub.onEvent({ type, data: { sessionID: ID, ...data } } as never);
  const move = (directory: string) => {
    at.directory = directory;
    event('session.moved', { location: { directory }, projectID: 'p' });
  };
  const changes = () => calls.filter((call) => CHANGES.test(call.method));
  const conversation = () => (base.posted.filter((m) => m.type === 'transcript').at(-1) as any).items.map((item: any) => item.id);
  const details = () => (chat.state().blocked?.details ?? []).join(' ');
  const drafts = () => base.posted.filter((m) => m.type === 'draft').map((m: any) => m.text);
  const errors = () => base.posted.filter((m) => m.type === 'error').map((m: any) => m.text);
  const queued = (id: string, text: string) => ({ id, type: 'user', delivery: 'queue', payload: { text, files: [] } });
  return { ...base, at, said, event, move, changes, conversation, details, drafts, errors, queued };
}

test('a chat another client moves keeps its conversation, says where it went and is no longer acted on', async () => {
  const w = await world();
  await w.chat.open(ID);
  w.calls.length = 0;
  w.move('/other/place');
  // At once, before anything has been read back.
  assert.equal(w.chat.state().blocked?.kind, 'moved');
  await until(() => /not running/.test(w.details()));
  const { blocked, title, sessionID } = w.chat.state();
  assert.match(blocked!.message, /moved to \/other\/place\. Nothing was deleted/);
  assert.deepEqual(blocked!.actions, ['openFolder', 'refresh', 'newChat']);
  assert.deepEqual([title, sessionID], ['Chat', ID]);
  assert.deepEqual(w.conversation(), ['msg_u', 'msg_a'], 'what was on screen stays');
  assert.equal(w.calls.filter((call) => call.method === 'message.list').length, 0, 'nothing more of it is read from the other folder');

  await w.chat.send('and another thing');
  await w.chat.handle({ type: 'compact' });
  await w.chat.handle({ type: 'renameChat', title: 'mine' });
  w.hub.scheduler = { forSession: () => [], edit: async () => assert.fail('edited'), create: async () => assert.fail('created') } as never;
  await w.chat.handle({ type: 'schedulePrompt', sessionID: ID, text: 'later', at: Date.now() + 60_000 });
  assert.match((w.posted.filter((m) => m.type === 'scheduled').at(-1) as any).error, /in another folder now/);
  await w.chat.handle({ type: 'stop' });
  assert.deepEqual(w.changes(), []);
  assert.deepEqual(w.drafts(), ['and another thing'], 'what was typed is given back');
  w.hub.dispose();
});

test('the log says that a chat moved and never where to or what it is called', async () => {
  const w = await world();
  await w.chat.open(ID);
  w.move('/home/someone/private-client');
  await until(() => /not running/.test(w.details()));
  const moved = w.said.logs.filter((line) => /moved out/.test(line));
  assert.equal(moved.length, 1, w.said.logs.join('\n'));
  assert.match(moved[0], /ses_1.*event.*queued: 0.*scheduled: 0/);
  assert.doesNotMatch(w.said.logs.join('\n'), /private-client|someone|Chat\b/);
  assert.match(w.hub.diagnostics(), /moves to another folder seen: 1/);
  assert.doesNotMatch(w.hub.diagnostics(), /private-client/);
  w.hub.dispose();
});

test('a moved chat that is running and waiting says what for, but cannot be answered from here', async () => {
  const w = await world();
  await w.chat.open(ID);
  w.at.running = true;
  w.event('session.execution.started');
  w.at.asking = [{ id: 'per_1', sessionID: ID, action: 'edit', resources: ['notes.txt'], save: ['*'] }];
  // It asked while it was still here, so there is a card, and the list read last goes on saying so.
  w.client.permission.request.list = async () => ({ data: w.at.asking });
  w.client.form.list = async () => ({ data: [{ id: 'frm_1', sessionID: ID, title: 'Q', fields: [] }] });
  await w.hub.refreshRequests();
  assert.equal(w.chat.state().permissions.length, 1);
  assert.equal(w.chat.state().forms.length, 1);
  w.move('/other');
  assert.deepEqual([w.chat.state().permissions, w.chat.state().forms], [[], []], 'at once');
  await w.hub.refreshRequests();
  await until(() => /waiting there/.test(w.details()));
  assert.match(w.details(), /permission for "edit": "notes\.txt"/);
  assert.equal(w.chat.waitingElsewhere, true);
  assert.equal(w.chat.state().busy, false, 'the box here does not look like a running chat');
  assert.deepEqual(w.chat.state().permissions, []);
  for (const decision of ['once', 'session', 'always', 'reject']) await w.chat.handle({ type: 'permissionReply', requestID: 'per_1', decision });
  assert.deepEqual(w.changes(), []);

  // Answered there: told by the events, which are not per folder.
  w.at.asking = [];
  w.event('permission.replied', { requestID: 'per_1' });
  await until(() => /still running/.test(w.details()));
  w.at.running = false;
  w.event('session.execution.succeeded');
  await until(() => /not running/.test(w.details()));
  w.hub.dispose();
});

test('Stop reaches a moved chat only when agreed to by folder, and only while it is still there', async () => {
  const w = await world();
  await w.chat.open(ID);
  w.at.running = true;
  w.at.inbox = [w.queued('msg_q', 'next')];
  w.event('session.inbox.enqueued', { inboxID: 'msg_q', item: w.at.inbox[0] });
  w.move('/other');
  await until(() => !!w.chat.state().blocked?.actions.includes('stop'));
  assert.equal(w.chat.mayBeRunning, true);
  const interrupts = () => w.calls.filter((call) => call.method === 'session.interrupt').map((call) => call.input);

  w.said.agree = false;
  await w.chat.handle({ type: 'stop' });
  assert.match(w.said.confirms[0], /\/other\?/);
  assert.deepEqual(interrupts(), []);

  w.said.agree = true;
  w.at.directory = '/third';
  await w.chat.handle({ type: 'stop' });
  assert.deepEqual(interrupts(), [], 'the folder agreed to is not where it is');
  assert.match(w.errors().at(-1), /moved again/);
  assert.match(w.chat.state().blocked!.message, /\/third/);

  await until(() => !!w.chat.state().blocked?.actions.includes('stop'));
  await w.chat.handle({ type: 'stop' });
  assert.deepEqual(interrupts(), [{ sessionID: ID }], 'and what is queued is not set going');
  w.at.running = false;
  w.event('session.execution.interrupted');
  await until(() => /not running/.test(w.details()));
  await w.chat.handle({ type: 'stop' });
  assert.equal(interrupts().length, 1);
  assert.deepEqual(w.changes().map((call) => call.method), ['session.interrupt']);
  w.hub.dispose();
});

test('a Stop pressed just before the move does not start the queue in the other folder', async () => {
  const w = await world();
  await w.chat.open(ID);
  w.at.running = true;
  w.event('session.execution.started');
  w.at.inbox = [w.queued('msg_q', 'next')];
  w.event('session.inbox.enqueued', { inboxID: 'msg_q', item: w.at.inbox[0] });
  await w.chat.handle({ type: 'stop' });
  w.at.running = false;
  // The move is not reported yet, and happens just after the chat was read again.
  const get = w.client.session.get;
  let reads = 0;
  w.client.session.get = async (input: unknown) => {
    if (++reads === 2) w.at.directory = '/other';
    return get(input);
  };
  w.event('session.execution.interrupted');
  await until(() => reads >= 2);
  await settle();
  assert.deepEqual(w.changes().map((call) => call.method), ['session.interrupt']);
  w.hub.dispose();
});

test('queued messages stay listed after a move, can be taken back, and are never sent again by Ignition', async () => {
  const w = await world();
  await w.chat.open(ID);
  w.at.running = true;
  w.event('session.execution.started');
  for (const entry of [w.queued('msg_q1', 'first'), w.queued('msg_q2', 'second')]) {
    w.at.inbox.push(entry);
    w.event('session.inbox.enqueued', { inboxID: entry.id, item: entry });
  }
  w.move('/other');
  await until(() => /2 queued messages went with it/.test(w.details()));
  const waiting = () => w.chat.state().queued.map((entry) => entry.text);
  assert.deepEqual(waiting(), ['first', 'second']);
  await w.chat.handle({ type: 'promoteQueued', id: 'msg_q1' });
  assert.deepEqual(w.changes(), [], 'it is not hurried along there');

  await w.chat.handle({ type: 'removeQueued', id: 'msg_q2', restore: true });
  w.event('session.inbox.cancelled', { inboxID: 'msg_q2' });
  assert.deepEqual(w.changes().map((call) => call.input), [{ sessionID: ID, inboxID: 'msg_q2' }]);
  assert.deepEqual(w.drafts(), ['second']);

  w.at.inbox = [];
  w.event('session.inbox.delivered', { inboxID: 'msg_q1' });
  w.chat.flush();
  assert.deepEqual(waiting(), []);
  assert.ok(w.posted.some((m: any) => m.type === 'item' && m.item.id === 'msg_q1'), 'its text is still on screen');
  assert.equal(w.calls.filter((call) => call.method === 'session.prompt').length, 0);
  w.hub.dispose();
});

test('a chat that comes back is read again and usable, and nothing is sent by itself', async () => {
  const w = await world();
  await w.chat.open(ID);
  w.at.inbox = [w.queued('msg_q', 'waiting')];
  w.event('session.inbox.enqueued', { inboxID: 'msg_q', item: w.at.inbox[0] });
  w.move('/other');
  await until(() => /not running/.test(w.details()));
  w.move('/work/');
  await until(() => !w.chat.state().blocked);
  assert.deepEqual(w.conversation(), ['msg_u', 'msg_a']);
  assert.deepEqual(w.chat.state().queued.map((entry) => entry.text), ['waiting']);
  assert.deepEqual(w.changes(), []);
  await w.chat.send('hello');
  assert.equal(w.changes().filter((call) => call.method === 'session.prompt').length, 1);
  w.hub.dispose();
});

test('a message on its way as the chat moves is neither lost nor doubled', async () => {
  for (const arrives of [true, false]) {
    const w = await world();
    await w.chat.open(ID);
    let finish = () => {};
    w.client.session.prompt = async (input: any) => {
      w.calls.push({ method: 'session.prompt', input });
      await new Promise<void>((resolve) => (finish = resolve));
      if (!arrives) throw Object.assign(new Error('refused'), { _tag: 'InvalidRequestError' });
    };
    const sending = w.chat.send('important');
    await until(() => w.changes().length === 1);
    w.move('/other');
    finish();
    await sending;
    w.chat.flush();
    const onScreen = w.posted.some((m: any) => m.type === 'item' && m.item.kind === 'user' && m.item.text === 'important');
    assert.equal(onScreen, arrives);
    assert.deepEqual(w.drafts(), arrives ? [] : ['important']);
    assert.match(w.errors().at(-1), arrives ? /answered in the other folder/ : /may not have been sent/);
    assert.equal(w.changes().length, 1);
    w.hub.dispose();
  }
});

test('a follow-up on its way as the chat moves is listed as queued there and can be taken back', async () => {
  const w = await world();
  await w.chat.open(ID);
  w.at.running = true;
  w.event('session.execution.started');
  let finish = () => {};
  w.client.session.prompt = async (input: any) => {
    await new Promise<void>((resolve) => (finish = resolve));
    const entry = w.queued(input.id, input.text);
    w.at.inbox = [entry];
    return entry;
  };
  const sending = w.chat.send('follow-up');
  await settle();
  w.move('/other');
  finish();
  await sending;
  await until(() => /1 queued message went with it/.test(w.details()));
  const [entry] = w.chat.state().queued;
  assert.equal(entry.text, 'follow-up');
  await w.chat.handle({ type: 'removeQueued', id: entry.id, restore: true });
  assert.deepEqual(w.changes().map((call) => call.method), ['session.inbox.cancel']);
  assert.deepEqual(w.drafts(), ['follow-up']);
  w.hub.dispose();
});

test('a message nobody could confirm comes back with a warning that it may have arrived', async () => {
  const w = await world();
  await w.chat.open(ID);
  w.client.session.prompt = async () => Promise.reject(new Error('socket closed'));
  await w.chat.send('did it arrive');
  assert.equal(w.chat.state().blocked?.kind, 'unconfirmed');
  w.move('/other');
  assert.deepEqual(w.drafts(), ['did it arrive']);
  assert.match(w.errors().at(-1), /may have reached the chat before it moved/);
  w.hub.dispose();
});

test('a response that was only partly loaded is said to be partial and is not copied as if whole', async () => {
  const w = await world();
  const steps = Array.from({ length: 100 }, (_, n) => ({
    id: `msg_${String(200 - n)}`, type: 'assistant', agent: 'plan', model: { id: 'm', providerID: 'p' }, time: { created: 200 - n, completed: 201 - n }, content: [{ type: 'text', text: `step ${n}` }], finish: 'tool-calls',
  }));
  w.client.message.list = async () => ({ data: steps, cursor: { next: 'older' } });
  const copied: string[] = [];
  w.ui.copy = async (text) => void copied.push(text);
  await w.chat.open(ID);
  assert.equal(w.chat.state().hasEarlier, true);
  w.move('/other');
  assert.match(w.chat.state().blocked!.message, /part of the conversation that was loaded here/);
  await until(() => /not running/.test(w.details()));
  await w.chat.handle({ type: 'copyResponse', itemID: 'msg_200', copyID: 'c1' });
  assert.deepEqual(copied, []);
  assert.ok(w.posted.some((m: any) => m.type === 'copied' && m.ok === false && /starts before/.test(m.error)));
  w.hub.dispose();
});

for (const from of ['an empty tab', 'another chat']) test(`a chat that moves while it is being opened from ${from} is not taken for one that is here`, async () => {
  const w = await world();
  if (from === 'another chat') await w.chat.open('ses_2');
  let reads = 0;
  const list = w.client.message.list;
  w.client.message.list = async (input: unknown) => {
    // It moves after its folder was read, on the last attempt. Events of a chat that is not on screen yet
    // do not cause another one, so from another chat that is the first.
    w.event('session.renamed', { title: 'Chat' });
    if (++reads === (from === 'another chat' ? 1 : 3)) w.move('/other');
    return list(input);
  };
  await w.chat.open(ID);
  assert.equal(w.chat.state().blocked?.kind, 'foreign');
  assert.equal(w.chat.state().busy, false);
  await w.chat.handle({ type: 'stop' });
  assert.deepEqual(w.changes(), []);
  w.hub.dispose();
});

test('a chat that leaves and comes back while it is being opened ends up open', async () => {
  const w = await world();
  const get = w.client.session.get;
  let reads = 0;
  w.client.session.get = async (input: unknown) => {
    if (++reads > 1) return get(input);
    w.move('/other');
    const answer = await get(input);
    // Back again before the answer that says it is away has arrived.
    w.move('/work');
    return answer;
  };
  await w.chat.open(ID);
  await settle();
  await settle();
  assert.equal(w.chat.state().blocked, undefined);
  assert.deepEqual(w.conversation(), ['msg_u', 'msg_a']);
  w.hub.dispose();
});

test('the chat list does not delete, rename or archive a chat that has moved meanwhile', async () => {
  const w = await world();
  w.client.session.remove = async (input: unknown) => void w.calls.push({ method: 'session.remove', input });
  // It moves while the question is on screen; the second time nobody reported it.
  w.ui.confirm = async () => (w.move('/other'), true);
  assert.equal(await w.hub.deleteSession(ID, 'Chat'), false);
  w.hub.elsewhere.clear();
  w.ui.confirm = async () => true;
  assert.equal(await w.hub.deleteSession(ID, 'Chat'), false);
  w.ui.input = async () => (w.move('/other'), 'new name');
  await w.hub.renameSession(ID, 'Chat');
  await w.hub.setArchived(ID, true);
  assert.deepEqual((await w.hub.archiveMany([ID], true)).skipped, [ID]);
  assert.deepEqual(w.changes(), []);
  w.move('/work');
  const get = w.client.session.get;
  w.client.session.get = async (input: unknown) => {
    const answer = await get(input);
    w.move('/other');
    return answer;
  };
  assert.equal(await w.hub.deleteSession(ID, 'Chat'), false, 'nor when the move is reported meanwhile');
  w.move('/work');
  w.client.session.get = async () => Promise.reject(new Error('no answer'));
  assert.equal(await w.hub.deleteSession(ID, 'Chat'), false, 'not without knowing where it is');
  assert.match(w.said.notes.at(-1)!, /was not deleted/);
  assert.deepEqual(w.changes(), []);
  w.client.session.get = get;
  w.ui.confirm = async () => ((w.hub.client = undefined), true);
  assert.equal(await w.hub.deleteSession(ID, 'Chat'), false);
  assert.match(w.said.notes.at(-1)!, /not connected/);
  w.hub.client = w.client;
  w.ui.confirm = async () => true;
  assert.equal(await w.hub.deleteSession(ID, 'Chat'), true);
  w.hub.dispose();
});

test('files not sent yet and bookmarks survive the move and the way back', async () => {
  const w = await world();
  await w.chat.open(ID);
  w.chat.addAttachments([{ name: 'a.txt', uri: 'file:///a.txt' }]);
  const mark = { type: 'toggleBookmark', key: 'msg_a:text:0', messageID: 'msg_a', partKey: 'text:0', preview: 'the answer' };
  await w.chat.handle(mark);
  w.move('/other');
  await until(() => /not running/.test(w.details()));
  const kept = () => [w.chat.state().attachments.map((entry) => entry.name), w.chat.state().bookmarks?.map((entry) => entry.key)];
  assert.deepEqual(kept(), [['a.txt'], ['msg_a:text:0']]);
  w.move('/work');
  await until(() => !w.chat.state().blocked);
  assert.deepEqual(kept(), [['a.txt'], ['msg_a:text:0']]);
  w.hub.dispose();
});

test('after a window reload a chat that is elsewhere is named and placed, without reading it', async () => {
  const w = await world();
  w.at.directory = '/other';
  w.at.running = true;
  await w.chat.open(ID);
  w.at.asking = [{ id: 'per_1', sessionID: ID, action: 'shell', resources: ['deploy --token abc'], save: [] }];
  w.event('session.execution.started');
  await until(() => /waiting there/.test(w.details()));
  assert.match(w.details(), /permission for "shell"\./, 'what it is about is not shown here, like the rest of it');
  assert.ok(!w.chat.state().blocked!.actions.includes('stop'));
  await w.chat.handle({ type: 'stop' });
  assert.deepEqual([w.changes(), w.said.confirms], [[], []]);
  assert.equal(w.chat.mayBeRunning, false, 'so the Stop command does not pick it');
  const { blocked, title } = w.chat.state();
  assert.equal(blocked?.kind, 'foreign');
  assert.match(blocked!.message, /\/other.*Nothing was deleted/);
  assert.ok(blocked!.actions.includes('openFolder'));
  assert.equal(title, 'Chat');
  assert.equal(w.calls.filter((call) => call.method === 'message.list').length, 0);
  w.hub.dispose();
});

test('moved, deleted, unreadable and disconnected are told apart', async () => {
  const w = await world();
  await w.chat.open(ID);
  // Disconnected: still this chat, still its conversation, and no claim that it went anywhere.
  w.hub.onStatus('connecting');
  assert.equal(w.chat.state().blocked, undefined);
  // It moved while nobody was listening, and is found out on the way back.
  w.at.directory = '/other';
  w.hub.onStatus('ready', '2.6.7');
  await w.hub.onReady(w.client);
  assert.equal(w.chat.state().blocked?.kind, 'moved');
  assert.deepEqual(w.conversation(), ['msg_u', 'msg_a']);
  w.at.running = true;
  w.event('session.execution.started');
  await until(() => !!w.chat.state().blocked?.actions.includes('stop'));
  // Disconnected once moved: what it is doing is unknown, where it went is not.
  w.hub.onStatus('error', 'gone');
  assert.match(w.details(), /not known right now/);
  assert.ok(!w.chat.state().blocked!.actions.includes('stop'));
  w.hub.onStatus('ready', '2.6.7');
  w.hub.client = w.client;

  const get = w.client.session.get;
  w.client.session.get = async () => Promise.reject(new Error('boom'));
  await w.chat.handle({ type: 'refreshChat' });
  assert.equal(w.chat.state().blocked?.kind, 'moved', 'one failed read does not turn it into an unavailable chat');
  assert.deepEqual(w.conversation(), ['msg_u', 'msg_a']);

  const other = w.hub.createChat(() => {});
  await other.open(ID);
  assert.equal(other.state().blocked?.kind, 'loadError');
  assert.doesNotMatch(other.state().blocked!.message, /moved|deleted/);
  w.client.session.get = async () => Promise.reject(Object.assign(new Error('no'), { _tag: 'SessionNotFoundError' }));
  await other.handle({ type: 'refreshChat' });
  assert.match(other.state().blocked!.message, /deleted, not moved/);

  w.client.session.get = get;
  w.event('session.deleted');
  assert.equal(w.chat.sessionID, undefined);
  assert.ok(w.said.notes.some((note) => /deleted in the folder it had moved to/.test(note)));
  w.hub.dispose();
});

test('a listed chat that moves without being open is announced, and others are not', async () => {
  const w = await world();
  w.client.session.list = async () => ({ data: [{ id: ID, title: 'Plan [x](command:y)', location: { directory: '/work' }, time: { updated: 1 } }], cursor: {} });
  await w.hub.sessions();
  w.hub.onEvent({ type: 'session.moved', data: { sessionID: 'ses_unknown', location: { directory: '/other' } } } as never);
  assert.deepEqual(w.said.notes, []);
  w.move('/other');
  assert.equal(w.said.notes.length, 1);
  assert.match(w.said.notes[0], /"Plan .*was moved to \/other\. Nothing was deleted/);
  assert.doesNotMatch(w.said.notes[0], /\]\(/, 'a title cannot put a link in the notice');
  w.hub.dispose();
});

test('a subagent still working in this folder can be answered here after its chat has moved', async () => {
  const w = await world();
  await w.chat.open(ID);
  w.hub.parents.set('ses_child', ID);
  w.move('/other');
  await until(() => /not running/.test(w.details()));
  w.client.permission.request.list = async () => ({ data: [{ id: 'per_c', sessionID: 'ses_child', action: 'edit', resources: ['a'], save: ['a'] }] });
  await w.hub.refreshRequests();
  assert.deepEqual(w.chat.state().permissions.map((request) => request.id), ['per_c']);
  await w.chat.handle({ type: 'permissionReply', requestID: 'per_c', decision: 'once' });
  assert.deepEqual(w.changes().map((call) => call.input.sessionID), ['ses_child']);
  w.hub.dispose();
});

test('a subagent that is moved away is pointed out, because what it asks for is not listed here any more', async () => {
  const w = await world();
  await w.chat.open(ID);
  w.hub.parents.set('ses_child', ID);
  w.hub.onEvent({ type: 'session.moved', data: { sessionID: 'ses_child', location: { directory: '/other' } } } as never);
  assert.equal(w.said.notes.length, 1);
  assert.match(w.said.notes[0], /subagent of this chat was moved to \/other/);
  w.hub.onEvent({ type: 'session.moved', data: { sessionID: 'ses_child', location: { directory: '/third' } } } as never);
  assert.equal(w.said.notes.length, 1, 'said once, however often it moves on');
  assert.equal(w.chat.state().blocked, undefined, 'the chat itself is still here');
  w.hub.dispose();
});

test('an allowance for this session does not follow the chat into another folder', async () => {
  const request = { id: 'per_1', sessionID: ID, action: 'edit', resources: ['notes.txt'], save: ['*'] };
  const w = await world();
  w.hub.allowForSession(ID, 'edit', ['*']);
  // The window on the other folder, which shares the store.
  const { Hub } = await import('../host/hub');
  const surface = fakeUi();
  surface.ui.get = w.ui.get;
  const there = new Hub(surface.ui, '/other');
  w.client.permission.request.list = async () => ({ data: [request] });
  there.onStatus('ready', '2.6.7');
  await there.onReady(w.client);
  assert.deepEqual(w.changes(), []);
  assert.deepEqual(there.permissions.map((entry) => entry.id), ['per_1'], 'it is asked about there');
  await w.hub.refreshRequests();
  assert.equal(w.changes().length, 1, 'and still answered in the folder it was given in');
  there.dispose();
  w.hub.dispose();
});

async function scheduled(t: TestContext) {
  const w = await world();
  const clock = { now: 1_800_000_000_000 };
  const directory = await mkdtemp(join(tmpdir(), 'ignition-moved-'));
  t.after(async () => {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
  const scheduler = new Scheduler(w.hub, new ScheduleStore(directory), { now: () => clock.now });
  await w.chat.open(ID);
  assert.equal(await scheduler.create(ID, 'carry on', clock.now + 60_000), undefined);
  const due = async () => {
    clock.now += 61_000;
    await scheduler.tick();
  };
  const prompts = () => w.calls.filter((call) => call.method === 'session.prompt');
  return { ...w, scheduler, clock, due, prompts, entry: () => scheduler.list()[0] };
}

test('a scheduled prompt is never sent while its chat is in another folder, and can be retried when it is back', async (t) => {
  const w = await scheduled(t);
  w.move('/other');
  await until(() => /1 scheduled prompt will not be sent/.test(w.details()));
  await w.due();
  assert.equal(w.entry().status, 'failed');
  assert.match(w.entry().note!, /moved to a different workspace folder/);
  assert.equal(w.entry().text, 'carry on');
  const { id, revision } = w.entry();
  await w.chat.handle({ type: 'scheduledAction', id, revision, action: 'sendNow' });
  assert.deepEqual(w.changes(), [], 'nor on request');
  assert.deepEqual(w.chat.state().scheduled?.map((entry) => entry.text), ['carry on'], 'its card stays with the chat');

  w.move('/work');
  await until(() => !w.chat.state().blocked);
  await settle();
  assert.equal(w.prompts().length, 0, 'coming back does not send it either');
  await w.scheduler.sendNow(w.entry());
  assert.equal(w.prompts().length, 1);
  w.hub.dispose();
});

test('a move reported while a scheduled prompt is being checked still stops it', async (t) => {
  const w = await scheduled(t);
  // OpenCode's answers say the chat is here; the move is reported between them and the send.
  const active = w.client.session.active;
  let asked = 0;
  w.client.session.active = async () => {
    if (++asked === 2) w.hub.onEvent({ type: 'session.moved', data: { sessionID: ID, location: { directory: '/other' } } } as never);
    return active();
  };
  await w.due();
  assert.equal(asked >= 2, true);
  assert.equal(w.prompts().length, 0);
  assert.equal(w.entry().status, 'failed');
  w.hub.dispose();
});

test('a chat that came back while disconnected still gets its scheduled prompt, once', async (t) => {
  const w = await scheduled(t);
  w.move('/other');
  await until(() => /not running/.test(w.details()));
  w.hub.onStatus('error', 'gone');
  w.at.directory = '/work';
  w.hub.onStatus('ready', '2.6.7');
  await w.hub.onReady(w.client);
  assert.equal(w.chat.state().blocked, undefined);
  await w.due();
  await w.scheduler.tick();
  assert.equal(w.prompts().length, 1, w.entry().note);
  w.hub.dispose();
});

test('compacting and steering ask where the chat is first, in case a move was not reported yet', async () => {
  for (const message of [{ type: 'compact' }, { type: 'promoteQueued', id: 'msg_q' }]) {
    const w = await world();
    await w.chat.open(ID);
    w.at.inbox = [w.queued('msg_q', 'next')];
    w.event('session.inbox.enqueued', { inboxID: 'msg_q', item: w.at.inbox[0] });
    w.at.directory = '/other';
    await w.chat.handle(message);
    assert.deepEqual(w.changes(), [], message.type);
    assert.equal(w.chat.state().blocked?.kind, 'moved');
    w.at.directory = '/work';
    await w.chat.handle({ type: 'refreshChat' });
    await w.chat.handle(message);
    assert.equal(w.changes().length, 1, 'and it works for one that is here');
    w.hub.dispose();
  }
});

test('Open Folder goes to the folder OpenCode reported, whatever the page says', async () => {
  const w = await world();
  await w.chat.open(ID);
  await w.chat.handle({ type: 'openChatFolder' });
  assert.deepEqual(w.said.folders, [], 'not for a chat that is here');
  w.move('/other');
  await w.chat.handle({ type: 'openChatFolder', directory: '/evil' });
  assert.deepEqual(w.said.folders, ['/other']);
  w.hub.dispose();
});

test('hidden characters in a name are shown, and the joiners that names need are kept', () => {
  assert.equal(visible('a\u202eb\u0007c\u200bd\ne'), 'a\ufffdb\ufffdc\ufffdd\ufffde');
  for (const name of ['می\u200cخواهم', '👩\u200d💻', 'Zoë’s café', 'D:\\Work\\a [b]']) assert.equal(visible(name), name);
  assert.equal(unlinked('[x](command:y)'), ' x (command:y)');
});

test('a folder is opened only when it is there, and a network one is told apart without touching it', async () => {
  assert.equal(await folderProblem(tmpdir()), undefined);
  assert.match((await folderProblem(join(tmpdir(), 'ignition-no-such-folder')))!, /not found/);
  assert.match((await folderProblem('relative/path'))!, /full path/);
  assert.doesNotMatch((await folderProblem(join(tmpdir(), '[Fix it](command:x)\u202e')))!, /[[\]\u202e]/);
  assert.deepEqual(['\\\\host\\share', '//host/share', '/home/me', 'D:\\work'].map(isNetworkPath), [true, true, false, false]);
});

test('on Windows a folder is the same however it is written, and nothing else is', () => {
  const same = (a: string, b: string) => sameFolder(a, b, 'win32');
  for (const written of ['D:\\GitHub', 'D:/GitHub', 'd:\\github\\', 'd:/GITHUB//']) assert.ok(same(written, 'D:\\GitHub'), written);
  for (const other of [
    'D:\\GitHub\\TheKrush\\Ignition',
    'D:\\GitHub2',
    'D:\\',
    'E:\\GitHub',
    'D:GitHub',
    '\\\\server\\GitHub',
    'D:\\GitHub\\..\\GitHub',
    'D:\\GitHub\\.',
    'D:\\GitHub ',
    'D:\\GitHub.',
    ' D:\\GitHub',
    '',
  ]) {
    assert.ok(!same(other, 'D:\\GitHub'), JSON.stringify(other));
  }
  assert.ok(!same('', '\\'), 'an unknown folder is no folder');
  assert.ok(!same('D:\\wor\u212a', 'D:\\work'), 'a letter that only looks the same in lower case');
  assert.ok(!sameFolder('/Work', '/work', 'linux'));
  assert.ok(!sameFolder('/a\\b', '/a/b', 'linux'));
});

test('a turn with a move inside it says so instead of showing nothing', async () => {
  const failing = { session: { diff: async () => Promise.reject(new Error('Turn range spans a location change')) } };
  const read = await readInsights(failing as never, ID, undefined, { from: 'u1', to: 'u2' });
  assert.equal(read.filesUnavailable, true);
  assert.match(read.filesError!, /moved to another folder during this turn/);
});
