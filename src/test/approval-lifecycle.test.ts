import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeClient, fakeUi, readyHub, until } from './fakes';
import { Hub } from '../host/hub';

const request = (id: string, sessionID: string, extra: object = {}) => ({ id, sessionID, action: 'shell', resources: ['echo one'], save: ['echo *'], ...extra });
const replies = (calls: { method: string }[]) => calls.filter((call) => call.method === 'permission.reply');

test('a verified nested descendant inherits an allowance, but unrelated roots do not', async () => {
  const requests = [request('p1', 'ses_child'), request('p2', 'ses_other')];
  const { hub, client, calls } = await readyHub();
  hub.allowForSession('ses_root', 'shell', ['echo *']);
  const parents: Record<string, string | undefined> = { ses_child: 'ses_mid', ses_mid: 'ses_root', ses_root: undefined, ses_other: undefined };
  client.session.get = async ({ sessionID }: any) => ({ id: sessionID, parentID: parents[sessionID] });
  client.permission.request.list = async () => ({ data: requests });
  await hub.refreshRequests();
  assert.equal(replies(calls).length, 1);
  assert.deepEqual(hub.permissions.map((p) => p.id), ['p2']);
  hub.dispose();
});

test('unresolved ancestry refuses session allowance and leaves once usable', async () => {
  for (const failure of ['transient', 'missing', 'deep', 'cycle']) {
    const requests = [request('p1', 'ses_1')];
    const { hub, chat, client, calls, posted } = await readyHub({ permissions: requests });
    await chat.open('ses_1');
    hub.parents.clear();
    client.session.get = async ({ sessionID }: any) => {
      if (failure === 'transient') throw new Error('offline');
      if (failure === 'missing') throw Object.assign(new Error('missing'), { _tag: 'SessionNotFoundError' });
      return { id: sessionID, parentID: failure === 'cycle' ? 'ses_1' : `${sessionID}x` };
    };
    await chat.handle({ type: 'permissionReply', requestID: 'p1', decision: 'session' });
    assert.equal(replies(calls).length, 0, failure);
    assert.equal(hub.sessionRules().length, 0, failure);
    assert.ok(posted.some((m: any) => m.type === 'error' && m.requestID === 'p1'), failure);
    await chat.handle({ type: 'permissionReply', requestID: 'p1', decision: 'once' });
    assert.equal(replies(calls).length, 1, failure);
    hub.dispose();
  }
});

test('ancestry arrival reconciles a pending request exactly once', async () => {
  const requests = [request('p1', 'ses_child')];
  const { hub, client, calls } = await readyHub();
  hub.allowForSession('ses_root', 'shell', ['echo *']);
  client.permission.request.list = async () => ({ data: requests });
  client.session.get = async () => { throw new Error('not ready'); };
  await hub.refreshRequests();
  assert.equal(replies(calls).length, 0);
  hub.onEvent({ type: 'session.created', data: { sessionID: 'ses_child', parentID: 'ses_root' } });
  hub.onEvent({ type: 'session.created', data: { sessionID: 'ses_root' } });
  await until(() => replies(calls).length === 1);
  hub.onEvent({ type: 'permission.asked', location: { directory: '/work' }, data: {} });
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(replies(calls).length, 1);
  hub.dispose();
});

test('newer request snapshots cannot be overwritten by an older ancestry read', async () => {
  const { hub, client } = await readyHub();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let pending = true;
  client.permission.request.list = async () => ({ data: pending ? [request('p1', 'ses_child')] : [] });
  client.session.get = async ({ sessionID }: any) => { await gate; return { id: sessionID, parentID: undefined }; };
  const old = hub.refreshRequests();
  await new Promise((resolve) => setImmediate(resolve));
  pending = false;
  await hub.refreshRequests();
  release();
  await old;
  assert.equal(hub.permissions.length, 0);
  hub.dispose();
});

test('failed automatic reply cannot resurrect a request removed by a newer list', async () => {
  const { hub, client } = await readyHub();
  hub.parents.set('ses_1', undefined);
  hub.allowForSession('ses_1', 'shell', ['echo *']);
  let pending = true;
  let reject!: (reason: Error) => void;
  client.permission.request.list = async () => ({ data: pending ? [request('p1', 'ses_1')] : [] });
  client.permission.reply = () => new Promise((_, fail) => { reject = fail; });
  await hub.refreshRequests();
  pending = false;
  await hub.refreshRequests();
  reject(new Error('failed'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(hub.permissions.length, 0);
  hub.dispose();
});

test('a failed request list gets only one debounced retry', async () => {
  const { hub, client } = await readyHub();
  let count = 0;
  client.permission.request.list = async () => { count++; throw new Error('offline'); };
  await hub.refreshRequests();
  await until(() => count === 2);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(count, 2);
  hub.dispose();
});

test('missing ancestry cannot use an allowance keyed to the requesting session', async () => {
  const { hub, client, calls } = await readyHub();
  hub.allowForSession('ses_child', 'shell', ['echo *']);
  client.permission.request.list = async () => ({ data: [request('p1', 'ses_child')] });
  client.session.get = async () => { throw new Error('offline'); };
  await hub.refreshRequests();
  assert.equal(replies(calls).length, 0);
  assert.equal(hub.permissions.length, 1);
  hub.dispose();
});

test('required, message-bearing, unsaveable and partially covered requests remain manual', async () => {
  const { hub, client, calls } = await readyHub();
  hub.parents.set('ses_1', undefined);
  hub.allowForSession('ses_1', 'shell', ['echo *']);
  client.permission.request.list = async () => ({ data: [
    request('required', 'ses_1', { metadata: { required: true } }),
    request('message', 'ses_1', { message: 'review' }),
    request('unsaveable', 'ses_1', { save: [] }),
    request('mixed', 'ses_1', { resources: ['echo one', 'rm file'] }),
  ] });
  await hub.refreshRequests();
  assert.equal(replies(calls).length, 0);
  assert.equal(hub.permissions.length, 4);
  hub.dispose();
});

test('revocation while ancestry is resolving prevents an automatic reply', async () => {
  const { hub, client, calls } = await readyHub();
  hub.allowForSession('ses_root', 'shell', ['echo *']);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  client.permission.request.list = async () => ({ data: [request('p1', 'ses_child')] });
  client.session.get = async ({ sessionID }: any) => { await gate; return { id: sessionID, parentID: sessionID === 'ses_child' ? 'ses_root' : undefined }; };
  const reading = hub.refreshRequests();
  await new Promise((resolve) => setImmediate(resolve));
  hub.removeSessionRule(hub.sessionRules()[0]);
  release();
  await reading;
  assert.equal(replies(calls).length, 0);
  assert.equal(hub.permissions.length, 1);
  hub.dispose();
});

test('a session answer acknowledged after disconnect is not remembered', async () => {
  const requests = [request('p1', 'ses_1')];
  const { hub, chat, client } = await readyHub({ permissions: requests });
  await chat.open('ses_1');
  let release!: () => void;
  let sent = false;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  client.permission.reply = async () => { sent = true; await gate; };
  const answering = chat.handle({ type: 'permissionReply', requestID: 'p1', decision: 'session' });
  await until(() => sent);
  hub.onStatus('connecting');
  release();
  await answering;
  assert.equal(hub.sessionRules().length, 0);
  hub.dispose();
});

test('two same-folder hubs sharing storage can both dispatch the same automatic reply', async () => {
  const ui = fakeUi().ui;
  const one = fakeClient();
  const two = fakeClient();
  const first = new Hub(ui, '/work', () => {});
  const second = new Hub(ui, '/work', () => {});
  await first.onReady(one.client);
  await second.onReady(two.client);
  first.parents.set('ses_root', undefined);
  second.parents.set('ses_root', undefined);
  first.allowForSession('ses_root', 'shell', ['echo *']);
  one.client.permission.request.list = two.client.permission.request.list = async () => ({ data: [request('p1', 'ses_root')] });
  await Promise.all([first.refreshRequests(), second.refreshRequests()]);
  assert.equal(replies(one.calls).length, 1);
  assert.equal(replies(two.calls).length, 1);
  first.dispose();
  second.dispose();
});

test('a stored descendant allowance is reused for subsequent requests only in its tree', async () => {
  const { hub, client, calls } = await readyHub();
  hub.parents.set('ses_root', undefined);
  hub.parents.set('ses_child', 'ses_root');
  hub.parents.set('ses_other', undefined);
  hub.allowForSession('ses_root', 'shell', ['echo *']);
  let requests = [request('p1', 'ses_child')];
  client.permission.request.list = async () => ({ data: requests });
  await hub.refreshRequests();
  requests = [request('p2', 'ses_child'), request('p3', 'ses_other')];
  await hub.refreshRequests();
  assert.equal(replies(calls).length, 2);
  assert.deepEqual(hub.permissions.map((p) => p.id), ['p3']);
  hub.dispose();
});

test('idle ancestry events do not list requests', async () => {
  const { hub, calls } = await readyHub();
  const before = calls.filter((call) => call.method === 'permission.request.list').length;
  hub.onEvent({ type: 'session.created', data: { sessionID: 'ses_new' } });
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(calls.filter((call) => call.method === 'permission.request.list').length, before);
  hub.dispose();
});

test('dispose cancels a pending list retry', async () => {
  const { hub, client } = await readyHub();
  let count = 0;
  client.permission.request.list = async () => { count++; throw new Error('offline'); };
  await hub.refreshRequests();
  hub.dispose();
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(count, 1);
});

test('old ancestry reads cannot overwrite a created event or reconnect cache', async () => {
  const { hub, client } = await readyHub();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  client.session.get = async ({ sessionID }: any) => { await gate; return { id: sessionID, parentID: 'ses_stale' }; };
  const old = hub.verifiedRoot(client, 'ses_child');
  hub.onStatus('connecting');
  hub.onEvent({ type: 'session.created', data: { sessionID: 'ses_child', parentID: 'ses_new' } });
  release();
  assert.equal(await old, undefined);
  assert.equal(hub.parents.get('ses_child'), 'ses_new');
  hub.dispose();
});

test('asynchronous active-session placement reconciles a pending request', async () => {
  const { hub, client, calls } = await readyHub();
  hub.allowForSession('ses_root', 'shell', ['echo *']);
  client.permission.request.list = async () => ({ data: [request('p1', 'ses_child')] });
  let available = false;
  client.session.get = async ({ sessionID }: any) => {
    if (!available) throw new Error('not ready');
    return { id: sessionID, parentID: sessionID === 'ses_child' ? 'ses_root' : undefined };
  };
  await hub.refreshRequests();
  assert.equal(replies(calls).length, 0);
  available = true;
  hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'ses_child' } });
  await until(() => replies(calls).length === 1);
  hub.dispose();
});

test('a list failure self-heals on its one retry', async () => {
  const { hub, client } = await readyHub();
  let count = 0;
  client.permission.request.list = async () => {
    count++;
    if (count === 1) throw new Error('offline');
    return { data: [request('p1', 'ses_1')] };
  };
  await hub.refreshRequests();
  await until(() => hub.permissions.length === 1);
  assert.equal(count, 2);
  hub.dispose();
});

test('the retry removes stale cards and retains the observed age of genuine requests', async () => {
  const pending = [request('stale', 'ses_1'), request('live', 'ses_1')];
  const { hub, client } = await readyHub({ permissions: pending });
  const seen = hub.permissions[1].firstSeen;
  assert.ok(seen);
  let reads = 0;
  client.permission.request.list = async () => {
    if (++reads === 1) throw new Error('offline');
    return { data: pending };
  };
  pending.shift();
  await hub.refreshRequests();
  assert.equal(hub.permissions.length, 2);
  await until(() => hub.permissions.length === 1);
  assert.equal(hub.permissions[0].id, 'live');
  assert.equal(hub.permissions[0].firstSeen, seen);
  pending.length = 0;
  await hub.refreshRequests();
  pending.push(request('live', 'ses_1'));
  await hub.refreshRequests();
  assert.ok(hub.permissions[0].firstSeen! > seen);
  hub.dispose();
});

test('an old connection automatic failure restores manual handling after reconnect', async () => {
  const { hub, client } = await readyHub();
  hub.parents.set('ses_1', undefined);
  hub.allowForSession('ses_1', 'shell', ['echo *']);
  client.permission.request.list = async () => ({ data: [request('p1', 'ses_1')] });
  let reject!: (error: Error) => void;
  let attempts = 0;
  client.permission.reply = () => { attempts++; return new Promise((_, fail) => { reject = fail; }); };
  await hub.refreshRequests();
  hub.onStatus('connecting');
  await hub.onReady(client);
  reject(new Error('failed'));
  await until(() => hub.permissions.some((p) => p.id === 'p1'));
  assert.equal(attempts, 1);
  hub.dispose();
});

test('revocation after dispatch does not cancel the reply already sent', async () => {
  const { hub, client, calls } = await readyHub();
  hub.parents.set('ses_1', undefined);
  hub.allowForSession('ses_1', 'shell', ['echo *']);
  client.permission.request.list = async () => ({ data: [request('p1', 'ses_1')] });
  await hub.refreshRequests();
  hub.removeSessionRule(hub.sessionRules()[0]);
  assert.equal(replies(calls).length, 1);
  hub.dispose();
});

test('a mismatched session response cannot verify or save an allowance', async () => {
  const { hub, chat, client, calls } = await readyHub({ permissions: [request('p1', 'ses_1')] });
  await chat.open('ses_1');
  hub.parents.clear();
  client.session.get = async () => ({ id: 'ses_other', location: { directory: '/work' } });
  await chat.open('ses_1');
  assert.equal(hub.parents.has('ses_1'), false);
  await chat.handle({ type: 'permissionReply', requestID: 'p1', decision: 'session' });
  assert.equal(replies(calls).length, 0);
  assert.equal(hub.sessionRules().length, 0);
  hub.dispose();
});

test('a descendant session choice saves the verified root and refuses to save if ancestry changes after dispatch', async () => {
  for (const changed of [false, true]) {
    const { hub, chat, client } = await readyHub({ permissions: [request('p1', 'ses_child')] });
    hub.parents.set('ses_1', undefined);
    hub.parents.set('ses_child', 'ses_1');
    await chat.open('ses_1');
    let release!: () => void;
    let sent = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    client.permission.reply = async () => { sent = true; await gate; };
    await hub.refreshRequests();
    const answering = chat.handle({ type: 'permissionReply', requestID: 'p1', decision: 'session' });
    await until(() => sent);
    if (changed) hub.onEvent({ type: 'session.created', data: { sessionID: 'ses_child', parentID: 'ses_other' } });
    release();
    await answering;
    assert.deepEqual(hub.sessionRules().map((rule) => rule.sessionID), changed ? [] : ['ses_1']);
    hub.dispose();
  }
});

test('shared storage never applies one folder allowance to another folder', async () => {
  const ui = fakeUi().ui;
  const firstClient = fakeClient();
  const secondClient = fakeClient();
  const first = new Hub(ui, '/work', () => {});
  const second = new Hub(ui, '/other', () => {});
  await first.onReady(firstClient.client);
  await second.onReady(secondClient.client);
  first.parents.set('ses_root', undefined);
  second.parents.set('ses_root', undefined);
  first.allowForSession('ses_root', 'shell', ['echo *']);
  firstClient.client.permission.request.list = secondClient.client.permission.request.list = async () => ({ data: [request('p1', 'ses_root')] });
  await Promise.all([first.refreshRequests(), second.refreshRequests()]);
  assert.equal(replies(firstClient.calls).length, 1);
  assert.equal(replies(secondClient.calls).length, 0);
  second.dispose(); first.dispose();
});

test('a newer refresh supersedes a failed-list retry', async () => {
  const { hub, client } = await readyHub();
  let count = 0;
  client.permission.request.list = async () => { if (++count === 1) throw new Error('offline'); return { data: [] }; };
  await hub.refreshRequests();
  await hub.refreshRequests();
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(count, 2);
  hub.dispose();
});

test('disconnect cancels a failed-list retry', async () => {
  const { hub, client } = await readyHub();
  let count = 0;
  client.permission.request.list = async () => { count++; throw new Error('offline'); };
  await hub.refreshRequests();
  hub.onStatus('connecting');
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(count, 1);
  hub.dispose();
});

test('diagnostic decision reasons follow real reconciliation and required precedence', async () => {
  const cases = [
    { expected: 'operator-required', extra: { metadata: { required: true }, save: [], message: 'check' }, root: true, rule: false },
    { expected: 'no-saveable-pattern', extra: { save: [], message: 'check' }, root: true, rule: false },
    { expected: 'message-present', extra: { message: 'check' }, root: true, rule: false },
    { expected: 'ancestry-unresolved', extra: {}, root: false, rule: false },
    { expected: 'no-matching-allowance', extra: {}, root: true, rule: false },
    { expected: 'resource-uncovered', extra: { resources: ['echo one', 'rm file'] }, root: true, rule: true },
  ];
  for (const item of cases) {
    const { hub, client, calls } = await readyHub();
    if (item.root) hub.parents.set('ses_1', undefined);
    else { hub.parents.clear(); client.session.get = async () => { throw new Error('offline'); }; }
    if (item.rule) hub.allowForSession('ses_1', 'shell', ['echo *']);
    client.permission.request.list = async () => ({ data: [request('p1', 'ses_1', item.extra)] });
    let result: string | undefined;
    hub.approvalDiagnostics = { enabled: true, queueList: (list: any[], _started: number, _worker: unknown, reason: (r: any) => string | undefined) => { result = reason(list[0]); } } as any;
    await hub.refreshRequests();
    assert.equal(result, item.expected);
    assert.equal(replies(calls).length, 0);
    hub.dispose();
  }
});

test('automatic failure and manual failure remain distinguishable to diagnostics', async () => {
  for (const automatic of [false, true]) {
    const { hub, client } = await readyHub();
    hub.parents.set('ses_1', undefined);
    client.permission.request.list = async () => ({ data: [request('p1', 'ses_1')] });
    let result: string | undefined = 'unset';
    hub.approvalDiagnostics = { enabled: true, queueList: (list: any[], _started: number, _worker: unknown, reason: (r: any) => string | undefined) => { result = reason(list[0]); } } as any;
    hub.replyFailed(request('p1', 'ses_1'), automatic);
    await hub.refreshRequests();
    assert.equal(result, automatic ? 'auto-reply-failed' : undefined);
    hub.dispose();
  }
});
