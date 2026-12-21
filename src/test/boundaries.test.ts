// Webview input, request replies, attachments and in-flight sends.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_TOTAL, MAX_DATA_URL } from '../core/protocol';
import { parseMessage } from '../host/validate';
import { readyHub } from './fakes';

const named = (calls: { method: string; input: any }[], method: string) =>
  calls.filter((call) => call.method === method).map((call) => call.input);
const errorsOf = (posted: any[]) => posted.filter((message) => message.type === 'error');
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('malformed webview messages are rejected and well-formed ones are copied', () => {
  for (const raw of [null, 'send', 42, [], {}, { type: 7 }, { type: 'nope' }, { type: 'send' }, { type: 'send', text: 5 }]) {
    assert.ok('error' in parseMessage(raw), JSON.stringify(raw));
  }
  assert.deepEqual(parseMessage({ type: 'send', text: 'hi', extra: 'x', __proto__: { y: 1 } }), {
    message: { type: 'send', text: 'hi' },
  });
  assert.ok('error' in parseMessage({ type: 'openLink', url: 'javascript:alert(1)' }));
  assert.ok('error' in parseMessage({ type: 'openLink', url: 'file:///c:/x' }));
  assert.ok('message' in parseMessage({ type: 'openLink', url: 'https://example.com/a' }));
  assert.ok('error' in parseMessage({ type: 'permissionReply', requestID: 'p', decision: 'maybe' }));
  assert.ok('error' in parseMessage({ type: 'removeAttachment', id: 'a'.repeat(500) }));
  assert.ok('error' in parseMessage({ type: 'attachData', name: 'x', dataUrl: 'http://x' }));
  assert.ok('error' in parseMessage({ type: 'attachData', name: 'x', dataUrl: `data:${'x'.repeat(MAX_DATA_URL)}` }));
  assert.ok('error' in parseMessage({ type: 'formReply', formID: 'f', answer: { a: { nested: 1 } } }));
  assert.ok('error' in parseMessage({ type: 'formReply', formID: 'f', answer: { a: [1] } }));
  assert.ok('error' in parseMessage({ type: 'formReply', formID: 'f', answer: { a: Infinity } }));
  assert.deepEqual(parseMessage({ type: 'formReply', formID: 'f', answer: { a: ['x'], b: 1, c: true, d: 's' } }), {
    message: { type: 'formReply', formID: 'f', answer: { a: ['x'], b: 1, c: true, d: 's' } },
  });
});

test('a reply goes to the session OpenCode listed the request under, not the one the webview names', async () => {
  const request = { id: 'per_1', sessionID: 'ses_1', action: 'bash', resources: ['ls'] };
  const { hub, chat, calls } = await readyHub({ permissions: [request] });
  await chat.open('ses_1');
  await chat.handle({ type: 'permissionReply', requestID: 'per_1', decision: 'once', sessionID: 'ses_other' });
  assert.deepEqual(named(calls, 'permission.reply'), [{ sessionID: 'ses_1', requestID: 'per_1', decision: 'once' }]);
  hub.dispose();
});

test('a failed reply names its request so only that card is re-enabled', async () => {
  const request = { id: 'per_1', sessionID: 'ses_1', action: 'bash', resources: ['ls'] };
  const { hub, chat, client, posted } = await readyHub({ permissions: [request] });
  await chat.open('ses_1');
  client.permission.reply = async () => {
    throw new Error('refused');
  };
  await chat.handle({ type: 'permissionReply', requestID: 'per_1', decision: 'once' });
  assert.equal(errorsOf(posted).at(-1).requestID, 'per_1');
  hub.dispose();
});

test('an over-long message comes back as a draft instead of being lost', async () => {
  const { hub, chat, posted, calls } = await readyHub();
  const text = 'x'.repeat(2_000_001);
  await chat.handle({ type: 'send', text });
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.ok(posted.some((message: any) => message.type === 'draft' && message.text === text));
  assert.ok(errorsOf(posted).length > 0);
  hub.dispose();
});

test('a refused answer names its question so the card can be used again', async () => {
  const { hub, chat, posted } = await readyHub();
  await chat.handle({ type: 'formReply', formID: 'frm_1', answer: { a: 'x'.repeat(2_000_001) } });
  assert.equal(errorsOf(posted).at(-1).requestID, 'frm_1');
  hub.dispose();
});

test('attachments are limited in count and in total size, and the rest is explained', async () => {
  const { hub, chat, posted } = await readyHub();
  chat.addAttachments(Array.from({ length: MAX_ATTACHMENTS + 3 }, (_, index) => ({ name: `f${index}`, uri: 'file:///x' })));
  assert.equal(chat.state().attachments.length, MAX_ATTACHMENTS);
  assert.match(errorsOf(posted).at(-1).text, /Not attached: f20, f21, f22/);
  const half = `data:${'x'.repeat(MAX_ATTACHMENT_TOTAL / 2 - 10)}`;
  const second = await readyHub();
  second.chat.addAttachments([
    { name: 'a', uri: half },
    { name: 'b', uri: half },
    { name: 'c', uri: half },
  ]);
  assert.deepEqual(second.chat.state().attachments.map((entry) => entry.name), ['a', 'b']);
  hub.dispose();
  second.hub.dispose();
});

test('an oversized file is refused without reading it', async () => {
  const { hub, chat, posted } = await readyHub();
  await chat.handle({ type: 'attachTooLarge', name: 'big.bin' });
  assert.match(errorsOf(posted).at(-1).text, /big\.bin is too large/);
  assert.equal(chat.state().attachments.length, 0);
  hub.dispose();
});

test('files added while a message is being sent are kept', async () => {
  const { hub, chat, client } = await readyHub();
  chat.addAttachments([{ name: 'first', uri: 'file:///first' }]);
  const prompt = client.session.prompt;
  client.session.prompt = async (input: unknown) => {
    chat.addAttachments([{ name: 'second', uri: 'file:///second' }]);
    return prompt(input);
  };
  await chat.send('hello');
  assert.deepEqual(chat.state().attachments.map((entry) => entry.name), ['second']);
  hub.dispose();
});

test('starting a new chat while a message is being created stops that message', async () => {
  const { hub, chat, client, calls, posted } = await readyHub();
  const create = client.session.create;
  client.session.create = async (input: unknown) => {
    const created = await create(input);
    await chat.handle({ type: 'startNewChat' });
    return created;
  };
  await chat.send('hello');
  await settle();
  assert.equal(named(calls, 'session.prompt').length, 0);
  assert.equal(chat.sessionID, undefined, 'the new empty chat was not bound to the old session');
  assert.ok(posted.some((message: any) => message.type === 'draft' && message.text === 'hello'));
  hub.dispose();
});

test('a chat moved to another folder while sending receives nothing more', async () => {
  const { hub, chat, client, calls } = await readyHub({}, ['opencode/mimo']);
  await chat.open('ses_1');
  await chat.pickModel();
  const switchModel = client.session.switchModel;
  client.session.switchModel = async (input: unknown) => {
    await switchModel(input);
    chat.onEvent('session.moved', { sessionID: 'ses_1', location: { directory: '/other' } });
    const get = client.session.get;
    client.session.get = async (value: unknown) => ({ ...(await get(value)), location: { directory: '/other' } });
    await settle();
  };
  await chat.send('hello');
  assert.equal(named(calls, 'session.prompt').length, 0);
  hub.dispose();
});
