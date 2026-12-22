import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasReplyText, presentTurns } from '../core/presentation';
import { Transcript, type Item } from '../core/transcript';

const model = { providerID: 'p', id: 'm' };
const reply = (id: string, extra: object = {}) => ({ type: 'assistant', id, agent: 'build', model, content: [], time: { completed: 1 }, ...extra });

function read(messages: object[]): Item[] {
  const transcript = new Transcript();
  transcript.reset(messages);
  return [...transcript.list()];
}

const shown = (messages: object[]) =>
  presentTurns(read(messages)).map((item) => (item.kind === 'notice' ? item.text : item.kind === 'assistant' ? (item.error ?? '') : item.text));

test('a failure the reply already shows is not repeated', () => {
  const failed = { type: 'idle', id: 'i', outcome: 'failed', error: { message: 'boom' } };
  assert.deepEqual(shown([reply('a', { error: { message: 'boom' } }), failed]), ['boom']);
  assert.deepEqual(shown([reply('a'), failed]), ['', 'boom']);
});

test('a stopped turn shows a plain notice and no error, and earlier errors stay', () => {
  const stopped = { type: 'idle', id: 'i', outcome: 'interrupted' };
  const cut = { error: { message: 'Step interrupted' } };
  assert.deepEqual(shown([reply('a', { error: { message: 'rate limited' } }), reply('b', cut), stopped]), [
    'rate limited',
    '',
    'Stopped.',
  ]);
  const declined = { content: [{ type: 'tool', id: 't', name: 'shell', state: { status: 'error', error: { message: 'The user declined this tool call' } } }] };
  assert.deepEqual(shown([reply('a', { ...declined, ...cut }), stopped]), ['', 'Tool declined · turn stopped.']);
});

test('a real error is never taken for the interruption, in this turn or a later one', () => {
  const stopped = { type: 'idle', id: 'i', outcome: 'interrupted' };
  const timeout = 'The operation was aborted due to timeout';
  assert.deepEqual(shown([reply('a', { error: { message: timeout } }), stopped]), [timeout, 'Stopped.']);
  const failed = (id: string) => ({ type: 'idle', id, outcome: 'failed', error: { message: 'boom' } });
  assert.deepEqual(shown([reply('a', { error: { message: 'boom' } }), failed('i1'), failed('i2')]), ['boom', 'boom']);
});

test('a reply without text offers nothing to copy', () => {
  const user = { type: 'user', id: 'u', text: 'hi' };
  assert.equal(hasReplyText(read([user, reply('a')]), 1), false);
  assert.equal(hasReplyText(read([user, reply('a', { content: [{ type: 'text', text: 'x' }] }), reply('b')]), 2), true);
});
