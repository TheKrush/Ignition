import assert from 'node:assert/strict';
import { test } from 'node:test';
import { presentTurns, withoutPendingFailure } from '../core/presentation';
import { RECOVERY_CONTINUATION_DESCRIPTION } from '../core/congestion';
import { Transcript, type AssistantItem, type Item, type NoticeItem } from '../core/transcript';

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

test('failures that recovery got past fold into one line, and the latest failure stays in full', () => {
  const congested = { error: { message: 'congested' } };
  const failed = (id: string) => ({ type: 'idle', id, outcome: 'failed', ...congested });
  const again = (id: string) => ({ type: 'synthetic', id, description: RECOVERY_CONTINUATION_DESCRIPTION });
  const attempts = [reply('a1', congested), failed('f1'), again('s1'), reply('a2', congested), failed('f2'), again('s2'), reply('a3', congested), failed('f3')];
  const items = presentTurns(read(attempts));
  assert.deepEqual(items.map((item) => item.id), ['s1', 'a3']);
  assert.deepEqual((items[0] as NoticeItem).recovered, { times: 2, errors: ['congested', 'congested'] });
  assert.equal((items[1] as AssistantItem).error, 'congested');

  // What an attempt did write stays, between two separate lines.
  const wrote = { ...congested, content: [{ type: 'text', text: 'half' }] };
  const kept = presentTurns(read([reply('a1', congested), again('s1'), reply('a2', wrote), again('s2'), reply('a3', { content: wrote.content })]));
  assert.deepEqual(kept.map((item) => item.id), ['s1', 'a2', 's2', 'a3']);
  assert.equal((kept[1] as AssistantItem).error, undefined);
  assert.deepEqual((kept[2] as NoticeItem).recovered, { times: 1, errors: ['congested'] });

  // A continuation that was stopped, or has produced nothing yet, leaves the failure on screen.
  const stopped = [reply('a1', congested), failed('f1'), again('s1')];
  assert.deepEqual(presentTurns(read(stopped)).map((item) => item.id), ['a1', 's1']);
  assert.deepEqual(presentTurns(read([...stopped, { type: 'idle', id: 'i', outcome: 'interrupted' }])).map((item) => item.id), ['a1', 's1', 'i']);
  assert.deepEqual(presentTurns(read([...stopped, reply('a2'), { type: 'idle', id: 'i', outcome: 'interrupted' }])).map((item) => item.id), ['a1', 's1', 'a2', 'i']);

  // Other lines OpenCode adds fold nothing.
  assert.deepEqual(shown([reply('a', congested), { type: 'synthetic', id: 's', description: 'Subagent finished' }]), ['congested', 'Subagent finished']);
});

test('while recovery is trying, its failure is a reason and not a result', () => {
  const E = { error: { message: 'overloaded' } };
  const on = { type: 'synthetic', id: 'c', description: RECOVERY_CONTINUATION_DESCRIPTION };
  const view = (messages: object[]) => {
    const { items, reason } = withoutPendingFailure(presentTurns(read(messages)));
    return [items.map((item) => item.id), reason];
  };
  const user = { type: 'user', id: 'u', text: 'hi' };
  assert.deepEqual(view([user, reply('a', E)]), [['u'], 'overloaded']);
  assert.deepEqual(view([user, reply('a', E), on]), [['u'], 'overloaded']);
  // A step that has begun without output is still part of trying.
  assert.deepEqual(view([user, reply('a', E), on, reply('b', { time: {} })]), [['u'], 'overloaded']);
  assert.deepEqual(view([user, reply('a', { ...E, content: [{ type: 'text', text: 'partial' }] }), on]), [['u', 'a'], 'overloaded']);
  assert.deepEqual(view([user, reply('a'), { type: 'idle', id: 'i', outcome: 'failed', ...E }]), [['u', 'a'], 'overloaded']);
  // Once the turn is going again nothing is held back, and an earlier turn's failure always stays.
  const going = [user, reply('a', E), on, reply('b', { content: [{ type: 'text', text: 'on' }] })];
  assert.deepEqual(view(going), [presentTurns(read(going)).map((item) => item.id), undefined]);
  assert.deepEqual(view([reply('a', E), user]), [['a', 'u'], undefined]);
});
