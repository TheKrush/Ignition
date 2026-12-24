// Lost answers, rejections and repeats: a message is never sent twice and never silently lost.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readyHub } from './fakes';

const named = (calls: { method: string; input: any }[], method: string) =>
  calls.filter((call) => call.method === method).map((call) => call.input);
const errors = (posted: any[]) => posted.filter((message) => message.type === 'error').map((message) => message.text);
const drafts = (posted: any[]) => posted.filter((message) => message.type === 'draft').map((message) => message.text);
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const dropped = () => Object.assign(new Error('fetch failed'), { name: 'ClientError', reason: 'Transport' });

/** A service that keeps what it admits, like OpenCode, and can lose the answer. */
function service(client: any, calls: { method: string; input: any }[]) {
  const inbox = new Map<string, any>();
  const state = { loseAnswer: false, loseRequest: false, down: false };
  client.session.prompt = async (input: any) => {
    calls.push({ method: 'session.prompt', input });
    if (state.loseRequest) throw dropped();
    if (!inbox.has(input.id)) inbox.set(input.id, { id: input.id, type: 'user', payload: { text: input.text } });
    if (state.loseAnswer) throw dropped();
    return inbox.get(input.id);
  };
  client.session.inbox.list = async () => {
    if (state.down) throw dropped();
    return [...inbox.values()];
  };
  return { inbox, state };
}

test('every message and new chat carries an id of its own', async () => {
  const { hub, chat, calls } = await readyHub();
  await chat.send('one');
  assert.match(named(calls, 'session.create')[0].id, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  await chat.send('two');
  const ids = named(calls, 'session.prompt').map((input) => input.id);
  assert.match(ids[0], /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  assert.equal(new Set(ids).size, 2);
  hub.dispose();
});

test('a create that lost its answer is retried with the same id', async () => {
  const { hub, chat, client, calls } = await readyHub();
  const create = client.session.create;
  let lost = true;
  client.session.create = async (input: any) => {
    const created = await create(input);
    if (lost) throw dropped();
    return created;
  };
  await chat.send('hello');
  lost = false;
  await chat.send('hello');
  const ids = named(calls, 'session.create').map((input) => input.id);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.equal(named(calls, 'session.prompt').length, 1);
  hub.dispose();
});

test('a repeated create that finds a chat in another folder sends nothing to it', async () => {
  const { hub, chat, client, calls } = await readyHub();
  client.session.create = async () => ({ id: 'ses_old', location: { directory: '/other' } });
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.equal(chat.state().blocked?.kind, 'foreign');
  hub.dispose();
});

test('a repeated create that finds an existing chat switches it to what was shown', async () => {
  const { hub, chat, client, calls } = await readyHub();
  client.session.create = async () => ({
    id: 'ses_1',
    agent: 'free',
    model: { providerID: 'opencode', id: 'mimo' },
    location: { directory: '/work' },
  });
  await chat.send('hello');
  assert.deepEqual(named(calls, 'session.switchAgent'), [{ sessionID: 'ses_1', agent: 'plan' }]);
  assert.deepEqual(named(calls, 'session.switchModel'), [
    { sessionID: 'ses_1', model: { providerID: 'lmstudio', id: 'qwen' } },
  ]);
  hub.dispose();
});

test('a lost answer for a message that arrived is confirmed by reading, not by sending again', async () => {
  const { hub, chat, client, calls, posted } = await readyHub();
  const server = service(client, calls);
  server.state.loseAnswer = true;
  // The turn is running, and the chat's messages are read again once the message is found.
  client.session.active = async () => ({ ses_1: {} });
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 1);
  assert.equal(named(calls, 'message.list').length, 1, 'the chat was re-read');
  assert.equal(chat.state().busy, true, 'the running turn can still be stopped');
  assert.equal(chat.state().blocked, undefined);
  assert.deepEqual(drafts(posted), [], 'the text does not come back to be sent twice');
  assert.ok(!errors(posted).some((text) => /not sent/.test(text)));
  hub.dispose();
});

test('an unknown outcome blocks sending and never claims the message was not sent', async () => {
  const { hub, chat, client, calls, posted } = await readyHub();
  const server = service(client, calls);
  server.state.loseRequest = true;
  server.state.down = true;
  await chat.send('hello');
  assert.equal(chat.state().blocked?.kind, 'unconfirmed');
  assert.deepEqual(chat.state().blocked?.actions, ['check', 'discard']);
  assert.ok(!errors(posted).some((text) => /message was not sent/.test(text)));
  await chat.send('another');
  assert.equal(named(calls, 'session.prompt').length, 1);
  hub.dispose();
});

test('a message OpenCode does not have can be sent again under the same id', async () => {
  const { hub, chat, client, calls } = await readyHub();
  const server = service(client, calls);
  server.state.loseRequest = true;
  chat.addAttachments([{ name: 'a', uri: 'file:///a' }]);
  await chat.send('hello');
  assert.deepEqual(chat.state().blocked?.actions, ['check', 'discard'], 'it may still be on its way');
  await chat.handle({ type: 'resendSubmission' });
  assert.equal(named(calls, 'session.prompt').length, 1, 'not offered until it was checked');
  await chat.handle({ type: 'checkSubmission' });
  assert.deepEqual(chat.state().blocked?.actions, ['resend', 'discard']);
  server.state.loseRequest = false;
  await chat.handle({ type: 'resendSubmission' });
  const [first, second] = named(calls, 'session.prompt');
  assert.deepEqual(second, first);
  assert.equal(chat.state().blocked, undefined);
  assert.equal(server.inbox.size, 1);
  hub.dispose();
});

test('a failed check leaves the outcome unknown', async () => {
  const { hub, chat, client, calls, posted } = await readyHub();
  const server = service(client, calls);
  server.state.loseRequest = true;
  server.state.down = true;
  await chat.send('hello');
  await chat.handle({ type: 'checkSubmission' });
  assert.deepEqual(chat.state().blocked?.actions, ['check', 'discard']);
  assert.ok(errors(posted).some((text) => /Could not check/.test(text)));
  hub.dispose();
});

test('an unexpected status is unknown, not a rejection', async () => {
  const { hub, chat, client } = await readyHub();
  client.session.prompt = async () => {
    throw Object.assign(new Error('500'), { name: 'ClientError', reason: 'UnexpectedStatus' });
  };
  await chat.send('hello');
  assert.equal(chat.state().blocked?.kind, 'unconfirmed');
  hub.dispose();
});

test('a declared rejection gives the text and files back', async () => {
  for (const tag of ['InvalidRequestError', 'SessionNotFoundError', 'SkillLoadError', 'UnauthorizedError']) {
    const { hub, chat, client, posted } = await readyHub();
    client.session.prompt = async () => {
      throw Object.assign(new Error('refused'), { _tag: tag });
    };
    chat.addAttachments([{ name: 'a', uri: 'file:///a' }]);
    await chat.send('hello');
    assert.equal(chat.state().blocked, undefined, tag);
    assert.deepEqual(drafts(posted), ['hello'], tag);
    assert.equal(chat.state().attachments.length, 1, tag);
    assert.equal(chat.state().busy, false, tag);
    hub.dispose();
  }
});

test('putting an unconfirmed message back returns it to the box without sending', async () => {
  const { hub, chat, client, calls, posted } = await readyHub();
  const server = service(client, calls);
  server.state.loseRequest = true;
  chat.addAttachments([{ name: 'a', uri: 'file:///a' }]);
  await chat.send('hello');
  await chat.handle({ type: 'discardSubmission' });
  assert.deepEqual(drafts(posted), ['hello']);
  assert.equal(chat.state().attachments.length, 1);
  assert.equal(chat.state().blocked, undefined);
  assert.equal(named(calls, 'session.prompt').length, 1);
  hub.dispose();
});

test('OpenCode showing the message later settles it', async () => {
  const { hub, chat, client, calls } = await readyHub();
  const server = service(client, calls);
  server.state.loseRequest = true;
  await chat.send('hello');
  const messageID = named(calls, 'session.prompt')[0].id;
  chat.onEvent('session.inbox.enqueued', {
    sessionID: 'ses_1',
    inboxID: messageID,
    item: { type: 'user', payload: { text: 'hello' }, delivery: 'steer' },
  });
  assert.equal(chat.state().blocked, undefined);
  assert.equal(chat.state().queued[0].delivery, 'steer');
  assert.equal(named(calls, 'session.prompt').length, 1);
  hub.dispose();
});

test('a new chat started while a message is unconfirmed keeps its text', async () => {
  const { hub, chat, client, calls, posted } = await readyHub();
  const server = service(client, calls);
  server.state.loseRequest = true;
  await chat.send('hello');
  await chat.handle({ type: 'startNewChat' });
  assert.deepEqual(drafts(posted), ['hello']);
  assert.equal(chat.state().blocked, undefined);
  hub.dispose();
});

test('a message still being sent when the chat is left comes back only if it fails', async () => {
  const { hub, chat, client, posted } = await readyHub();
  client.session.prompt = async () => {
    await chat.handle({ type: 'startNewChat' });
    throw dropped();
  };
  await chat.send('hello');
  await settle();
  assert.deepEqual(drafts(posted), ['hello']);
  assert.equal(chat.sessionID, undefined);
  hub.dispose();
});

/** A chat holding a message OpenCode has no record of, so that sending it again is offered. */
async function absentMessage() {
  const ready = await readyHub();
  const server = service(ready.client, ready.calls);
  server.state.loseRequest = true;
  ready.chat.addAttachments([{ name: 'a', uri: 'file:///a' }]);
  await ready.chat.send('hello');
  await ready.chat.handle({ type: 'checkSubmission' });
  assert.deepEqual(ready.chat.state().blocked?.actions, ['resend', 'discard']);
  server.state.loseRequest = false;
  return { ...ready, server };
}

test('sending again is refused when a revert was staged, the chat moved or the model changed', async () => {
  for (const change of [
    { revert: { messageID: 'msg_x' } },
    { location: { directory: '/other' } },
    { model: { providerID: 'opencode', id: 'mimo' } },
    { agent: 'free' },
  ]) {
    const { hub, chat, client, calls } = await absentMessage();
    const get = client.session.get;
    client.session.get = async (input: unknown) => ({ ...(await get(input)), ...change });
    await chat.handle({ type: 'resendSubmission' });
    assert.equal(named(calls, 'session.prompt').length, 1, JSON.stringify(change));
    assert.deepEqual(chat.state().blocked?.actions, ['resend', 'discard'], 'the message is still held');
    hub.dispose();
  }
});

test('leaving the chat while sending again is being checked gives the text and files back', async () => {
  for (const leave of ['startNewChat', 'deleted', 'moved'] as const) {
    const { hub, chat, client, calls, posted } = await absentMessage();
    const get = client.session.get;
    let first = true;
    client.session.get = async (input: unknown) => {
      if (!first) return { ...(await get(input)), location: { directory: '/other' } };
      first = false;
      if (leave === 'startNewChat') await chat.handle({ type: 'startNewChat' });
      else if (leave === 'deleted') chat.onEvent('session.deleted', { sessionID: 'ses_1' });
      else {
        chat.onEvent('session.moved', { sessionID: 'ses_1' });
        await settle();
      }
      return get(input);
    };
    await chat.handle({ type: 'resendSubmission' });
    await settle();
    assert.equal(named(calls, 'session.prompt').length, 1, leave);
    assert.deepEqual(drafts(posted), ['hello'], leave);
    assert.equal(chat.state().attachments.length, 1, leave);
    hub.dispose();
  }
});

test('a lost answer for the first message of a new chat still shows that it arrived', async () => {
  const { hub, chat, client, calls } = await readyHub();
  const server = service(client, calls);
  server.state.loseAnswer = true;
  await chat.send('hello');
  assert.equal(chat.state().blocked, undefined);
  assert.equal(chat.state().queued.length, 1);
  hub.dispose();
});

test('proof that a message arrived counts even while its answer is still awaited', async () => {
  const { hub, chat, client, calls } = await readyHub();
  const server = service(client, calls);
  server.state.down = true;
  client.session.prompt = async (input: any) => {
    chat.onEvent('session.inbox.enqueued', {
      sessionID: 'ses_1',
      inboxID: input.id,
      item: { type: 'user', payload: { text: input.text }, delivery: 'steer' },
    });
    throw dropped();
  };
  await chat.send('hello');
  assert.equal(chat.state().blocked, undefined);
  hub.dispose();
});

test('a conflicting id is looked into, not reported as unsent', async () => {
  const { hub, chat, client, posted } = await readyHub();
  client.session.prompt = async () => {
    throw Object.assign(new Error('conflict'), { _tag: 'ConflictError' });
  };
  await chat.send('hello');
  assert.equal(chat.state().blocked?.kind, 'unconfirmed');
  assert.deepEqual(drafts(posted), []);
  hub.dispose();
});

test('a follow-up leaves a pending pick in place', async () => {
  const { hub, chat, client, calls } = await readyHub({}, ['opencode/mimo']);
  await chat.open('ses_1');
  await chat.pickModel();
  chat.onEvent('session.execution.started', { sessionID: 'ses_1' });
  await chat.send('follow up');
  assert.equal(named(calls, 'session.prompt')[0].delivery, 'queue');
  chat.onEvent('session.execution.succeeded', { sessionID: 'ses_1' });
  client.session.active = async () => ({});
  await settle();
  assert.equal(chat.state().selection.model, 'MiMo');
  hub.dispose();
});

test('a pick cannot change what a send in flight was asked to use', async () => {
  const { hub, chat, client, calls, posted } = await readyHub({}, ['opencode/mimo']);
  await chat.open('ses_1');
  const get = client.session.get;
  client.session.get = async (input: unknown) => {
    await chat.pickModel();
    return get(input);
  };
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 1);
  assert.ok(!errors(posted).some((text) => /another client/.test(text)));
  hub.dispose();
});

test('a chat that moved away before the send receives nothing', async () => {
  const { hub, chat, client, calls } = await readyHub();
  await chat.open('ses_1');
  const get = client.session.get;
  client.session.get = async (input: unknown) => ({ ...(await get(input)), location: { directory: '/other' } });
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.equal(chat.state().blocked?.kind, 'foreign');
  hub.dispose();
});

test('an agent changed elsewhere is shown, and a committed revert reloads the chat', async () => {
  const { hub, chat, calls } = await readyHub();
  await chat.open('ses_1');
  chat.onEvent('session.agent.selected', { sessionID: 'ses_1', agent: 'free' });
  assert.equal(chat.state().selection.agent, 'free');
  const before = named(calls, 'message.list').length;
  chat.onEvent('session.revert.committed', { sessionID: 'ses_1', to: 'msg_1' });
  await settle();
  assert.ok(named(calls, 'message.list').length > before);
  hub.dispose();
});

test('deleting a chat that could not be opened empties the tab', async () => {
  const { hub, chat, client } = await readyHub();
  client.session.get = async () => {
    throw new Error('boom');
  };
  await chat.open('ses_1');
  chat.onEvent('session.deleted', { sessionID: 'ses_1' });
  assert.equal(chat.sessionID, undefined);
  assert.equal(chat.state().blocked, undefined);
  hub.dispose();
});

test('a request for a chat that could not be opened is still announced', async () => {
  const request = { id: 'per_9', sessionID: 'ses_1', action: 'bash', resources: ['ls'] };
  const { hub, chat, client, unattended } = await readyHub();
  client.session.get = async () => {
    throw new Error('boom');
  };
  await chat.open('ses_1');
  client.permission.request.list = async () => ({ data: [request] });
  await hub.refreshRequests();
  assert.deepEqual(unattended, ['ses_1']);
  hub.dispose();
});

test('stopping something that was not running says so and re-reads the chat', async () => {
  const { hub, chat, client, calls } = await readyHub();
  await chat.open('ses_1');
  client.session.interrupt = async () => ({ interrupted: false });
  chat.onEvent('session.execution.started', { sessionID: 'ses_1' });
  await chat.stop();
  assert.equal(chat.state().busy, false);
  assert.ok(named(calls, 'session.active').length >= 2);
  hub.dispose();
});
