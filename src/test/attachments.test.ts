// Pictures shown above a message: which files qualify, the limits, and that only a shown message is read.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachmentView, dataParts, draftView, previewUrls, readable } from '../core/attachments';
import { MAX_ATTACHMENT_TOTAL, MAX_ATTACHMENTS, MAX_DATA_URL } from '../core/protocol';
import { Transcript } from '../core/transcript';
import { parseMessage } from '../host/validate';
import { readyHub } from './fakes';

const png = (extra: object = {}) => ({ name: 'a.png', mime: 'image/png', data: 'aGk=', source: { type: 'inline' }, ...extra });
const user = (id: string, files: object[]) => ({ type: 'user', id, text: 'look', files, time: { created: 1 } });

test('the transcript names a file and its type but never carries its content', () => {
  const transcript = new Transcript();
  transcript.reset([user('msg_1', [png(), { mime: 'text/plain', data: 'c2VjcmV0' }])]);
  const [item] = transcript.list();
  assert.deepEqual(item.kind === 'user' && item.files, [{ name: 'a.png', mime: 'image/png' }, { name: 'text/plain', mime: 'text/plain' }]);
  assert.ok(!JSON.stringify(item).includes('c2VjcmV0'));
  assert.deepEqual(attachmentView({ name: 'p', uri: 'data:image/png;base64,aGk=' }), { name: 'p', mime: 'image/png' });
  assert.deepEqual(attachmentView({ name: 'p.png', uri: 'file:///c:/p.png' }), { name: 'p.png' });
  assert.deepEqual(attachmentView({}), { name: 'attachment' });
});

test('only plain pictures stored inline become previews, within the limits', () => {
  assert.deepEqual(
    previewUrls([
      png(),
      png({ mime: 'IMAGE/JPEG' }),
      png({ mime: 'image/svg+xml' }),
      png({ mime: 'text/html' }),
      png({ data: undefined, source: { type: 'uri', uri: 'file:///c:/secret.png' }, uri: 'https://example.com/a.png' }),
      png({ data: '' }),
      null,
    ]),
    ['data:image/png;base64,aGk=', 'data:image/jpeg;base64,aGk=', null, null, null, null, null],
  );
  assert.deepEqual(previewUrls(undefined), []);
  assert.equal(previewUrls(Array(MAX_ATTACHMENTS + 5).fill(png())).length, MAX_ATTACHMENTS);
  const sizes = (...lengths: number[]) => previewUrls(lengths.map((length) => png({ data: 'A'.repeat(length) }))).map((url) => !!url);
  assert.deepEqual(sizes(MAX_DATA_URL), [false]);
  const most = MAX_DATA_URL - 100;
  assert.ok(most * 3 > MAX_ATTACHMENT_TOTAL);
  assert.deepEqual(sizes(most, most, most, 10), [true, true, false, true]);
});

test('files waiting in the message box say how they can be shown', () => {
  assert.deepEqual(draftView({ name: 'a.png', uri: 'data:image/png;base64,aGk=' }), { name: 'a.png', mime: 'image/png' });
  assert.deepEqual(draftView({ name: 'dir/A.JPG', uri: 'file:///c:/dir/A.JPG' }), { name: 'dir/A.JPG', mime: 'image/jpeg', opens: true });
  assert.deepEqual(draftView({ name: 'a.json', uri: 'file:///c:/a.json' }), { name: 'a.json', opens: true });
  assert.deepEqual(draftView({ name: 'Skill: png', uri: '' }), { name: 'Skill: png' });
  assert.deepEqual(dataParts('data:image/png,aGk=').mime, undefined);
  for (const mime of ['text/plain', 'application/json', 'application/ld+json', 'application/xml']) assert.ok(readable(mime), mime);
  for (const mime of [undefined, 'application/pdf', 'image/png', 'application/octet-stream']) assert.ok(!readable(mime), mime);
});

test('the message box reads and opens only files the user attached, by id', async () => {
  const { chat, client, posted, hub } = await readyHub();
  const opened: unknown[] = [];
  const read: string[] = [];
  Object.assign(hub.ui, {
    readAttached: async (uri: string) => (read.push(uri), uri.includes('huge') ? undefined : 'aGk='),
    openAttached: async (uri: string) => void opened.push(uri),
    showDocument: async (title: string, content: string) => void opened.push([title, content]),
  });
  chat.addAttachments([
    { name: 'a.png', uri: 'data:image/png;base64,aGk=' },
    { name: 'b.png', uri: 'file:///c:/b.png' },
    { name: 'huge.png', uri: 'file:///c:/huge.png' },
    { name: 'c.json', uri: 'file:///c:/c.json' },
    { name: 'src/d.ts:1-2', uri: 'data:text/plain;base64,aGk=' },
    { name: 'Skill: e', uri: '', skill: 'e' },
  ]);
  const state = posted.filter((message: any) => message.type === 'state').at(-1) as any;
  assert.ok(!/aGk=|file:/.test(JSON.stringify(state.state.attachments)));
  const ids: string[] = state.state.attachments.map((entry: any) => entry.id);
  for (const itemID of [...ids, 'file:///c:/secret.png']) await chat.handle({ type: 'loadAttachments', itemID });
  const url = 'data:image/png;base64,aGk=';
  assert.deepEqual(posted.filter((message: any) => message.type === 'attachments').map((message: any) => message.images[0]), [url, url, null, null, null, null]);
  assert.deepEqual(read, ['file:///c:/b.png', 'file:///c:/huge.png']);
  for (const itemID of [ids[3], ids[4], ids[5], 'file:///c:/secret.txt']) await chat.handle({ type: 'openAttachment', itemID, index: 0 });
  assert.deepEqual(opened, ['file:///c:/c.json', ['d.ts:1-2', 'hi']]);

  opened.length = 0;
  const message = user('msg_doc', [png(), { name: 'notes.md', mime: 'text/markdown', data: 'aGk=' }, { name: 'x.pdf', mime: 'application/pdf', data: 'aGk=' }, { name: 'gone.txt', mime: 'text/plain' }]);
  Object.assign(client.message, { list: async () => ({ data: [message], cursor: {} }) });
  Object.assign(client.session.message, { get: async () => message });
  await chat.open('ses_1');
  for (const index of [0, 1, 2, 3, 9]) await chat.handle({ type: 'openAttachment', itemID: 'msg_doc', index });
  assert.deepEqual(opened, [['notes.md', 'hi']]);
  assert.ok(posted.some((entry: any) => entry.type === 'error' && /did not keep/.test(entry.text)));
  for (const index of [-1, 1.5, '0', undefined, MAX_ATTACHMENTS]) assert.ok('error' in parseMessage({ type: 'openAttachment', itemID: 'msg_doc', index }));
});

test('a request names a message and nothing else', () => {
  assert.deepEqual(parseMessage({ type: 'loadAttachments', itemID: 'msg_1', path: 'c:/x' }), { message: { type: 'loadAttachments', itemID: 'msg_1' } });
  for (const itemID of [undefined, '', 5, 'a\nb', 'x'.repeat(500)]) assert.ok('error' in parseMessage({ type: 'loadAttachments', itemID }));
});

test('pictures are read only for a message on screen, once at a time, and a failed read says so', async () => {
  const { chat, client, posted, hub } = await readyHub();
  const messages = [user('msg_pic', [png()]), user('msg_text', [{ name: 'a.txt', mime: 'text/plain', data: 'aGk=' }])];
  Object.assign(client.message, { list: async () => ({ data: [...messages].reverse(), cursor: {} }) });
  const asked: unknown[] = [];
  let answer: () => Promise<unknown> = async () => messages[0];
  Object.assign(client.session.message, {
    get: (input: unknown) => {
      asked.push(input);
      return answer();
    },
  });
  await chat.open('ses_1');
  const load = (itemID: string) => chat.handle({ type: 'loadAttachments', itemID });
  const replies = () => posted.filter((message) => message.type === 'attachments');

  await load('msg_elsewhere');
  await load('msg_text');
  assert.deepEqual(asked, []);

  await Promise.all([load('msg_pic'), load('msg_pic')]);
  assert.deepEqual(asked, [{ sessionID: 'ses_1', messageID: 'msg_pic' }]);
  assert.deepEqual(replies(), [{ type: 'attachments', itemID: 'msg_pic', images: ['data:image/png;base64,aGk='] }]);

  answer = async () => {
    throw new Error('gone');
  };
  await load('msg_pic');
  assert.deepEqual(replies().at(-1), { type: 'attachments', itemID: 'msg_pic', images: [] });

  // Nothing is sent once the tab has moved on to another chat.
  let finish!: (value: unknown) => void;
  answer = () => new Promise((resolve) => (finish = resolve));
  const late = load('msg_pic');
  await new Promise((resolve) => setTimeout(resolve, 5));
  const before = replies().length;
  Object.assign(client.message, { list: async () => ({ data: [], cursor: {} }) });
  await chat.open('ses_2');
  finish(messages[0]);
  await late;
  assert.equal(replies().length, before);
  hub.dispose();
});

test('the files of a queued message can be seen and opened while it waits', async () => {
  const { chat, hub, ui } = await readyHub();
  const posted: any[] = [];
  const shownDocuments: string[][] = [];
  (chat as any).post = (message: any) => posted.push(message);
  ui.showDocument = async (name: string, text: string) => void shownDocuments.push([name, text]);
  await chat.open('ses_1');
  const files = [{ name: 'a.png', mime: 'image/png', data: 'AAAA' }, { name: 'notes.md', mime: 'text/markdown', data: Buffer.from('# hi').toString('base64') }];
  chat.onEvent('session.inbox.enqueued', { sessionID: 'ses_1', inboxID: 'msg_q', item: { type: 'user', delivery: 'queue', payload: { text: 'later', files } } });
  // Names and types only: the content is asked for by id.
  assert.deepEqual(chat.state().queued[0].files, [{ name: 'a.png', mime: 'image/png' }, { name: 'notes.md', mime: 'text/markdown' }]);
  await chat.handle({ type: 'loadAttachments', itemID: 'msg_q' });
  assert.deepEqual(posted.filter((message) => message.type === 'attachments'), [{ type: 'attachments', itemID: 'msg_q', images: ['data:image/png;base64,AAAA', null] }]);
  await chat.handle({ type: 'openAttachment', itemID: 'msg_q', index: 1 });
  await chat.handle({ type: 'openAttachment', itemID: 'msg_q', index: 0 });
  assert.deepEqual(shownDocuments, [['notes.md', '# hi']]);
  hub.dispose();
});

test('work that changes nothing on screen still says that OpenCode is active, now and then', async () => {
  const { chat, hub } = await readyHub();
  const posted: any[] = [];
  await chat.open('ses_1');
  (chat as any).post = (message: any) => posted.push(message.type);
  (chat as any).lastPulse = 0;
  for (let i = 0; i < 20; i++) chat.onEvent('session.tool.input.delta', { sessionID: 'ses_1', assistantMessageID: 'a', id: 't', delta: 'x' });
  assert.deepEqual(posted, ['active']);
  hub.dispose();
});
