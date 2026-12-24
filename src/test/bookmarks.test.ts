import assert from 'node:assert/strict';
import test from 'node:test';
import { makeBookmarkPreview, readBookmarkStore, toggleBookmarkEntry } from '../core/bookmarks';
import { Hub } from '../host/hub';
import { parseMessage } from '../host/validate';
import { fakeClient, fakeUi, readyHub } from './fakes';

test('bookmark helpers strip formatting, prevent duplicates, and sort deterministically', () => {
  assert.equal(makeBookmarkPreview('## Summary\n\nUse `foo` and **bar**.'), 'Summary Use foo and bar .');
  const first = toggleBookmarkEntry([], {
    key: 'm2:text:0',
    messageID: 'm2',
    partKey: 'text:0',
    preview: 'Second',
    at: 200,
    savedAt: 200,
  });
  assert.equal(first.added, true);
  const second = toggleBookmarkEntry(first.items, {
    key: 'm1:text:0',
    messageID: 'm1',
    partKey: 'text:0',
    preview: 'First',
    at: 100,
    savedAt: 250,
  });
  assert.deepEqual(
    second.items.map((b) => b.key),
    ['m1:text:0', 'm2:text:0'],
  );
  // Toggling an existing key removes it rather than duplicating it.
  const removed = toggleBookmarkEntry(second.items, second.items[0]);
  assert.equal(removed.added, false);
  assert.deepEqual(
    removed.items.map((b) => b.key),
    ['m2:text:0'],
  );
  const sanitized = readBookmarkStore({ ses_1: [second.items[0], second.items[0], { bad: true }], '': [] });
  assert.equal(sanitized.ses_1?.length, 1);
});

test('validate accepts bookmark messages and rejects malformed payloads', () => {
  assert.deepEqual(
    parseMessage({ type: 'toggleBookmark', key: 'm1:text:0', messageID: 'm1', partKey: 'text:0', preview: 'hello', at: 42 }),
    { message: { type: 'toggleBookmark', key: 'm1:text:0', messageID: 'm1', partKey: 'text:0', preview: 'hello', at: 42 } },
  );
  assert.deepEqual(parseMessage({ type: 'removeBookmark', key: 'm1:text:0' }), {
    message: { type: 'removeBookmark', key: 'm1:text:0' },
  });
  assert.deepEqual(parseMessage({ type: 'jumpToBookmark', key: 'm1:text:0' }), {
    message: { type: 'jumpToBookmark', key: 'm1:text:0' },
  });
  assert.equal('error' in parseMessage({ type: 'toggleBookmark', key: '', messageID: 'm1', partKey: 'text:0', preview: 'x' }), true);
});

test('bookmarks persist across hub recreation, isolate per session, and survive streaming updates', async () => {
  const { hub, client, chat, store } = await readyHub();
  const baseGet = client.session.get;
  client.session.get = async (input: any) => {
    if (input?.sessionID === 'ses_2') {
      return { id: 'ses_2', title: 'Other', agent: 'plan', location: { directory: '/work' } };
    }
    return baseGet(input);
  };

  await chat.open('ses_1');
  // Simulate streaming response with two independent text blocks in one assistant message.
  hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_1', assistantMessageID: 'm_live', agent: 'plan', model: { providerID: 'opencode', id: 'mimo' } } });
  hub.onEvent({ type: 'session.part.text.delta', data: { sessionID: 'ses_1', assistantMessageID: 'm_live', ordinal: 0, delta: 'First part' } });
  hub.onEvent({ type: 'session.part.text.delta', data: { sessionID: 'ses_1', assistantMessageID: 'm_live', ordinal: 1, delta: 'Second part' } });

  await chat.handle({
    type: 'toggleBookmark',
    key: 'm_live:text:1',
    messageID: 'm_live',
    partKey: 'text:1',
    preview: 'Second part',
    at: 500,
  });

  // Continued streaming and completion preserve the bookmark on m_live:text:1.
  hub.onEvent({ type: 'session.part.text.delta', data: { sessionID: 'ses_1', assistantMessageID: 'm_live', ordinal: 1, delta: ' continued' } });
  hub.onEvent({ type: 'session.step.ended', data: { sessionID: 'ses_1', assistantMessageID: 'm_live' } });
  assert.deepEqual(
    chat.state().bookmarks?.map((b) => b.key),
    ['m_live:text:1'],
  );

  // Switching to ses_2 isolates bookmarks.
  await chat.open('ses_2');
  assert.deepEqual(chat.state().bookmarks, []);

  // Recreating Hub + Chat from the same persisted store restores ses_1 bookmarks.
  const ui2 = fakeUi();
  for (const [k, v] of store.entries()) ui2.store.set(k, v);
  const hub2 = new Hub(ui2.ui, '/work');
  hub2.onStatus('ready', '2.6.4');
  await hub2.onReady(fakeClient().client);
  const chat2 = hub2.createChat((m) => ui2.posted.push(m));
  await chat2.open('ses_1');
  assert.deepEqual(
    chat2.state().bookmarks?.map((b) => b.key),
    ['m_live:text:1'],
  );
});

test('jumpToBookmark reveals loaded responses, paginates for older responses, and reports unavailable ones', async () => {
  const { client, chat, posted } = await readyHub();
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    id: `m_new_${i}`,
    type: 'assistant',
    agent: 'plan',
    model: { providerID: 'opencode', id: 'mimo' },
    content: [{ type: 'text', text: `New ${i}` }],
    time: { created: 2000 + i, completed: 2001 + i },
  }));
  const page2 = [
    {
      id: 'm_old',
      type: 'assistant',
      agent: 'plan',
      model: { providerID: 'opencode', id: 'mimo' },
      content: [{ type: 'text', text: 'Old answer' }],
      time: { created: 100, completed: 101 },
    },
  ];
  client.message.list = async (input: any) => {
    if (!input?.cursor) return { data: page1, cursor: { next: 'c2' } };
    if (input.cursor === 'c2') return { data: page2, cursor: {} };
    return { data: [], cursor: {} };
  };

  await chat.open('ses_1');
  await chat.handle({ type: 'toggleBookmark', key: 'm_old:text:0', messageID: 'm_old', partKey: 'text:0', preview: 'Old answer', at: 100 });
  await chat.handle({ type: 'toggleBookmark', key: 'm_gone:text:0', messageID: 'm_gone', partKey: 'text:0', preview: 'Compacted away', at: 50 });

  await chat.handle({ type: 'jumpToBookmark', key: 'm_old:text:0' });
  const revealed = [...posted].reverse().find((m) => m.type === 'revealBookmark' && m.key === 'm_old:text:0');
  assert.deepEqual(revealed, { type: 'revealBookmark', key: 'm_old:text:0' });

  await chat.handle({ type: 'jumpToBookmark', key: 'm_gone:text:0' });
  const missing = [...posted].reverse().find((m) => m.type === 'revealBookmark' && m.key === 'm_gone:text:0');
  assert.equal(missing?.type === 'revealBookmark' && missing.unavailable, true);
});
