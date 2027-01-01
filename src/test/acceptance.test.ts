// Requirements found unmet by the P0 acceptance audit and the reviews of the fixes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TESTED_OPENCODE } from '../core/compatibility';
import { redactSecrets, safeErrorText } from '../core/errors';
import { answerError } from '../core/form';
import { fromMessage } from '../core/transcript';
import { archiveReport } from '../core/organize';
import type { PickItem, PickRequest } from '../host/ui';
import { fakeClient, readyHub } from './fakes';

const QWEN = { providerID: 'lmstudio', id: 'qwen' };
const named = (calls: { method: string; input: any }[], method: string) =>
  calls.filter((call) => call.method === method).map((call) => call.input);
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const errors = (posted: any[]) => posted.filter((message) => message.type === 'error').map((message) => message.text);
const warnings = (chat: { state(): { selection: { warnings: string[] } } }) => chat.state().selection.warnings.join(' ');
const revert = { messageID: 'msg_1' };

// --- redaction ------------------------------------------------------------------------

test('secrets written with spaces, flags, headers or escaped JSON are removed', () => {
  const samples: [string, string][] = [
    ['curl failed: --token abcXYZ', 'abcXYZ'],
    ['spawn opencode --password letmein failed', 'letmein'],
    ['password hunter2 rejected', 'hunter2'],
    ['Invalid token abc123def456', 'abc123def456'],
    ['Authorization: Token s3cr3tvalue', 's3cr3tvalue'],
    ['authorization: basic dXNlcjpwdw==', 'dXNlcjpwdw'],
    ['body {\\"password\\":\\"hunter5\\"}', 'hunter5'],
    ['Invalid API key: abcd1234', 'abcd1234'],
    ['Incorrect key=zzz999', 'zzz999'],
    ['Cookie: a=1; sid=deadbeef', 'deadbeef'],
    ['password=ab,cdEF;gh', 'cdEF'],
    ["cannot open C:\\Users\\O'Brien\\a.txt", 'Brien'],
    ['cannot open C:\\Users\\Jane Doe', 'Doe'],
    ['cannot open /c/Users/someone/a.txt', 'someone'],
  ];
  for (const [line, secret] of samples) {
    const text = safeErrorText(new Error(line));
    assert.ok(!text.includes(secret), `${line} -> ${text}`);
  }
});

test('ordinary messages keep their words', () => {
  for (const line of ['The token expired', 'Unrecognized key "modle"', 'max_tokens: 4096 is too large']) {
    assert.equal(safeErrorText(new Error(line)), line);
  }
});

test('quoted, spaced and less common secret shapes are removed whole', () => {
  const samples: [string, string][] = [
    ['run --password "two words" failed', 'words'],
    ["run --token='alpha beta' failed", 'beta'],
    ['run --password = plainvalue failed', 'plainvalue'],
    ['SECRET_KEY=abcdefgh', 'abcdefgh'],
    ['TOKEN_VALUE=abcdefgh', 'abcdefgh'],
    ['private_key: abcdefgh', 'abcdefgh'],
    ['redis://:letmein@127.0.0.1', 'letmein'],
    ['fetch https://sometoken@host/x', 'sometoken'],
    ['Authorization: AWS4-HMAC-SHA256 Credential=AB/1, Signature=deadbeef', 'deadbeef'],
    ['GET https://host/x?sig=abcdef&y=1', 'abcdef'],
    ['curl -u someone:letmein https://host', 'letmein'],
    ['{"password":abc123,"x":1}', 'abc123'],
  ];
  for (const [line, secret] of samples) {
    for (const text of [redactSecrets(line), safeErrorText(new Error(line))]) {
      assert.ok(!text.includes(secret), `${line} -> ${text}`);
    }
  }
});

test('a compact JSON error keeps its message', () => {
  const lines = [
    '{"error":{"type":"rate_limit","input_tokens":1200,"message":"slow_down"}}',
    '{"max_tokens":4096,"x":1}',
    '{"token":null,"reason":"expired","status":401}',
  ];
  for (const line of lines) assert.equal(redactSecrets(line), line);
  assert.equal(redactSecrets('{"api_key":12ab,"message":"no"}'), '{"api_key":[redacted],"message":"no"}');
});

test('a very long error is handled quickly', () => {
  const start = Date.now();
  safeErrorText(new Error(`x ${'A'.repeat(200_000)}`));
  redactSecrets('A'.repeat(200_000));
  assert.ok(Date.now() - start < 1500, `${Date.now() - start} ms`);
});

test('a provider error in the transcript does not show a credential', () => {
  const item = fromMessage({
    type: 'assistant',
    id: 'a1',
    agent: 'plan',
    model: QWEN,
    time: { created: 1, completed: 2 },
    content: [],
    error: { message: 'Request failed with Authorization: Bearer abc.def and password=hunter2\nsee the log' },
  } as never) as { error: string };
  assert.ok(!item.error.includes('abc.def') && !item.error.includes('hunter2'), item.error);
  assert.match(item.error, /see the log/, 'the rest of the error is kept');
});

// --- reverts --------------------------------------------------------------------------

test('a revert reported while the chat is being read is not cleared by the older answer', async () => {
  const { hub, chat, client, calls } = await readyHub();
  await chat.open('ses_1');
  const get = client.session.get;
  client.session.get = async (input: unknown) => {
    const older = await get(input);
    chat.onEvent('session.revert.staged', { sessionID: 'ses_1', revert });
    return older;
  };
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.equal(chat.state().blocked?.kind, 'revert');
  hub.dispose();
});

test('a revert staged while the model is being switched stops the send', async () => {
  const { hub, chat, client, calls } = await readyHub({}, ['opencode/mimo']);
  await chat.open('ses_1');
  await chat.pickModel();
  client.session.switchModel = async () => chat.onEvent('session.revert.staged', { sessionID: 'ses_1', revert });
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  hub.dispose();
});

test('a new chat that turns out to carry a revert is not sent to', async () => {
  const { hub, chat, client, calls } = await readyHub();
  client.session.create = async () => ({ id: 'ses_1', model: QWEN, agent: 'plan', revert, location: { directory: '/work' } });
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.equal(chat.state().blocked?.kind, 'revert');
  hub.dispose();
});

// --- truthful state -------------------------------------------------------------------

test('the running agent is shown while a response runs', async () => {
  const { hub, chat, client } = await readyHub();
  client.session.active = async () => ({ ses_1: {} });
  await chat.open('ses_1');
  assert.equal(chat.state().selection.agent, 'plan');
  chat.onEvent('session.step.started', { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'free', model: QWEN });
  assert.equal(chat.state().selection.agent, 'free');
  hub.dispose();
});

test('a model list that could not be refreshed is marked stale and stops authorising sends', async (t) => {
  const { hub, chat, client, calls } = await readyHub();
  // A failed load keeps a retry timer running until the hub is disposed.
  t.after(() => hub.dispose());
  await chat.open('ses_1');
  client.model.list = async () => {
    throw new Error('provider down');
  };
  await assert.rejects(hub.loadCatalog());
  assert.match(warnings(chat), /out of date/);
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  hub.dispose();
});

test('a picked agent that disappears blocks the send instead of using another', async () => {
  const { hub, chat, calls, posted } = await readyHub({}, ['free']);
  const tab = hub.createChat((message) => posted.push(message));
  await tab.pickAgent();
  hub.catalog = { ...hub.catalog!, agents: hub.catalog!.agents.filter((agent) => agent.id !== 'free') };
  await tab.send('hello');
  assert.equal(named(calls, 'session.create').length, 0);
  assert.match(errors(posted).join(' '), /Agent free is not available/);
  hub.dispose();
});

// --- recovery -------------------------------------------------------------------------

test('chats and pending requests come back when the running set cannot be read', async () => {
  const request = { id: 'per_1', sessionID: 'ses_1', action: 'bash', resources: ['ls'] };
  const { hub, chat, posted } = await readyHub();
  await chat.open('ses_1');
  const next = fakeClient({ permissions: [request] });
  next.client.session.active = async () => {
    throw new Error('busy');
  };
  hub.onStatus('connecting');
  hub.onStatus('ready', TESTED_OPENCODE);
  await hub.onReady(next.client);
  assert.equal(named(next.calls, 'message.list').length, 1, 'the transcript was read');
  assert.equal(chat.state().permissions.length, 1);
  assert.equal(chat.state().blocked, undefined);
  assert.match(warnings(chat), /Could not tell whether a response is running/);
  assert.ok(!errors(posted).some((text) => /open the chat/.test(text)), errors(posted).join(' '));
  hub.dispose();
});

test('a turn that could not be seen is found before anything is switched or sent', async () => {
  const { hub, client, calls, posted } = await readyHub({}, ['opencode/mimo']);
  const chat = hub.createChat((message) => posted.push(message));
  const active = client.session.active;
  client.session.active = async () => {
    throw new Error('busy');
  };
  await chat.open('ses_1');
  await chat.pickModel();
  client.session.active = async () => ({ ses_1: {} });
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.equal(named(calls, 'session.switchModel').length, 0);
  assert.equal(chat.state().busy, true);
  client.session.active = async () => {
    throw new Error('busy');
  };
  const idle = hub.createChat(() => {});
  await idle.open('ses_1');
  await idle.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0, 'not knowing is not idle');
  client.session.active = active;
  await idle.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 1);
  hub.dispose();
});

test('a turn that ends while the running set is being read is not marked running again', async () => {
  const { hub, chat } = await readyHub();
  await chat.open('ses_1');
  const next = fakeClient();
  next.client.session.active = async () => {
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    return { ses_1: {} };
  };
  hub.onStatus('connecting');
  hub.onStatus('ready', TESTED_OPENCODE);
  await hub.onReady(next.client);
  await settle();
  assert.equal(chat.state().busy, false);
  hub.dispose();
});

test('every read and change sent to OpenCode carries a deadline', async () => {
  const request = { id: 'per_1', sessionID: 'ses_1', action: 'bash', resources: ['ls'] };
  const form = { id: 'frm_1', sessionID: 'ses_1', title: 'Pick', fields: [{ key: 'a', type: 'boolean' }] };
  const { hub, client, ui } = await readyHub({ permissions: [request], forms: [form] }, ['opencode/mimo', 'free']);
  client.session.inbox.cancel = async () => {};
  client.session.update = async () => {};
  client.session.remove = async () => {};
  const missing = new Set<string>();
  const seen = new Set<string>();
  const watch = (target: Record<string, any>, prefix: string) => {
    for (const [key, value] of Object.entries(target)) {
      if (typeof value !== 'function') watch(value, `${prefix}${key}.`);
      else {
        target[key] = async (...args: any[]) => {
          const name = `${prefix}${key}`;
          seen.add(name);
          // The options come last, after the input when there is one.
          if (!args.at(-1)?.signal) missing.add(name);
          return value(...args);
        };
      }
    }
  };
  watch(client, '');
  const chat = hub.createChat(() => {});
  await chat.send('hello');
  await chat.open('ses_1');
  await chat.pickModel();
  await chat.pickAgent();
  await chat.send('again');
  await chat.stop();
  chat.onEvent('session.inbox.enqueued', {
    sessionID: 'ses_1',
    inboxID: 'msg_q',
    item: { type: 'user', payload: { text: 'later' }, delivery: 'queue' },
  });
  await chat.handle({ type: 'removeQueued', id: 'msg_q' });
  await chat.handle({ type: 'permissionReply', requestID: 'per_1', decision: 'once' });
  await chat.handle({ type: 'formReply', formID: 'frm_1', answer: { a: true } });
  await chat.handle({ type: 'formCancel', formID: 'frm_1' });
  await hub.loadCatalog();
  await hub.sessions();
  ui.input = async () => 'New title';
  await hub.renameSession('ses_1', 'Chat');
  await hub.deleteSession('ses_1', 'Chat');
  assert.deepEqual([...missing], []);
  for (const name of ['session.switchModel', 'session.switchAgent', 'session.inbox.cancel', 'session.form.reply', 'session.form.cancel', 'permission.reply', 'session.remove', 'model.list']) {
    assert.ok(seen.has(name), `${name} was not exercised`);
  }
  hub.dispose();
});

// --- queued messages and requests -----------------------------------------------------

test('permission tool source is projected without exposing source identifiers', async () => {
  const { hub, client } = await readyHub();
  client.permission.request.list = async () => ({ data: [{ id: 'per_1', sessionID: 'ses_1', action: 'edit', resources: ['one', 'two'], source: { type: 'tool', id: 'private-call', messageID: 'private-message' } }] });
  await hub.refreshRequests();
  assert.equal(hub.permissions[0].toolSource, true);
  assert.equal(JSON.stringify(hub.permissions).includes('private-call'), false);
  assert.equal(JSON.stringify(hub.permissions).includes('private-message'), false);
  hub.dispose();
});

test('a stopped run takes its unanswered request off the screen', async () => {
  const { hub, client } = await readyHub();
  let pending = [{ id: 'per_1', sessionID: 'ses_1', action: 'shell', resources: [] }];
  client.permission.request.list = async () => ({ data: pending });
  await hub.refreshRequests();
  assert.equal(hub.permissions.length, 1);
  pending = [];
  hub.onEvent({ type: 'session.execution.interrupted', data: { sessionID: 'ses_1' } } as any);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(hub.permissions.length, 0);
  hub.dispose();
});

test('a queued message is only removed once OpenCode no longer lists it', async () => {
  const { hub, chat, client } = await readyHub();
  await chat.open('ses_1');
  const cancelled: string[] = [];
  client.session.inbox.cancel = async (input: { inboxID: string }) => void cancelled.push(input.inboxID);
  await chat.handle({ type: 'removeQueued', id: 'msg_unknown' });
  assert.deepEqual(cancelled, [], 'an id this tab does not list is not passed on');
  chat.onEvent('session.inbox.enqueued', {
    sessionID: 'ses_1',
    inboxID: 'msg_q',
    item: { type: 'user', payload: { text: 'later' }, delivery: 'queue' },
  });
  // Delivered before the cancel arrived, so the chat now has it as a message.
  client.message.list = async () => ({ data: [{ type: 'user', id: 'msg_q', text: 'later', time: { created: 1 } }], cursor: {} });
  await chat.handle({ type: 'removeQueued', id: 'msg_q' });
  assert.deepEqual(cancelled, ['msg_q']);
  assert.equal(chat.state().queued.length, 0);
  const items = (chat as unknown as { transcript: { list(): { id: string }[] } }).transcript.list();
  assert.ok(items.some((item) => item.id === 'msg_q'), 'the delivered message is shown');
  hub.dispose();
});

test('"Always allow" needs a known scope and a confirmation', async () => {
  const bare = { id: 'per_1', sessionID: 'ses_1', action: 'bash', resources: ['ls'] };
  const scoped = { id: 'per_2', sessionID: 'ses_1', action: 'bash', resources: ['ls'], save: ['ls *'] };
  const { hub, calls, ui, posted } = await readyHub({ permissions: [bare, scoped] });
  const chat = hub.createChat((message) => posted.push(message));
  await chat.open('ses_1');
  const asked: string[] = [];
  let agree = false;
  ui.confirm = async (message) => {
    asked.push(message);
    return agree;
  };
  const refusedFor = () => posted.filter((message: any) => message.type === 'error').map((message: any) => message.requestID);
  await chat.handle({ type: 'permissionReply', requestID: 'per_1', decision: 'always' });
  assert.equal(asked.length, 0);
  assert.match(errors(posted).join(' '), /did not say what/);
  assert.deepEqual(refusedFor(), ['per_1']);
  await chat.handle({ type: 'permissionReply', requestID: 'per_2', decision: 'always' });
  assert.match(asked[0], /ls \*/);
  assert.equal(named(calls, 'permission.reply').length, 0);
  assert.deepEqual(refusedFor(), ['per_1'], 'backing out of the confirmation is not an error');
  assert.deepEqual(
    posted.filter((message: any) => message.type === 'unanswered').map((message: any) => message.requestID),
    ['per_2'],
    'declining re-enables the card',
  );
  agree = true;
  await chat.handle({ type: 'permissionReply', requestID: 'per_2', decision: 'always' });
  assert.equal(named(calls, 'permission.reply').length, 1);
  hub.dispose();
});

test('the host checks an answer against the question before sending it', async () => {
  const fields = [
    { key: 'colour', type: 'string' as const, required: true, options: [{ value: 'red', label: 'Red' }] },
    { key: 'why', type: 'string' as const, when: [{ key: 'colour', op: 'eq' as const, value: 'blue' }] },
  ];
  assert.equal(answerError(fields, { colour: 'red' }), undefined);
  assert.match(answerError(fields, {}) ?? '', /required/i);
  assert.match(answerError(fields, { colour: 'green' }) ?? '', /listed/);
  assert.match(answerError(fields, { colour: 'red', why: 'x' }) ?? '', /does not match/);
  const form = { id: 'frm_1', sessionID: 'ses_1', title: 'Pick', fields };
  const { hub, chat, calls, posted } = await readyHub({ forms: [form] });
  const tab = hub.createChat((message) => posted.push(message));
  await tab.open('ses_1');
  await tab.handle({ type: 'formReply', formID: 'frm_1', answer: { colour: 'green' } });
  assert.equal(named(calls, 'session.form.reply').length, 0);
  assert.ok(posted.some((message: any) => message.type === 'error' && message.requestID === 'frm_1'));
  chat.dispose();
  hub.dispose();
});

// --- found in the installed extension -------------------------------------------------

test('a chat that moved to another folder refreshes the list', async () => {
  const { hub } = await readyHub();
  await settle(400);
  let refreshes = 0;
  hub.onDidChangeSessions(() => refreshes++);
  hub.onEvent({ type: 'session.moved', data: { sessionID: 'ses_elsewhere' } });
  await settle(400);
  assert.equal(refreshes, 1);
  hub.dispose();
});

// --- found by review of the repairs ---------------------------------------------------

test('a turn that starts while the chat is being checked is not switched', async () => {
  const { hub, client, calls, posted } = await readyHub({}, ['opencode/mimo']);
  const chat = hub.createChat((message) => posted.push(message));
  await chat.open('ses_1');
  await chat.pickModel();
  const get = client.session.get;
  client.session.get = async (input: unknown) => {
    chat.onEvent('session.execution.started', { sessionID: 'ses_1' });
    return get(input);
  };
  await chat.send('hello');
  assert.equal(named(calls, 'session.switchModel').length, 0);
  assert.equal(named(calls, 'session.prompt').length, 0);
  hub.dispose();
});

test('a turn that ends while the chat is being checked does not leave it marked running', async () => {
  const { hub, chat, client, calls } = await readyHub();
  await chat.open('ses_1');
  // Once: the event reloads the chat, which asks again.
  let ended = false;
  client.session.active = async () => {
    if (ended) return {};
    ended = true;
    chat.onEvent('session.execution.succeeded', { sessionID: 'ses_1' });
    return { ses_1: {} };
  };
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 1);
  hub.dispose();
});

test('a new chat does not inherit doubt about the last one', async () => {
  const { hub, chat, client } = await readyHub();
  client.session.active = async () => {
    throw new Error('busy');
  };
  await chat.open('ses_1');
  assert.equal(chat.mayBeRunning, true);
  chat.reset();
  assert.equal(chat.mayBeRunning, false);
  assert.doesNotMatch(warnings(chat), /Could not tell/);
  hub.dispose();
});

test('runs that cannot be confirmed after a reconnect are not kept', async () => {
  const { hub } = await readyHub();
  hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'ses_old' } });
  const next = fakeClient();
  next.client.session.active = async () => {
    throw new Error('busy');
  };
  hub.onStatus('connecting');
  hub.onStatus('ready', TESTED_OPENCODE);
  await hub.onReady(next.client);
  assert.equal(hub.active.has('ses_old'), false);
  hub.dispose();
});

test('a delete that got no answer is worded as uncertain and is still treated as ours', async () => {
  const { hub, client, ui } = await readyHub();
  const notices: string[] = [];
  ui.notify = (message) => void notices.push(message);
  client.session.remove = async () => {
    throw new Error('Transport: The operation was aborted due to timeout');
  };
  assert.equal(await hub.deleteSession('ses_1', 'Chat'), false);
  assert.match(notices.join(' '), /may or may not/);
  assert.ok(hub.deleting.has('ses_1'));
  client.session.remove = async () => {
    throw Object.assign(new Error('no'), { _tag: 'SessionNotFoundError' });
  };
  assert.equal(await hub.deleteSession('ses_2', 'Chat'), false);
  assert.equal(hub.deleting.has('ses_2'), false);
  hub.dispose();
});

test('a reply that got no answer is not reported as unsent', async () => {
  const request = { id: 'per_1', sessionID: 'ses_1', action: 'bash', resources: ['ls'] };
  const { hub, client, posted } = await readyHub({ permissions: [request] });
  const chat = hub.createChat((message) => posted.push(message));
  await chat.open('ses_1');
  client.permission.reply = async () => {
    throw new Error('Transport: fetch failed');
  };
  await chat.handle({ type: 'permissionReply', requestID: 'per_1', decision: 'once' });
  assert.match(errors(posted).join(' '), /may or may not have arrived/);
  hub.dispose();
});

test('a remembered agent that is gone is named', async () => {
  const { hub, store } = await readyHub();
  store.set('lastAgent', 'removed');
  assert.match(warnings(hub.createChat(() => {})), /last agent removed is not available/);
  hub.dispose();
});

test('an unfinished folder is read again, but not for ever', async (t) => {
  const { hub, client } = await readyHub();
  let reads = 0;
  client.plugin.list = async () => ({ data: [] });
  const models = client.model.list;
  client.model.list = async (input: unknown) => {
    reads++;
    return models(input);
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  void hub.loadCatalog();
  // Each step lets the pending promises run before the clock moves again.
  for (let step = 0; step < 1500; step++) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(500);
  }
  assert.equal(reads, 4, 'the first read and three more');
  assert.equal(hub.catalogUnsettled, true);
  hub.dispose();
});

// --- switching the model and a turn that starts elsewhere -----------------------------

/** An open chat on `plan`/Qwen with a different model picked, so a send has something to switch. */
async function readyToSwitch(picks = ['opencode/mimo']) {
  const ready = await readyHub({}, picks);
  const posted: unknown[] = [];
  const chat = ready.hub.createChat((message) => posted.push(message));
  await chat.open('ses_1');
  return { ...ready, chat, posted };
}

test('a turn found running after one ended during the check is not switched', async () => {
  const { hub, chat, client, calls } = await readyToSwitch();
  await chat.pickModel();
  client.session.active = async () => {
    // The turn that was running ends; the next queued one is already running when OpenCode answers.
    chat.onEvent('session.execution.succeeded', { sessionID: 'ses_1' });
    client.session.active = async () => ({ ses_1: {} });
    return { ses_1: {} };
  };
  await chat.send('hello');
  assert.equal(named(calls, 'session.switchModel').length, 0);
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.equal(chat.state().busy, true);
  hub.dispose();
});

test('a chat whose turns keep changing while it is checked is left alone', async () => {
  const { hub, chat, client, calls, posted } = await readyToSwitch();
  await chat.pickModel();
  // The reload an ended turn starts would ask again, for ever.
  chat.open = async () => {};
  client.session.active = async () => {
    chat.onEvent('session.execution.succeeded', { sessionID: 'ses_1' });
    return {};
  };
  await chat.send('hello');
  assert.equal(named(calls, 'session.switchModel').length, 0);
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.match(errors(posted).join(' '), /while it was being checked/);
  hub.dispose();
});

test('a turn that starts while the agent is being switched stops the model switch', async () => {
  const { hub, chat, client, calls, posted } = await readyToSwitch(['free', 'opencode/mimo']);
  await chat.pickAgent();
  await chat.pickModel();
  client.session.switchAgent = async () => chat.onEvent('session.execution.started', { sessionID: 'ses_1' });
  await chat.send('hello');
  assert.equal(named(calls, 'session.switchModel').length, 0);
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.match(errors(posted).join(' '), /may use the new choice/);
  hub.dispose();
});

test('a turn that starts while the model is being switched is disclosed and nothing is sent', async () => {
  const { hub, chat, client, calls, posted } = await readyToSwitch();
  await chat.pickModel();
  client.session.switchModel = async () => chat.onEvent('session.execution.started', { sessionID: 'ses_1' });
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.match(errors(posted).join(' '), /may use the new choice/);
  hub.dispose();
});

test('a send that fails does not make a running chat look idle', async () => {
  const { hub, chat, client, posted } = await readyToSwitch();
  client.session.get = async () => {
    chat.onEvent('session.execution.started', { sessionID: 'ses_1' });
    throw new Error('timeout');
  };
  await chat.send('hello');
  assert.match(errors(posted).join(' '), /not sent/);
  assert.equal(chat.state().busy, true);
  hub.dispose();
});

test('a refused message does not make a chat idle once a turn has been reported', async () => {
  const { hub, chat, client } = await readyToSwitch();
  client.session.prompt = async () => {
    chat.onEvent('session.execution.started', { sessionID: 'ses_1' });
    throw Object.assign(new Error('rejected'), { _tag: 'InvalidRequestError' });
  };
  await chat.send('hello');
  assert.equal(chat.state().busy, true);
  hub.dispose();
});

test('an older read does not overwrite a newer change of model', async () => {
  const { hub, chat, client, calls, posted } = await readyToSwitch();
  const get = client.session.get;
  client.session.get = async (input: unknown) => {
    const older = await get(input);
    chat.onEvent('session.model.selected', { sessionID: 'ses_1', model: { providerID: 'opencode', id: 'mimo' } });
    return older;
  };
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.match(errors(posted).join(' '), /changed in another client/);
  hub.dispose();
});

test('a switch already made is disclosed when the next one fails during a response', async () => {
  const { hub, chat, client, calls, posted } = await readyToSwitch(['free', 'opencode/mimo']);
  await chat.pickAgent();
  await chat.pickModel();
  client.session.switchModel = async () => {
    chat.onEvent('session.execution.started', { sessionID: 'ses_1' });
    throw new Error('timeout');
  };
  client.session.switchAgent = async () => {};
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.match(errors(posted).join(' '), /may use the new choice/);
  hub.dispose();
});

test('a model changed elsewhere during the switch is not overwritten and nothing is sent', async () => {
  const { hub, chat, client, calls, posted } = await readyToSwitch();
  await chat.pickModel();
  client.session.switchModel = async () =>
    chat.onEvent('session.model.selected', { sessionID: 'ses_1', model: { providerID: 'lmstudio', id: 'other' } });
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.match(errors(posted).join(' '), /changed in another client/);
  hub.dispose();
});

test('a create that finds an earlier, running chat does not switch it', async () => {
  const { hub, chat, client, calls } = await readyHub();
  client.session.create = async () => ({ id: 'ses_1', model: { providerID: 'opencode', id: 'mimo' }, agent: 'plan', location: { directory: '/work' } });
  client.session.active = async () => ({ ses_1: {} });
  await chat.send('hello');
  assert.equal(named(calls, 'session.switchModel').length, 0);
  assert.equal(named(calls, 'session.prompt').length, 0);
  hub.dispose();
});

test('an unconfirmed message is not resent into a response that an event reported', async () => {
  const { hub, chat, client, calls, posted } = await readyToSwitch();
  const prompt = client.session.prompt;
  client.session.prompt = async () => {
    throw new Error('fetch failed');
  };
  await chat.send('hello');
  await chat.checkSubmission();
  client.session.prompt = prompt;
  client.session.active = async () => {
    chat.onEvent('session.execution.started', { sessionID: 'ses_1' });
    return {};
  };
  await chat.resendSubmission();
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.match(errors(posted).join(' '), /response is running/);
  hub.dispose();
});

test('the echo of our own agent change does not stop the model change that follows', async () => {
  const { hub, chat, client, calls } = await readyToSwitch(['free', 'opencode/mimo']);
  await chat.pickAgent();
  await chat.pickModel();
  client.session.switchAgent = async () => {};
  client.session.switchModel = async () => chat.onEvent('session.agent.selected', { sessionID: 'ses_1', agent: 'free' });
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 1);
  hub.dispose();
});

test('a response that nothing has reported since does not stop a resend', async () => {
  const { hub, chat, client, calls } = await readyToSwitch();
  const prompt = client.session.prompt;
  const active = client.session.active;
  client.session.prompt = async () => {
    client.session.active = async () => {
      throw new Error('fetch failed');
    };
    throw new Error('fetch failed');
  };
  await chat.send('hello');
  client.session.prompt = prompt;
  client.session.active = active;
  await chat.checkSubmission();
  await chat.resendSubmission();
  assert.equal(named(calls, 'session.prompt').length, 1);
  hub.dispose();
});

test('a model picked through the provider filter is exactly the one submitted', async () => {
  const { hub, chat, calls } = await readyHub({}, ['provider', 'provider:opencode', 'opencode/mimo']);
  await chat.pickModel();
  await chat.send('hello');
  assert.deepEqual(named(calls, 'session.create')[0].model, { providerID: 'opencode', id: 'mimo' });
  assert.equal(chat.state().selection.source, 'running');
  hub.dispose();
});

test('compaction is shown inline while it runs, and only a failure is reported', async () => {
  const { hub, chat, posted } = await readyHub();
  await chat.open('ses_1');
  chat.onEvent('session.compaction.started', { sessionID: 'ses_1' });
  assert.equal(chat.state().compacting, true);
  chat.onEvent('session.compaction.ended', { sessionID: 'ses_1' });
  assert.equal(chat.state().compacting, false);
  assert.equal(errors(posted).length, 0);
  chat.onEvent('session.compaction.started', { sessionID: 'ses_1' });
  chat.onEvent('session.compaction.failed', { sessionID: 'ses_1', error: { message: 'no room' } });
  assert.equal(chat.state().compacting, false);
  assert.match(errors(posted).join(' '), /no room/);
  hub.dispose();
});

test('a bulk archive says which chats did not go through, and can be cancelled', async () => {
  const { hub, client } = await readyHub();
  client.session.update = async ({ sessionID }: any) => {
    if (sessionID === 'ses_2') throw new Error('no');
  };
  assert.deepEqual(await hub.archiveMany(['ses_1', 'ses_2', 'ses_3'], true), { done: ['ses_1', 'ses_3'], failed: ['ses_2'], skipped: [] });
  assert.deepEqual(await hub.archiveMany(['ses_1', 'ses_3'], true, (count) => count < 1), { done: ['ses_1'], failed: [], skipped: [], stopped: 'cancelled' });
  hub.dispose();
});

test('an agent chosen from the combined picker is the one the message runs on', async () => {
  const { hub, chat, calls } = await readyHub({}, ['\u0000agent:build']);
  hub.catalog!.agents.push({ id: 'build', name: 'build', mode: 'primary', hidden: false });
  await chat.pickModel();
  await chat.send('hello');
  assert.equal(named(calls, 'session.create')[0].agent, 'build');
  hub.dispose();
});

test('the creation of a chat is reported once, and not for a tab that started over', async () => {
  const { hub, chat } = await readyHub();
  const made: string[] = [];
  chat.onCreated = (id) => made.push(id);
  chat.reset();
  await chat.send('hello');
  assert.equal(made.length, 0);
  const second = hub.createChat(() => {});
  second.onCreated = (id) => made.push(id);
  await second.send('hello');
  assert.deepEqual(made, ['ses_1']);
  hub.dispose();
});

test('a compacted context reaches the view as compacted, not as empty', async () => {
  const { hub, chat, client } = await readyHub();
  client.experimental = { session: { contextUsage: async () => ({ compacted: true, window: { measured: 0, limit: 32000 } }) } };
  await chat.open('ses_1');
  await settle();
  assert.equal(chat.state().context?.compacted, true);
  hub.dispose();
});

test('reading the chat again clears a compaction whose end was missed', async () => {
  const { hub, chat } = await readyHub();
  await chat.open('ses_1');
  chat.onEvent('session.compaction.started', { sessionID: 'ses_1' });
  await chat.open('ses_1');
  assert.equal(chat.state().compacting, false);
  hub.dispose();
});

test('compaction progress brings the indicator back once and posts no state after that', async () => {
  const { hub, chat, posted } = await readyHub();
  await chat.open('ses_1');
  const before = posted.length;
  chat.onEvent('session.compaction.delta', { sessionID: 'ses_1' });
  assert.equal(chat.state().compacting, true);
  const afterFirst = posted.length;
  assert.ok(afterFirst > before);
  chat.onEvent('session.compaction.delta', { sessionID: 'ses_1' });
  assert.equal(posted.length, afterFirst);
  hub.dispose();
});

test('a bulk archive leaves chats in use alone and says when it stopped for a lost connection', async () => {
  const { hub, client } = await readyHub();
  hub.parents.set('child', 'ses_2');
  hub.active.add('child');
  client.session.update = async () => {};
  assert.deepEqual(await hub.archiveMany(['ses_1', 'ses_2'], true), { done: ['ses_1'], failed: [], skipped: ['ses_2'] });
  hub.onStatus('error', 'gone');
  const undone = await hub.archiveMany(['ses_1'], false);
  assert.deepEqual(undone, { done: [], failed: [], skipped: [], stopped: 'disconnected' });
  assert.match(archiveReport('Restored', 1, undone), /0 of 1 chats\. Stopped because OpenCode is disconnected/);
  hub.dispose();
});

const listedSession = (id: string) => ({ id, title: id, time: { updated: 1 }, location: { directory: '/work' } });

test('a chat whose background subagent is running is not offered as idle', async () => {
  const { hub, client } = await readyHub();
  client.session.list = async () => ({ data: [listedSession('ses_1')], cursor: {} });
  client.session.active = async () => ({ ses_child: {} });
  client.session.get = async ({ sessionID }: any) => ({ id: sessionID, parentID: sessionID === 'ses_child' ? 'ses_1' : undefined });
  assert.equal((await hub.allSessions())[0].busy, true);
  hub.dispose();
});

test('the picker lists models first, keeps a lone agent, and says why a dropped favorite cannot be picked', async () => {
  const { hub, chat, ui, posted } = await readyHub();
  ui.set('favorites', ['gone/model']);
  let seen: PickRequest | undefined;
  let listed: PickItem[] = [];
  ui.pick = async (request) => {
    seen = request;
    listed = await request.items();
    return 'gone/model';
  };
  await chat.pickModel();
  assert.ok(listed.find((item) => !item.separator)?.id.includes('/'));
  assert.ok(listed.some((item) => item.id === '\u0000agent:plan'));
  assert.deepEqual(seen?.buttons?.map((button) => button.id), ['provider', 'agent']);
  assert.match(errors(posted).join(' '), /gone\/model is not offered/);
  hub.dispose();
});
