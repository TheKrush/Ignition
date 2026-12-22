// Drives the real extension logic against the installed OpenCode service.
// Run with `npm run test:live`. It works in a throwaway folder, deletes the chats it
// creates, and only reads your OpenCode setup.
//
//   IGNITION_LIVE_MODEL    model for the scripted turns (default: a free OpenCode model)
//   IGNITION_LIVE_DEFAULT  set to 0 to skip the turn that uses your own default agent
//   IGNITION_LIVE_ONLY     regular expression; run only the steps whose names match
//   IGNITION_LIVE_TIMEOUT  milliseconds a step waits for the model (default 90000)
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { modelKey } from '../core/models';
import { isMessageNotFound, isRejection, newMessageID, newSessionID } from '../core/submission';
import type { AssistantItem, Item } from '../core/transcript';
import { findOpenCode } from '../host/binary';
import type { Chat } from '../host/chat';
import { Connection } from '../host/connection';
import { Hub } from '../host/hub';
import { fakeUi } from './fakes';

const MODEL = process.env.IGNITION_LIVE_MODEL ?? 'opencode/mimo-v2.6-flash-free';
const [PROVIDER, ...rest] = MODEL.split('/');
const MODEL_ID = rest.join('/');
const ALIAS = 'ignition-alias';

const workspace = mkdtempSync(join(tmpdir(), 'ignition-live-'));
writeFileSync(
  join(workspace, 'opencode.json'),
  JSON.stringify({
    providers: { [PROVIDER]: { models: { [ALIAS]: { modelID: MODEL_ID, name: 'Ignition Alias' } } } },
    agents: {
      'ignition-test': {
        mode: 'primary',
        model: MODEL,
        permissions: [
          // A local model has little context, so tools no step uses are left out of its prompt.
          ...(PROVIDER === 'lmstudio'
            ? [
                { action: '*', resource: '*', effect: 'deny' },
                { action: 'read', resource: '*', effect: 'allow' },
                { action: 'question', resource: '*', effect: 'allow' },
              ]
            : []),
          { action: 'shell', resource: '*', effect: 'ask' },
        ],
      },
    },
  }),
);

const picks: Array<string | undefined> = [];
const { ui, copied, store } = fakeUi(picks);
const logs: string[] = [];
ui.log = (message) => void logs.push(message);

const hub = new Hub(ui, workspace);
let status = '';
const connection = new Connection(() => findOpenCode(''), {
  onStatus: (next, message) => {
    status = next;
    hub.onStatus(next, message);
  },
  onReady: (client) => void hub.onReady(client),
  onEvent: (event) => hub.onEvent(event),
});

const results: { name: string; ok: boolean; detail: string }[] = [];
const created = new Set<string>();

const WAIT_MS = Number(process.env.IGNITION_LIVE_TIMEOUT) || 90_000;

async function until(what: string, ready: () => boolean, ms = WAIT_MS): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

const ONLY = process.env.IGNITION_LIVE_ONLY ? new RegExp(process.env.IGNITION_LIVE_ONLY) : undefined;

async function step(name: string, run: () => Promise<string>): Promise<void> {
  if (ONLY && !ONLY.test(name)) return;
  try {
    const detail = await run();
    results.push({ name, ok: true, detail });
    console.log(`PASS  ${name}: ${detail}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, detail });
    console.log(`FAIL  ${name}: ${detail}`);
  }
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const items = (chat: Chat) => (chat as unknown as { transcript: { list(): readonly Item[] } }).transcript.list();
const replies = (chat: Chat) => items(chat).filter((item): item is AssistantItem => item.kind === 'assistant');
const lastReply = (chat: Chat) => replies(chat).at(-1);
const text = (reply: AssistantItem | undefined) =>
  reply?.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('') ?? '';

/** Sends and waits for the turn to finish and reload. */
async function turn(chat: Chat, prompt: string): Promise<AssistantItem> {
  const before = replies(chat).length;
  await chat.send(prompt);
  if (chat.sessionID) created.add(chat.sessionID);
  await until('the reply', () => !chat.state().busy && replies(chat).length > before && !!lastReply(chat)?.done);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const reply = lastReply(chat)!;
  check(!reply.error, `model error: ${reply.error}`);
  return reply;
}

async function main(): Promise<void> {
  connection.start();
  // The alias appearing means OpenCode has applied the folder's configuration.
  const hasAlias = () => !!hub.catalog?.models.some((model) => modelKey(model) === `${PROVIDER}/${ALIAS}`);
  await until('the connection', () => status === 'ready' && !!hub.catalog, 60_000);
  await until('the folder configuration', hasAlias, 30_000).catch(() => {});
  const catalog = hub.catalog!;
  console.log(`connected: ${logs.find((line) => line.startsWith('connected'))}; ${catalog.models.length} models`);

  const chat = hub.createChat(() => {});

  await step('default agent resolves before sending', async () => {
    const selection = chat.selection()!;
    check(selection.model, 'no model resolved');
    return `agent ${selection.agent?.id}, model ${modelKey(selection.model)} (${selection.source}); server default ${
      catalog.serverDefault ? modelKey(catalog.serverDefault) : 'none'
    }`;
  });

  if (process.env.IGNITION_LIVE_DEFAULT !== '0') {
    await step('first message with your default agent runs the shown model', async () => {
      const shown = chat.selection()!.model!;
      const reply = await turn(chat, 'Reply with exactly: IGNITION-OK. Do not use any tools.');
      check(modelKey(reply.model) === modelKey(shown), `shown ${modelKey(shown)} but ran ${modelKey(reply.model)}`);
      check(/IGNITION-OK/.test(text(reply)), `unexpected reply: ${text(reply).slice(0, 80)}`);
      return `shown and ran ${modelKey(reply.model)}`;
    });
  }

  // A tab takes its seeds when it starts, so remember the agent first.
  store.set('lastAgent', 'ignition-test');
  chat.reset();

  await step('agent-pinned model on a new chat', async () => {
    const selection = chat.selection()!;
    check(selection.agent?.id === 'ignition-test' && selection.source === 'agent', `got ${selection.agent?.id}/${selection.source}`);
    const reply = await turn(chat, 'Reply with exactly the word PINNED. Do not use any tools.');
    check(modelKey(reply.model) === MODEL, `ran ${modelKey(reply.model)}`);
    check(/PINNED/i.test(text(reply)), `unexpected reply: ${text(reply).slice(0, 80)}`);
    return `ran ${modelKey(reply.model)}`;
  });

  await step('copy response returns the source Markdown', async () => {
    await turn(chat, 'Output only this Markdown, unchanged: a bold word **hello** then a js code block containing 1+1');
    await chat.copyResponse();
    const markdown = copied.at(-1) ?? '';
    check(markdown.includes('**hello**') && markdown.includes('```'), `copied: ${markdown.slice(0, 120)}`);
    return `${markdown.length} characters with bold and fence intact`;
  });

  await step('attachment content reaches the model', async () => {
    chat.addAttachments([{ name: 'note.txt', uri: `data:text/plain;base64,${Buffer.from('The codeword is HELIOTROPE.').toString('base64')}` }]);
    const reply = await turn(chat, 'What is the codeword in the attached note? Answer with the codeword only. Do not use tools.');
    check(/HELIOTROPE/i.test(text(reply)), `reply: ${text(reply).slice(0, 80)}`);
    return 'codeword returned';
  });

  await step('a file attached from disk reaches the model', async () => {
    const file = join(workspace, 'disk.txt');
    writeFileSync(file, 'The second codeword is SAFFRON.');
    chat.addAttachments([{ name: 'disk.txt', uri: pathToFileURL(file).href }]);
    const reply = await turn(chat, 'What is the second codeword in the attached file? Answer with it only. Do not use tools.');
    check(/SAFFRON/i.test(text(reply)), `reply: ${text(reply).slice(0, 80)}`);
    return 'codeword returned';
  });

  await step('model alias is submitted and recorded', async () => {
    const alias = `${PROVIDER}/${ALIAS}`;
    check(catalog.models.some((model) => modelKey(model) === alias), 'alias missing from the catalog');
    picks.push(alias);
    await chat.pickModel();
    check(chat.state().selection.modelDetail?.includes(`-> ${MODEL_ID}`), `detail: ${chat.state().selection.modelDetail}`);
    const reply = await turn(chat, 'Reply with exactly the word ALIASED. Do not use any tools.');
    check(modelKey(reply.model) === alias, `ran ${modelKey(reply.model)}`);
    return `recorded ${modelKey(reply.model)} -> ${MODEL_ID}`;
  });

  await step('reasoning variant is submitted and recorded', async () => {
    const candidate = catalog.models.find((model) => model.providerID === PROVIDER && model.id === MODEL_ID);
    const variant = candidate?.variants.find((name) => name !== 'default');
    if (!variant) return 'skipped: the test model offers no variants';
    picks.push(MODEL);
    await chat.pickModel();
    picks.push(variant);
    await chat.pickVariant();
    const reply = await turn(chat, 'Reply with exactly the word VARIED. Do not use any tools.');
    check(reply.model.variant === variant, `recorded variant ${reply.model.variant}`);
    return `recorded ${modelKey(reply.model)}#${reply.model.variant}`;
  });

  for (const decision of ['once', 'reject'] as const) {
    await step(`permission request: ${decision}`, async () => {
      await chat.send('Use the shell tool to run exactly: echo ignition-permission. Then say done.');
      await until('a permission request', () => chat.state().permissions.length > 0);
      const request = chat.state().permissions[0];
      await chat.handle({ type: 'permissionReply', requestID: request.id, decision });
      await until('the turn to end', () => !chat.state().busy && chat.state().permissions.length === 0);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const tool = replies(chat)
        .flatMap((reply) => reply.parts)
        .filter((part) => part.type === 'tool')
        .at(-1);
      check(tool && tool.type === 'tool', 'no tool activity recorded');
      const wanted = decision === 'once' ? 'completed' : 'error';
      check(tool.status === wanted, `tool status ${tool.status}`);
      return `${request.action} asked, ${decision}, tool ${tool.status}`;
    });
  }

  await step('interactive question is answered', async () => {
    await chat.send(
      'Use the question tool to ask me to choose between the options Red and Blue. After I answer, reply with the chosen colour only.',
    );
    await until('the question', () => chat.state().forms.length > 0);
    const form = chat.state().forms[0];
    const field = form.fields.find((candidate) => candidate.options?.length)!;
    const blue = field.options!.find((option) => /blue/i.test(option.label))!.value;
    await chat.handle({
      type: 'formReply',
      formID: form.id,
      answer: { [field.key]: field.type === 'multiselect' ? [blue] : blue },
    });
    await until('the turn to end', () => !chat.state().busy && /blue/i.test(text(lastReply(chat))));
    return `field type ${field.type}, model replied with the choice`;
  });

  await step('stop ends a running response', async () => {
    await chat.send('Count from 1 to 3000, one number per line. Do not use tools.');
    await until('streamed text', () => chat.state().busy && text(lastReply(chat)).length > 20);
    await chat.stop();
    await until('the stop', () => !chat.state().busy, 30_000);
    await until('the notice', () => items(chat).some((item) => item.kind === 'notice' && item.text === 'Stopped.'), 10_000);
    return 'stopped with a notice';
  });

  await step('a follow-up is queued and delivered', async () => {
    await chat.send('Count from 1 to 40, one number per line. Do not use tools.');
    await until('the turn to start', () => chat.state().busy && !!lastReply(chat));
    await chat.send('Now reply with exactly the word QUEUED.');
    await until('the queue entry', () => chat.state().queued.length === 1, 15_000);
    await until('delivery', () => !chat.state().busy && chat.state().queued.length === 0 && /QUEUED/.test(text(lastReply(chat))));
    return 'queued, then answered';
  });

  const session = chat.sessionID!;
  await step('history: list, rename and reopen', async () => {
    check((await hub.sessions()).rows.some((entry) => entry.id === session), 'chat missing from the list');
    ui.input = async () => 'Ignition live test';
    await hub.renameSession(session, 'old');
    check((await hub.sessions()).rows.find((entry) => entry.id === session)?.title === 'Ignition live test', 'not renamed');
    const again = hub.createChat(() => {});
    await again.open(session);
    check(replies(again).length >= 5, `only ${replies(again).length} replies reloaded`);
    check(again.selection()?.source === 'session', `source ${again.selection()?.source}`);
    hub.removeChat(again);
    return `${items(chat).length} items reloaded, model from the chat`;
  });

  await step('reconnect keeps the open chat', async () => {
    const count = items(chat).length;
    const before = logs.filter((line) => line.startsWith('connected')).length;
    connection.retry();
    await until('a new connection', () => logs.filter((line) => line.startsWith('connected')).length > before, 30_000);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    check(items(chat).length === count, `items ${count} -> ${items(chat).length}`);
    await turn(chat, 'Reply with exactly the word BACK. Do not use any tools.');
    return 'reconnected and replied';
  });

  // What the lost-answer handling relies on. `resume: false` holds the message, so no model runs.
  await step('repeating a create and a prompt with the same ids adds nothing', async () => {
    const client = hub.client!;
    const location = { directory: workspace };
    const id = newSessionID();
    const first = await client.session.create({ id, location });
    created.add(first.id);
    const second = await client.session.create({ id, location });
    check(first.id === id && second.id === id, `create returned ${first.id} then ${second.id}`);
    check(hub.owns(second.location.directory), `the chat reports ${second.location.directory}`);
    const message = { id: newMessageID(), sessionID: id, text: 'held', resume: false };
    await client.session.prompt(message);
    await client.session.prompt(message);
    const held = (await client.session.inbox.list({ sessionID: id })).filter((entry) => entry.id === message.id);
    check(held.length === 1, `${held.length} copies in the inbox`);
    const fail = (error: unknown) => error as { _tag?: string; name?: string };
    const absent = await client.session.message.get({ sessionID: id, messageID: message.id }).then(() => undefined, fail);
    check(isMessageNotFound(absent), `an undelivered message read as ${absent?._tag ?? absent?.name ?? 'found'}`);
    const other = await client.session.create({ id: newSessionID(), location });
    created.add(other.id);
    const conflict = await client.session.prompt({ ...message, sessionID: other.id }).then(() => undefined, fail);
    // Not taken as a rejection: the first admission may still be this very message.
    check(conflict?._tag === 'ConflictError' && !isRejection(conflict), `a reused id in another chat gave ${conflict?._tag ?? conflict?.name ?? 'no error'}`);
    const stopped = await client.session.interrupt({ sessionID: id });
    check(stopped.interrupted === false, 'interrupt reported something running');
    return `one inbox item, ${absent?._tag ?? absent?.name}, ${conflict?._tag ?? conflict?.name}, interrupted=false`;
  });

  await step('a queued message can be cancelled', async () => {
    // Long enough that the first turn is still running when the cancel arrives.
    await chat.send('Count from 1 to 600, one number per line. Do not use tools.');
    await until('the turn to start', () => chat.state().busy);
    await chat.send('Now reply with exactly the word UNWANTED.');
    await until('the queue entry', () => chat.state().queued.length === 1, 15_000);
    const entry = chat.state().queued[0];
    const running = chat.state().busy;
    await chat.handle({ type: 'removeQueued', id: entry.id });
    const stillRunning = chat.state().busy;
    await chat.stop();
    await until('the turn to end', () => !chat.state().busy && chat.state().queued.length === 0);
    const delivered = items(chat).some((item) => item.kind === 'user' && item.text.includes('UNWANTED'));
    const seen = `delivery ${entry.delivery}, running before cancel ${running}, after ${stillRunning}`;
    check(!delivered, `it was delivered (${seen})`);
    check(running && stillRunning, `the turn ended too soon to show anything (${seen})`);
    return `cancelled while running (${seen})`;
  });

  await step('a staged revert blocks sending and is left for OpenCode', async () => {
    const client = hub.client!;
    const id = chat.sessionID!;
    const list = async () => (await client.message.list({ sessionID: id, limit: 100, order: 'desc' })).data as any[];
    const before = await list();
    const asked = before.find((message) => message.type === 'user');
    check(asked, 'no message to revert to');
    // Conversation only: no file in the folder is touched.
    await client.session.revert.stage({ sessionID: id, messageID: asked.id, files: false });
    await until('the block', () => chat.state().blocked?.kind === 'revert', 15_000);
    await chat.send('This must not be sent.');
    check(!chat.state().busy && chat.state().blocked?.kind === 'revert', 'the send was not blocked');
    await client.session.revert.clear({ sessionID: id });
    await until('the block to lift', () => !chat.state().blocked, 15_000);
    const after = await list();
    const known = new Set(before.map((message) => message.id));
    const added = after.filter((message) => !known.has(message.id));
    const gone = before.filter((message) => !after.some((other) => other.id === message.id));
    const described = added.map((message) => `${message.type}${message.text ? ` "${String(message.text).slice(0, 40)}"` : ''}`);
    check(!gone.length, `${gone.length} message(s) disappeared`);
    check(!added.some((message) => message.type === 'user' || message.type === 'assistant'), `added: ${described.join(', ')}`);
    return `send refused while staged; no message removed${described.length ? `; OpenCode added: ${described.join(', ')}` : ''}`;
  });

  await step('delete removes the chats', async () => {
    for (const id of created) await hub.deleteSession(id, 'test');
    const left = (await hub.sessions()).rows.filter((entry) => created.has(entry.id));
    check(!left.length, `${left.length} left`);
    return `${created.size} deleted`;
  });
}

main()
  .catch((error) => {
    console.log(`FAIL  harness: ${error instanceof Error ? error.message : error}`);
    results.push({ name: 'harness', ok: false, detail: '' });
  })
  .finally(async () => {
    for (const id of created) await hub.client?.session.remove({ sessionID: id }).catch(() => {});
    connection.dispose();
    hub.dispose();
    rmSync(workspace, { recursive: true, force: true });
    const failed = results.filter((result) => !result.ok).length;
    console.log(`\n${results.length - failed} passed, ${failed} failed`);
    if (failed) console.log(logs.filter((line) => /could not|not sent|connection/i.test(line)).slice(-8).join('\n'));
    process.exit(failed ? 1 : 0);
  });
