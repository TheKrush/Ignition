import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markdownHtml } from '../webview/markdown';
import { activitySummary, responseBlocks, responseDuration, Transcript, type AssistantItem } from '../core/transcript';

const model = { providerID: 'p', id: 'm' };
const step = (id: string) => ({ assistantMessageID: id, agent: 'build', model });

test('streamed events build the same parts as stored messages', () => {
  const transcript = new Transcript();
  transcript.apply('session.step.started', step('a1'));
  transcript.apply('session.reasoning.started', { assistantMessageID: 'a1', ordinal: 0 });
  transcript.apply('session.reasoning.delta', { assistantMessageID: 'a1', ordinal: 0, delta: 'think' });
  transcript.apply('session.text.started', { assistantMessageID: 'a1', ordinal: 0 });
  transcript.apply('session.text.delta', { assistantMessageID: 'a1', ordinal: 0, delta: 'Hel' });
  transcript.apply('session.text.delta', { assistantMessageID: 'a1', ordinal: 0, delta: 'lo' });
  transcript.apply('session.tool.input.started', { assistantMessageID: 'a1', id: 't', name: 'read' });
  transcript.apply('session.tool.called', { assistantMessageID: 'a1', id: 't', input: { filePath: 'a.ts' } });
  transcript.apply('session.tool.success', {
    assistantMessageID: 'a1',
    id: 't',
    content: [{ type: 'text', text: 'ok' }],
  });
  transcript.apply('session.step.ended', { assistantMessageID: 'a1' });

  const live = transcript.list()[0];
  const stored = new Transcript();
  stored.reset([
    {
      type: 'assistant',
      id: 'a1',
      agent: 'build',
      model,
      time: { created: 1, completed: 2 },
      content: [
        { type: 'reasoning', text: 'think' },
        { type: 'text', text: 'Hello' },
        { type: 'tool', id: 't', name: 'read', state: { status: 'completed', input: { filePath: 'a.ts' }, content: [{ type: 'text', text: 'ok' }] } },
      ],
    },
  ]);
  // Times come only from what OpenCode stored.
  const { startedAt, endedAt, ...kept } = stored.list()[0] as AssistantItem;
  assert.deepEqual([startedAt, endedAt], [1, 2]);
  assert.deepEqual(JSON.parse(JSON.stringify(live)), JSON.parse(JSON.stringify(kept)));
});

test('copying a response joins the text of every step and skips reasoning and tools', () => {
  const transcript = new Transcript();
  const assistant = (id: string, content: object[]) => ({
    type: 'assistant',
    id,
    agent: 'build',
    model,
    time: { created: 1 },
    content,
  });
  transcript.reset([
    { type: 'user', id: 'u1', text: 'first' },
    assistant('old', [{ type: 'text', text: 'old answer' }]),
    { type: 'user', id: 'u2', text: 'second' },
    assistant('a1', [{ type: 'reasoning', text: 'secret' }, { type: 'text', text: '**one**' }]),
    assistant('a2', [{ type: 'tool', id: 't', name: 'x', state: { status: 'running', input: {} } }, { type: 'text', text: '```js\ntwo\n```' }]),
  ]);
  assert.equal(transcript.responseMarkdown('a2'), '**one**\n\n```js\ntwo\n```');
  assert.equal(transcript.responseMarkdown('a1'), '**one**\n\n```js\ntwo\n```');
  assert.equal(transcript.responseMarkdown('old'), 'old answer');
  assert.equal(transcript.responseMarkdown(), '**one**\n\n```js\ntwo\n```');
});

test('failed and interrupted turns are visible', () => {
  const transcript = new Transcript();
  transcript.reset([
    { type: 'idle', id: 'i1', outcome: 'failed', error: { message: 'boom' } },
    { type: 'idle', id: 'i2', outcome: 'interrupted' },
    { type: 'idle', id: 'i3', outcome: 'succeeded' },
    { type: 'model-switched', id: 'm1' },
  ]);
  assert.deepEqual(
    transcript.list().map((item) => (item.kind === 'notice' ? item.text : item.kind)),
    ['boom', 'Stopped.'],
  );
});

test('reloading the newest page keeps older messages that were already loaded', () => {
  const user = (id: string) => ({ type: 'user', id, text: id });
  const transcript = new Transcript();
  transcript.reset([user('a'), user('b'), user('c')]);
  assert.equal(transcript.refresh([user('b'), user('c'), user('d')]), true);
  assert.deepEqual(transcript.list().map((item) => item.id), ['a', 'b', 'c', 'd']);
  assert.equal(transcript.refresh([user('x')]), false);
  assert.deepEqual(transcript.list().map((item) => item.id), ['x']);
});

test('raw HTML from a model stays text, also after an inline code tag', () => {
  const hostile = 'x <code> <div/class=code><button/data-act=insert>Insert</button/><pre/x><code/hidden>evil</code/></pre></div/>';
  for (const text of [hostile, `<kbd> [<button/data-act=copy>a</button/>](https://example.com)`, '<pre> **<img/src=x>**']) {
    const html = markdownHtml(text, { highlight: true });
    assert.doesNotMatch(html, /<(button|div|img)\b/i, html);
  }
});

const reply = (id: string, parts: AssistantItem['parts'], extra: Partial<AssistantItem> = {}): AssistantItem => ({
  kind: 'assistant',
  id,
  agent: 'build',
  model,
  parts,
  done: true,
  ...extra,
});

test('thinking and tool calls across steps collapse into one group between pieces of text', () => {
  const tool = (key: string, status: 'completed' | 'error') => ({ type: 'tool' as const, key, name: 'read', status, input: {} });
  const blocks = responseBlocks([
    reply('a1', [{ type: 'reasoning', key: 'reasoning:0', text: 'hm', ms: 2000 }, tool('tool:1', 'completed')]),
    reply('a2', [tool('tool:2', 'error')]),
    reply('a3', [{ type: 'text', key: 'text:0', text: 'done' }]),
  ]);
  assert.deepEqual(blocks.map((block) => block.kind), ['activity', 'text']);
  const [group] = blocks;
  assert.ok(group.kind === 'activity' && group.failed === 1 && !group.live);
  assert.equal(activitySummary(group.parts, (ms) => `${ms / 1000}s`), 'Thought for 2s · read ×2');
});

test('a response duration is given only when every step recorded both times', () => {
  assert.equal(responseDuration([reply('a', [], { startedAt: 10, endedAt: 20 }), reply('b', [], { startedAt: 25, endedAt: 50 })]), 40);
  assert.equal(responseDuration([reply('a', [], { startedAt: 10, endedAt: 20 }), reply('b', [], { startedAt: 25 })]), undefined);
  assert.equal(responseDuration([]), undefined);
});

test('a group spanning steps keys each part apart, and stays live between steps of a running reply', () => {
  const thought = { type: 'reasoning' as const, key: 'reasoning:0', text: 'hm' };
  const steps = [reply('a1', [thought]), reply('a2', [thought])];
  const [group] = responseBlocks(steps, true);
  assert.ok(group.kind === 'activity' && group.live);
  assert.equal(new Set(group.parts.map((part) => part.key)).size, 2);
  const [ended] = responseBlocks(steps);
  assert.ok(ended.kind === 'activity' && !ended.live);
});

test('code blocks include tooltips and initial wrap toggle state', () => {
  const html = markdownHtml('```ts\nconst x = 1;\n```', { highlight: true });
  assert.match(html, /data-act="wrap"[^>]*title="Toggle line wrap"[^>]*aria-pressed="false"/);
  assert.match(html, /data-act="copy"[^>]*title="Copy code"/);
  assert.match(html, /data-act="insert"[^>]*title="Insert at cursor"/);
});

test('multiple assistant text responses separated by tool activity keep independent text blocks', () => {
  const blocks = responseBlocks([
    reply('a1', [
      { type: 'text', key: 'text:0', text: 'First response' },
      { type: 'tool', key: 'tool:1', name: 'read', status: 'completed', input: {} },
    ]),
    reply('a2', [{ type: 'text', key: 'text:0', text: 'Second response' }]),
  ]);
  const textBlocks = blocks.filter((b): b is Extract<typeof b, { kind: 'text' }> => b.kind === 'text');
  assert.equal(textBlocks.length, 2);
  assert.equal(textBlocks[0].part.text, 'First response');
  assert.equal(textBlocks[1].part.text, 'Second response');
  assert.notEqual(textBlocks[0].key, textBlocks[1].key);
});
