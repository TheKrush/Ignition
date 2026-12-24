import { slashEntries } from '../core/slash';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tabActivityState } from '../host/hub';
import { readyHub } from './fakes';

const QWEN = { providerID: 'lmstudio', id: 'qwen' };
const MIMO = { providerID: 'opencode', id: 'mimo' };
const named = (calls: { method: string; input: any }[], method: string) =>
  calls.filter((call) => call.method === method).map((call) => call.input);

test('the first message submits exactly the model the picker shows', async () => {
  const { chat, calls, hub } = await readyHub();
  assert.equal(chat.state().selection.model, 'Qwen');
  assert.equal(chat.state().selection.source, 'from agent plan');
  await chat.send('hello');
  assert.deepEqual(named(calls, 'session.create')[0].model, QWEN);
  assert.equal(named(calls, 'session.create')[0].agent, 'plan');
  assert.equal(named(calls, 'session.prompt')[0].metadata.ignition.requested, 'lmstudio/qwen');
  hub.dispose();
});

test('picking a model and variant switches the session before the next prompt', async () => {
  const { chat, calls, hub } = await readyHub({}, ['opencode/mimo', 'high']);
  await chat.send('first');
  chat.onEvent('session.execution.succeeded', {});
  await new Promise((resolve) => setImmediate(resolve));
  await chat.pickModel();
  await chat.pickVariant();
  await chat.send('second');
  assert.deepEqual(named(calls, 'session.switchModel'), [{ sessionID: 'ses_1', model: { ...MIMO, variant: 'high' } }]);
  const order = calls.map((call) => call.method).filter((method) => /switchModel|prompt/.test(method));
  assert.deepEqual(order, ['session.prompt', 'session.switchModel', 'session.prompt']);
  hub.dispose();
});

test('a follow-up while running queues by default and never switches the model', async () => {
  const { chat, calls, hub } = await readyHub();
  await chat.send('first');
  await chat.send('second');
  assert.equal(named(calls, 'session.prompt')[1].delivery, 'queue');
  assert.equal(named(calls, 'session.switchModel').length, 0);
  hub.dispose();
});

test('a reply that ran on another model is flagged', async () => {
  const { chat, posted, hub } = await readyHub();
  await chat.send('hello');
  chat.onEvent('session.inbox.enqueued', {
    inboxID: 'u1',
    item: { type: 'user', payload: { text: 'hello', metadata: { ignition: { requested: 'lmstudio/qwen' } } } },
  });
  chat.onEvent('session.inbox.delivered', { inboxID: 'u1' });
  chat.onEvent('session.step.started', { assistantMessageID: 'a1', agent: 'plan', model: MIMO });
  chat.flush();
  const last = posted.filter((message) => message.type === 'item').pop();
  assert.ok(last?.type === 'item' && last.item.kind === 'assistant');
  assert.deepEqual(last.item.route, { label: 'MiMo', requested: 'lmstudio/qwen' });
  hub.dispose();
});

test('a rejected prompt restores the draft and attachments', async () => {
  const { chat, posted, hub } = await readyHub({ promptError: true });
  chat.addAttachments([{ name: 'a.txt', uri: 'data:text/plain;base64,aGk=' }]);
  await chat.send('keep me');
  assert.ok(posted.some((message) => message.type === 'draft' && message.text === 'keep me'));
  assert.equal(chat.state().attachments.length, 1);
  assert.equal(chat.state().busy, false);
  hub.dispose();
});

test('requests show only in their own chat, and unknown replies are ignored', async () => {
  const request = { id: 'per_1', sessionID: 'ses_1', action: 'bash', resources: ['ls'] };
  const { chat, calls, hub, unattended } = await readyHub({ permissions: [request] });
  assert.equal(chat.state().permissions.length, 0);
  assert.deepEqual(unattended, ['ses_1']);
  await chat.open('ses_1');
  assert.equal(chat.state().permissions.length, 1);
  await chat.handle({ type: 'permissionReply', requestID: 'per_other', decision: 'always' });
  assert.equal(named(calls, 'permission.reply').length, 0);
  await chat.handle({ type: 'permissionReply', requestID: 'per_1', decision: 'once' });
  assert.deepEqual(named(calls, 'permission.reply'), [{ sessionID: 'ses_1', requestID: 'per_1', decision: 'once' }]);
  hub.dispose();
});

test('nothing is resolved or sent until OpenCode has finished loading the folder', async () => {
  const { hub, client, chat, calls } = await readyHub();
  const loadedPlugins = client.plugin.list;
  const loadedAgents = client.agent.list;
  let loading = 2;
  // While loading, only a built-in agent with no pinned model is listed.
  client.plugin.list = async (input: unknown) => (loading-- > 0 ? { data: [] } : loadedPlugins(input));
  client.agent.list = async (input: unknown) =>
    loading >= 0 ? { data: [{ id: 'build', name: 'build', mode: 'primary' }] } : loadedAgents(input);
  hub.catalog = undefined;
  const load = hub.loadCatalog();
  assert.equal(chat.state().selection.model, 'loading...');
  await chat.send('too early');
  assert.equal(named(calls, 'session.create').length, 0);
  await load;
  assert.equal(chat.state().selection.model, 'Qwen');
  assert.equal(chat.state().selection.source, 'from agent plan');
  hub.dispose();
});

test('a reload that finishes after the next message was sent does not undo it', async () => {
  const { chat, client, hub } = await readyHub();
  await chat.send('first');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const list = client.message.list;
  let held = true;
  client.message.list = async (input: unknown) => {
    if (held) {
      held = false;
      await gate;
    }
    return list(input);
  };
  let running = false;
  client.session.active = async () => (running ? { ses_1: {} } : {});
  chat.onEvent('session.execution.interrupted', {});
  await chat.send('second');
  running = true;
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(chat.state().busy, true);
  hub.dispose();
});

test('dismissing the file picker leaves the typed @ in the message', async () => {
  const { chat, posted, hub } = await readyHub();
  await chat.handle({ type: 'mention' });
  assert.ok(posted.some((message) => message.type === 'typed' && message.text === '@'));
  hub.dispose();
});

test('a permission answered while disconnected reports it, so the card can be retried', async () => {
  const request = { id: 'per_1', sessionID: 'ses_1', action: 'shell', resources: ['echo'] };
  const { chat, posted, hub } = await readyHub({ permissions: [request] });
  await chat.send('hello');
  hub.onStatus('connecting');
  await chat.handle({ type: 'permissionReply', requestID: 'per_1', decision: 'once' });
  assert.ok(posted.some((message) => message.type === 'error' && /not connected/.test(message.text)));
  hub.dispose();
});

test('a follow-up is queued when asked for', async () => {
  const { chat, calls, hub } = await readyHub();
  await chat.send('first');
  await chat.handle({ type: 'send', text: 'second', delivery: 'queue' });
  assert.equal(named(calls, 'session.prompt')[1].delivery, 'queue');
  hub.dispose();
});

test('a pending message put back for editing returns its text and files', async () => {
  const { chat, client, posted, hub } = await readyHub();
  const entry = {
    id: 'msg_pending',
    type: 'user',
    delivery: 'queue',
    payload: { text: 'fix it', files: [{ name: 'a.txt', mime: 'text/plain', data: 'aGk=' }] },
  };
  let pending = [entry];
  Object.assign(client.session.inbox, {
    list: async () => pending,
    cancel: async () => {
      pending = [];
    },
  });
  await chat.open('ses_1');
  await chat.handle({ type: 'removeQueued', id: 'msg_pending', restore: true });
  assert.ok(posted.some((message) => message.type === 'draft' && message.text === 'fix it'));
  assert.deepEqual(chat.state().attachments.map((file) => file.name), ['a.txt']);
  assert.equal(chat.state().queued.length, 0);
  hub.dispose();
});

test('a note goes to OpenCode only with a refusal', async () => {
  const request = { id: 'per_1', sessionID: 'ses_1', action: 'bash', resources: ['ls'] };
  const { chat, client, hub } = await readyHub({ permissions: [request] });
  const replies: unknown[] = [];
  Object.assign(client.permission, { reply: async (input: unknown) => void replies.push(input) });
  await chat.open('ses_1');
  await new Promise((resolve) => setTimeout(resolve, 350));
  await chat.handle({ type: 'permissionReply', requestID: 'per_1', decision: 'reject', message: 'use git status' });
  assert.deepEqual(replies, [{ sessionID: 'ses_1', requestID: 'per_1', decision: 'reject', message: 'use git status' }]);
  hub.dispose();
});

test('saved rules are listed for this project only', async () => {
  const { client, hub } = await readyHub();
  const asked: unknown[] = [];
  Object.assign(client, { location: { get: async () => ({ project: { id: 'prj_here' } }) } });
  Object.assign(client.permission, {
    saved: {
      list: async (input: unknown) => {
        asked.push(input);
        return [
          { id: 'a', projectID: 'prj_here', action: 'bash', resource: 'ls *' },
          { id: 'b', projectID: 'prj_other', action: 'bash', resource: 'rm *' },
        ];
      },
    },
  });
  assert.deepEqual(await hub.savedPermissions(), [{ id: 'a', action: 'bash', resource: 'ls *' }]);
  assert.deepEqual(asked, [{ projectID: 'prj_here' }]);
  hub.dispose();
});

test('allowing for the session replies once and answers the next matching request itself', async () => {
  const ask = (id: string, command: string) => ({ id, sessionID: 'ses_1', action: 'shell', resources: [command], save: ['echo *'] });
  const requests = [ask('per_1', 'echo one')];
  const { chat, client, hub } = await readyHub({ permissions: requests });
  const replies: any[] = [];
  Object.assign(client.permission, { reply: async (input: unknown) => void replies.push(input) });
  await chat.open('ses_1');
  await new Promise((resolve) => setTimeout(resolve, 350));
  await chat.handle({ type: 'permissionReply', requestID: 'per_1', decision: 'session' });
  assert.deepEqual(replies.map((reply) => [reply.requestID, reply.decision]), [['per_1', 'once']]);
  requests.splice(0, 1, ask('per_2', 'echo two'), { ...ask('per_3', 'rm x'), save: ['rm *'] });
  await hub.refreshRequests();
  assert.deepEqual(replies.map((reply) => reply.requestID), ['per_1', 'per_2']);
  assert.deepEqual(hub.permissions.map((request) => request.id), ['per_3']);
  hub.dispose();
});

test('a session allowance whose reply fails leaves the card to answer', async () => {
  const request = { id: 'per_1', sessionID: 'ses_1', action: 'shell', resources: ['echo one'], save: ['echo *'] };
  const { chat, client, hub } = await readyHub({ permissions: [request] });
  Object.assign(client.permission, {
    reply: async () => {
      throw new Error('unreachable');
    },
  });
  await chat.open('ses_1');
  await new Promise((resolve) => setTimeout(resolve, 350));
  await chat.handle({ type: 'permissionReply', requestID: 'per_1', decision: 'session' });
  await hub.refreshRequests();
  assert.deepEqual(hub.permissions.map((entry) => entry.id), ['per_1']);
  assert.deepEqual(hub.sessionRules(), [], 'a failed reply must not leave an allowance behind');
  hub.dispose();
});

test('a typed command runs through OpenCode, once, and never as a message', async () => {
  const { chat, client, hub, calls, posted } = await readyHub();
  hub.slash = slashEntries([{ name: 'review' }], []);
  const ran: any[] = [];
  Object.assign(client.session, {
    command: async (input: unknown) => {
      ran.push(input);
      throw new Error('connection lost');
    },
  });
  await chat.send('/review the parser');
  assert.deepEqual(ran.map((input) => [input.name, input.text]), [['review', 'the parser']]);
  assert.ok(!calls.some((call) => call.method === 'session.prompt'));
  assert.ok(posted.some((message: any) => message.type === 'draft' && message.text === '/review the parser'));
  assert.ok(posted.some((message: any) => message.type === 'error' && message.text.startsWith('It is not known whether OpenCode ran /review')));
  assert.equal(chat.state().blocked, undefined, 'there is nothing to recover: it is never resent');
  hub.dispose();
});

test('a command waits for the running response to finish', async () => {
  const { chat, client, hub, posted } = await readyHub();
  hub.slash = slashEntries([{ name: 'review' }], []);
  const ran: unknown[] = [];
  Object.assign(client.session, { command: async (input: unknown) => void ran.push(input) });
  await chat.send('start');
  await chat.send('/review');
  assert.deepEqual(ran, []);
  assert.ok(posted.some((message: any) => message.type === 'error' && message.text.startsWith('/review runs between responses')));
  await chat.send('/model');
  assert.ok(posted.some((message: any) => message.type === 'draft' && message.text === '/model'), 'the text is given back');
  hub.dispose();
});

test('a skill goes with the message as a skill, not as a file', async () => {
  const { chat, hub, calls } = await readyHub();
  hub.slash = slashEntries([], [{ id: 'skl_1', name: 'deploy' }]);
  await chat.handle({ type: 'addSkill', id: 'skl_1' });
  await chat.handle({ type: 'addSkill', id: 'skl_1' });
  await chat.handle({ type: 'addSkill', id: 'skl_unknown' });
  assert.deepEqual(chat.state().attachments.map((entry) => entry.name), ['Skill: deploy']);
  await chat.send('ship it');
  const prompt = calls.find((call) => call.method === 'session.prompt')!.input as any;
  assert.deepEqual(prompt.skills, [{ id: 'skl_1' }]);
  assert.deepEqual(prompt.files, []);
  hub.dispose();
});

test('copying a response that starts before the loaded page reads back to its beginning', async () => {
  const assistant = (n: number) => ({ type: 'assistant', id: `msg_a${n}`, agent: 'build', model: { providerID: 'p', id: 'm' }, content: [{ type: 'text', text: `step ${n}` }], time: { created: n, completed: n } });
  const newest = Array.from({ length: 100 }, (_, index) => assistant(101 - index));
  const older = [assistant(1), { type: 'user', id: 'msg_u', text: 'go', time: { created: 0 } }];
  const { chat, client, copied } = await readyHub();
  Object.assign(client.message, {
    list: async (input: { cursor?: string }) =>
      input.cursor ? { data: older, cursor: {} } : { data: newest, cursor: { next: 'older' } },
  });
  await chat.open('ses_1');
  await chat.copyResponse();
  assert.ok(copied.at(-1)!.startsWith('step 1\n\nstep 2\n\n'), copied.at(-1)?.slice(0, 40));
  assert.equal(chat.state().hasEarlier, true, 'the view is left as it was');
});

test('a card comes back when the automatic reply and the read after it both fail', async () => {
  const requests: any[] = [];
  const { client, hub } = await readyHub({ permissions: requests });
  Object.assign(client.permission, {
    reply: async () => {
      client.permission.request.list = async () => {
        throw new Error('unreachable');
      };
      throw new Error('unreachable');
    },
  });
  hub.allowForSession('ses_1', 'shell', ['echo *']);
  requests.push({ id: 'per_1', sessionID: 'ses_1', action: 'shell', resources: ['echo one'], save: ['echo *'] });
  await hub.refreshRequests();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(hub.permissions.map((request) => request.id), ['per_1']);
  hub.dispose();
});

test('a request carrying a message cannot be allowed for the session', async () => {
  const request = { id: 'per_1', sessionID: 'ses_1', action: 'shell', resources: ['echo one'], save: ['echo *'], message: 'look first' };
  const { chat, client, hub } = await readyHub({ permissions: [request] });
  const replies: unknown[] = [];
  Object.assign(client.permission, { reply: async (input: unknown) => void replies.push(input) });
  await chat.open('ses_1');
  await new Promise((resolve) => setTimeout(resolve, 350));
  await chat.handle({ type: 'permissionReply', requestID: 'per_1', decision: 'session' });
  assert.deepEqual(replies, []);
  assert.deepEqual(hub.sessionRules(), []);
  hub.dispose();
});

test('a request the session allowance answers does not call the user over', async () => {
  const ask = (id: string, command: string) => ({ id, sessionID: 'ses_1', action: 'shell', resources: [command], save: ['echo *'] });
  const requests: any[] = [];
  const { client, hub, unattended } = await readyHub({ permissions: requests });
  Object.assign(client.permission, { reply: async () => {} });
  hub.allowForSession('ses_1', 'shell', ['echo *']);
  requests.push(ask('per_1', 'echo one'));
  await hub.refreshRequests();
  assert.deepEqual(unattended, []);
  requests.splice(0, 1, { ...ask('per_2', 'rm x'), save: ['rm *'] });
  await hub.refreshRequests();
  assert.deepEqual(unattended, ['ses_1']);
  hub.dispose();
});

test('a session allowance never answers a request OpenCode will not let be remembered', async () => {
  const request = { id: 'per_1', sessionID: 'ses_1', action: 'shell', resources: ['echo one'], save: ['echo *'] };
  const requests: any[] = [request];
  const { chat, client, hub } = await readyHub({ permissions: requests });
  const replies: any[] = [];
  Object.assign(client.permission, { reply: async (input: unknown) => void replies.push(input) });
  await chat.open('ses_1');
  await new Promise((resolve) => setTimeout(resolve, 350));
  await chat.handle({ type: 'permissionReply', requestID: 'per_1', decision: 'session' });
  // Matching commands, but one with no saveable pattern and one carrying a note for the user.
  requests.splice(0, 1, { ...request, id: 'per_2', save: undefined }, { ...request, id: 'per_3', message: 'look at this' });
  await hub.refreshRequests();
  assert.deepEqual(replies.map((reply) => reply.requestID), ['per_1']);
  assert.deepEqual(hub.permissions.map((entry) => entry.id), ['per_2', 'per_3']);
  hub.dispose();
});

test('copying during a running turn posts feedback without interrupting, and clipboard failures report ok: false', async () => {
  const { chat, posted, copied, ui, hub } = await readyHub();
  await chat.open('ses_1');
  chat.onEvent('session.execution.started', { sessionID: 'ses_1' });
  chat.onEvent('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'msg_a1', agent: 'plan', model: { providerID: 'lmstudio', id: 'qwen' } });
  chat.onEvent('session.text.started', { sessionID: 'ses_1', assistantMessageID: 'msg_a1', ordinal: 0 });
  chat.onEvent('session.text.delta', { sessionID: 'ses_1', assistantMessageID: 'msg_a1', ordinal: 0, delta: 'Partial progress report' });
  await chat.handle({ type: 'copyResponse', itemID: 'msg_a1', copyID: 'copy_1' });
  assert.equal(copied.at(-1), 'Partial progress report');
  assert.equal(chat.state().busy, true);
  assert.deepEqual(posted.find((m) => m.type === 'copied' && m.copyID === 'copy_1'), {
    type: 'copied',
    copyID: 'copy_1',
    ok: true,
  });

  ui.copy = async () => {
    throw new Error('clipboard locked');
  };
  await chat.handle({ type: 'copy', text: 'hello', copyID: 'copy_2' });
  const failed = posted.find((m) => m.type === 'copied' && m.copyID === 'copy_2');
  assert.ok(failed?.type === 'copied' && failed.ok === false);
  assert.ok(posted.some((m) => m.type === 'error' && m.text.includes('clipboard locked')));
  hub.dispose();
});

test('context usage updates during active steps and preserves last reliable measurement as stale on error', async () => {
  let usageResponse: any = { window: { measured: 40_000, limit: 200_000, compactionTrigger: 160_000 } };
  const { chat, client, hub } = await readyHub();
  client.experimental = { session: { contextUsage: async () => usageResponse } };
  await chat.open('ses_1');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(chat.state().context?.measured, 40_000);
  assert.equal(chat.state().context?.stale, undefined);

  chat.onEvent('session.execution.started', { sessionID: 'ses_1' });
  usageResponse = { window: { measured: 52_000, limit: 200_000, compactionTrigger: 160_000 } };
  chat.onEvent('session.step.succeeded', { sessionID: 'ses_1', cost: 0.05 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(chat.state().context?.measured, 52_000);
  assert.equal(chat.state().context?.stale, undefined);
  assert.equal(chat.state().context?.cost, 0.05);

  client.experimental = {
    session: {
      contextUsage: async () => {
        throw new Error('timeout');
      },
    },
  };
  chat.onEvent('session.step.succeeded', { sessionID: 'ses_1', cost: 0.06 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(chat.state().context?.measured, 52_000);
  assert.equal(chat.state().context?.stale, true);
  assert.equal(chat.state().context?.cost, 0.06);
  hub.dispose();
});

test('session lastActivityAt is read from session.time and cleared on new chat', async () => {
  const { chat, hub } = await readyHub({ info: { time: { created: 1000, updated: 2000, idle: 5000 } } });
  await chat.open('ses_1');
  assert.equal(chat.state().lastActivityAt, 5000);
  chat.reset();
  assert.equal(chat.state().lastActivityAt, undefined);
  hub.dispose();
});

test('stopping an active turn dispatches the next queued message once without duplicate sends', async () => {
  const inbox = [
    { id: 'msg_q1', type: 'user', delivery: 'queue', payload: { text: 'follow up 1' } },
    { id: 'msg_q2', type: 'user', delivery: 'queue', payload: { text: 'follow up 2' } },
  ];
  const { chat, client, calls, hub } = await readyHub();
  Object.assign(client.session, {
    inbox: {
      list: async () => [...inbox],
      cancel: async ({ inboxID }: { inboxID: string }) => {
        const idx = inbox.findIndex((entry) => entry.id === inboxID);
        if (idx < 0) throw new Error('already gone');
        inbox.splice(idx, 1);
      },
    },
  });
  await chat.open('ses_1');
  chat.onEvent('session.execution.started', { sessionID: 'ses_1' });
  assert.equal(chat.state().queued.length, 2);

  await chat.stop();
  chat.onEvent('session.execution.interrupted', { sessionID: 'ses_1' });
  // Duplicate interrupted event must not dispatch a second time.
  chat.onEvent('session.execution.interrupted', { sessionID: 'ses_1' });
  await new Promise((resolve) => setTimeout(resolve, 30));

  const prompts = calls.filter((c) => c.method === 'session.prompt').map((c) => c.input.text);
  assert.deepEqual(prompts, ['follow up 1']);
  assert.deepEqual(inbox.map((entry) => entry.id), ['msg_q2']);
  hub.dispose();
});

test('a failed stop does not mark the session idle or dispatch queued messages', async () => {
  const inbox = [{ id: 'msg_q1', type: 'user', delivery: 'queue', payload: { text: 'queued' } }];
  const { chat, client, calls, hub } = await readyHub();
  Object.assign(client.session, {
    interrupt: async () => {
      throw new Error('network error');
    },
    inbox: { list: async () => [...inbox] },
  });
  await chat.open('ses_1');
  chat.onEvent('session.execution.started', { sessionID: 'ses_1' });
  await chat.stop();
  assert.equal(chat.state().busy, true);
  assert.equal(calls.filter((c) => c.method === 'session.prompt').length, 0);
  hub.dispose();
});

test('inline rename updates title during active execution and rejects empty titles', async () => {
  const updated: any[] = [];
  const { chat, client, posted, hub } = await readyHub();
  Object.assign(client.session, {
    update: async (input: any) => {
      updated.push(input);
      return input;
    },
  });
  await chat.open('ses_1');
  chat.onEvent('session.execution.started', { sessionID: 'ses_1' });

  await chat.handle({ type: 'renameChat', title: '   ' });
  assert.equal(updated.length, 0);
  assert.ok(posted.some((m) => m.type === 'renamed' && m.ok === false));

  await chat.handle({ type: 'renameChat', title: 'Renamed session' });
  assert.deepEqual(updated, [{ sessionID: 'ses_1', title: 'Renamed session' }]);
  assert.equal(chat.state().title, 'Renamed session');
  assert.equal(chat.state().busy, true);
  assert.ok(posted.some((m) => m.type === 'renamed' && m.ok === true));
  hub.dispose();
});

test('selection exposes modelName without variant suffix for separate chips', async () => {
  const { chat, hub } = await readyHub();
  await chat.open('ses_1');
  await chat.handle({ type: 'pickVariant' }).catch(() => undefined);
  // Default catalog has mimo with variant 'high' or qwen without variants.
  const sel = chat.state().selection;
  assert.equal(sel.modelName, 'Qwen');
  hub.dispose();
});

test('refresh after loadAllSessions only re-fetches page 1 and deduplicates older pages', async () => {
  const { hub, client } = await readyHub();
  let pageCalls: (string | undefined)[] = [];
  const makePage = (prefix: string, count: number, startTime: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `${prefix}_${i}`,
      title: `${prefix} ${i}`,
      location: { directory: '/work' },
      time: { created: startTime - i, updated: startTime - i },
    }));
  const p1 = makePage('p1', 100, 1000);
  const p2 = makePage('p2', 5, 500);
  Object.assign(client.session, {
    list: async (input: { cursor?: string }) => {
      pageCalls.push(input.cursor);
      return input.cursor ? { data: p2, cursor: {} } : { data: p1, cursor: { next: 'c2' } };
    },
  });

  hub.loadAllSessions();
  const first = await hub.sessions();
  assert.equal(first.rows.length, 105);
  assert.deepEqual(pageCalls, [undefined, 'c2']);

  pageCalls = [];
  const second = await hub.sessions();
  assert.equal(second.rows.length, 105);
  // Only page 1 (cursor: undefined) is re-fetched on refresh.
  assert.deepEqual(pageCalls, [undefined]);
  hub.dispose();
});

test('archiving while disconnected notifies the user instead of failing silently', async () => {
  const { hub, ui } = await readyHub();
  const notes: string[] = [];
  ui.notify = (msg) => void notes.push(msg);
  hub.onStatus('error', 'disconnected');
  await hub.setArchived('ses_1', true);
  assert.ok(notes.some((n) => n.includes('not connected')));
  hub.dispose();
});

test('recent-session picker lists loaded sessions, searches server-side, and delegates openChat', async () => {
  const { chat, client, posted, hub } = await readyHub();
  Object.assign(client.session, {
    list: async (input: { search?: string }) => ({
      data: [
        {
          id: input.search ? 'ses_match' : 'ses_1',
          title: input.search ? 'Matched chat' : 'Recent chat',
          location: { directory: '/work' },
          time: { created: 10, updated: 20 },
        },
      ],
      cursor: {},
    }),
  });
  let opened = '';
  chat.onOpenChat = async (id) => {
    opened = id;
  };
  await chat.handle({ type: 'listRecentChats' });
  const loadedMsg = posted.find((m) => m.type === 'recentChats' && m.scope === 'loaded');
  assert.ok(loadedMsg?.type === 'recentChats' && loadedMsg.items[0]?.id === 'ses_1');

  await chat.handle({ type: 'listRecentChats', query: 'Matched' });
  const serverMsg = posted.find((m) => m.type === 'recentChats' && m.scope === 'server');
  assert.ok(serverMsg?.type === 'recentChats' && serverMsg.items[0]?.id === 'ses_match');

  await chat.handle({ type: 'openChat', sessionID: 'ses_match' });
  assert.equal(opened, 'ses_match');
  hub.dispose();
});

test('sending during an active turn defaults to queue and explicit promoteQueued steers', async () => {
  const { chat, client, calls, hub } = await readyHub();
  const updates: any[] = [];
  Object.assign(client.session, {
    inbox: {
      list: async () => [],
      update: async (input: any) => {
        updates.push(input);
      },
    },
  });
  await chat.open('ses_1');
  chat.onEvent('session.execution.started', { sessionID: 'ses_1' });

  await chat.handle({ type: 'send', text: 'queued follow-up' });
  const sent = calls.find((c) => c.method === 'session.prompt' && c.input.text === 'queued follow-up');
  assert.equal(sent?.input.delivery, 'queue');

  chat.onEvent('session.inbox.enqueued', {
    sessionID: 'ses_1',
    inboxID: 'msg_q1',
    item: { type: 'user', delivery: 'queue', payload: { text: 'queued follow-up' } },
  });
  await chat.handle({ type: 'promoteQueued', id: 'msg_q1' });
  assert.deepEqual(updates, [{ sessionID: 'ses_1', inboxID: 'msg_q1', delivery: 'steer' }]);
  hub.dispose();
});

test('tab activity precedence prefers waiting over running over idle and includes subagents', async () => {
  const requests: any[] = [];
  const { hub } = await readyHub({ permissions: requests });
  assert.equal(tabActivityState(hub.waitingFor('ses_1'), hub.runningFor('ses_1')), 'idle');

  hub.onEvent({ type: 'session.created', data: { sessionID: 'sub_1', parentID: 'ses_1' } });
  hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'sub_1' } });
  assert.equal(hub.runningFor('ses_1'), true);
  assert.equal(tabActivityState(hub.waitingFor('ses_1'), hub.runningFor('ses_1')), 'running');

  requests.push({ id: 'per_sub', sessionID: 'sub_1', action: 'shell', resources: ['ls'] });
  await hub.refreshRequests();
  assert.equal(hub.waitingFor('ses_1'), true);
  assert.equal(tabActivityState(hub.waitingFor('ses_1'), hub.runningFor('ses_1')), 'waiting');

  requests.length = 0;
  await hub.refreshRequests();
  assert.equal(tabActivityState(hub.waitingFor('ses_1'), hub.runningFor('ses_1')), 'running');

  hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'sub_1' } });
  assert.equal(tabActivityState(hub.waitingFor('ses_1'), hub.runningFor('ses_1')), 'idle');
  hub.dispose();
});

test('switching from a variant-capable model to a variantless model clears incompatible variant and hides control', async () => {
  const picks = ['opencode/mimo', 'high', 'lmstudio/qwen'];
  const { chat, client, calls, hub } = await readyHub({}, picks);
  await chat.pickModel();
  assert.equal(chat.state().selection.hasVariants, true);
  await chat.pickVariant();
  assert.equal(chat.state().selection.variant, 'high');
  await chat.send('with high effort');
  const created = calls.find((c) => c.method === 'session.create');
  assert.equal(created?.input.model.variant, 'high');

  client.session.active = async () => ({});
  client.session.get = async () => ({
    id: 'ses_1',
    title: 'Chat',
    agent: 'plan',
    model: { providerID: 'opencode', id: 'mimo', variant: 'high' },
    location: { directory: '/work' },
  });
  chat.onEvent('session.execution.succeeded', { sessionID: 'ses_1' });

  // Switch to qwen (no variants): hasVariants becomes false, incompatible variant is stripped.
  await chat.pickModel();
  assert.equal(chat.state().selection.hasVariants, false);
  assert.equal(chat.state().selection.variant, undefined);
  await chat.send('without variants');
  const switched = calls.filter((c) => c.method === 'session.switchModel').at(-1);
  assert.equal(switched?.input.model.id, 'qwen');
  assert.equal(switched?.input.model.variant, undefined);
  hub.dispose();
});
