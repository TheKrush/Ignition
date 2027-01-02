import assert from 'node:assert/strict';
import test from 'node:test';
import { assessUpdateStatus } from '../core/compatibility';
import { classifyProviderError, formatOpenCodeFailure } from '../core/errors';
import { responseDuration, type Item } from '../core/transcript';
import {
  configureServiceOwnership,
  inspectOwnership,
  resetServiceOwnershipForTest,
  restartManagedService,
  startService,
} from '../host/service';
import { readyHub } from './fakes';

const COMMAND = ['opencode', 'serve', '--service'];
const signal = () => new AbortController().signal;

/** A machine with one registered service. Starting one replaces what is registered; nothing real is touched. */
function machine() {
  let next = 1001;
  const state = {
    registered: undefined as { pid: number; url: string; id?: string } | undefined,
    /** The service answers at its address and reports the registered process. */
    answers: true,
    stopped: 0,
    started: 0,
  };
  const options = {
    registration: async () => state.registered,
    discover: async () => (state.registered && state.answers ? ({ url: state.registered.url } as never) : undefined),
    spawn: (command: string[]) => {
      const pid = next++;
      state.started++;
      state.registered = { pid, url: `http://127.0.0.1:${4000 + pid}`, id: `srv_${pid}` };
      return { command: command.join('\0'), pid, ended: false };
    },
    stop: async () => {
      state.stopped++;
      state.registered = undefined;
    },
    safeToStart: async () => !state.registered,
  };
  return { state, options };
}

test('a service Ignition did not start is never stopped', async () => {
  resetServiceOwnershipForTest();
  const { state, options } = machine();
  state.registered = { pid: 999, url: 'http://127.0.0.1:1234' };
  const endpoint = { url: state.registered.url } as never;
  assert.equal((await inspectOwnership(endpoint, options)).kind, 'external');
  await assert.rejects(restartManagedService(COMMAND, signal(), { ...options, endpoint }), /not started by this Ignition/);
  assert.equal(state.stopped, 0);
});

test('a service Ignition started is stopped and started once, however often it is asked for', async () => {
  resetServiceOwnershipForTest();
  const { state, options } = machine();
  const endpoint = await startService(COMMAND, signal(), options);
  assert.equal((await inspectOwnership(endpoint, options)).kind, 'managed');

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const first = restartManagedService(COMMAND, signal(), { ...options, endpoint, stop: () => gate.then(options.stop) });
  await assert.rejects(restartManagedService(COMMAND, signal(), { ...options, endpoint }), /already in progress/);
  release();
  const replaced = await first;
  assert.notEqual(replaced.url, endpoint.url);
  assert.equal(replaced.url, state.registered?.url);
  assert.deepEqual([state.stopped, state.started], [1, 2]);
  assert.equal((await inspectOwnership(replaced, options)).kind, 'managed', 'and can be restarted again');
});

test('a registered process that does not prove to be the service is not stopped', async () => {
  resetServiceOwnershipForTest();
  const { state, options } = machine();
  const endpoint = await startService(COMMAND, signal(), options);
  // It crashed, its registration stayed behind, and its process number may be another program's by now.
  state.answers = false;
  await assert.rejects(restartManagedService(COMMAND, signal(), { ...options, endpoint }), /nothing was stopped/);

  // It was replaced by another client between the first look and the answer.
  state.answers = true;
  const discover = async () => {
    state.registered = { pid: 7, url: 'http://127.0.0.1:7', id: 'srv_7' };
    return options.discover();
  };
  await assert.rejects(restartManagedService(COMMAND, signal(), { ...options, endpoint, discover }), /does not match/);
  assert.equal(state.stopped, 0);
});

test('a restart that was cancelled after the service stopped still starts it again', async () => {
  resetServiceOwnershipForTest();
  const { state, options } = machine();
  const endpoint = await startService(COMMAND, signal(), options);
  const cancel = new AbortController();
  const stop = async () => {
    await options.stop();
    cancel.abort();
  };
  const next = await restartManagedService(COMMAND, cancel.signal, { ...options, endpoint, stop });
  assert.equal(next.url, state.registered?.url);
  assert.equal((await inspectOwnership(next, options)).kind, 'managed');
});

test('a service another client started is not taken for one whose own start failed', async () => {
  resetServiceOwnershipForTest();
  const { state, options } = machine();
  state.registered = { pid: 999, url: 'http://127.0.0.1:1234' };
  const endpoint = await startService(COMMAND, signal(), { ...options, spawn: (command) => ({ command: command.join('\0'), ended: false }) });
  assert.equal((await inspectOwnership(endpoint, options)).kind, 'external');
});

test('a restart cancelled before anything was stopped stops nothing', async () => {
  resetServiceOwnershipForTest();
  const { state, options } = machine();
  const endpoint = await startService(COMMAND, signal(), options);
  await assert.rejects(restartManagedService(COMMAND, AbortSignal.abort(), { ...options, endpoint }), /cancelled/);
  assert.equal(state.stopped, 0);
});

test('classifyProviderError and formatOpenCodeFailure classify supported errors and redact secrets', () => {
  const rate = classifyProviderError({ status: 429, type: 'rate_limit', message: 'Too many requests' });
  assert.equal(rate.category, 'rate_limit');
  assert.equal(rate.status, 429);

  const auth = classifyProviderError({ status: 401, message: 'Invalid api_key=sk-1234567890abcdef12345678' });
  assert.equal(auth.category, 'auth');
  assert.equal(auth.message.includes('sk-1234567890'), false);

  const genericWithBody = formatOpenCodeFailure({
    type: 'provider',
    status: 502,
    message: 'Provider returned error',
    response: { body: JSON.stringify({ error: { message: 'Upstream gateway timeout with Authorization: Bearer secret123' } }) },
  });
  assert.match(genericWithBody, /HTTP 502/);
  assert.match(genericWithBody, /Upstream gateway timeout/);
  assert.equal(genericWithBody.includes('secret123'), false);

  // A key that a length limit would cut in two is still recognised.
  const long = formatOpenCodeFailure({ type: 'provider', status: 500, message: '', response: { body: `${'x '.repeat(100)}\u0020sk-${'FAKE'.repeat(60)}` } });
  assert.ok(!long.includes('FAKE'), long);

  const bareGeneric = formatOpenCodeFailure({ type: 'provider', message: 'Provider returned error' });
  assert.equal(bareGeneric, 'Provider rejection: Provider returned error');
});

test('session.retry.scheduled keeps session busy with countdown/attempt without emitting terminal failure cards', async () => {
  const { hub, chat, posted } = await readyHub();
  await chat.open('ses_1');
  posted.length = 0;

  const retryAt = Date.now() + 4000;
  hub.onEvent({
    type: 'session.retry.scheduled',
    data: {
      sessionID: 'ses_1',
      assistantMessageID: 'm1',
      attempt: 6,
      at: retryAt,
      error: { type: 'provider', status: 503, message: 'Provider returned error' },
    },
  });

  assert.equal(chat.state().busy, true);
  assert.deepEqual(chat.state().retry, {
    attempt: 6,
    at: retryAt,
    reason: 'Server-side failure (HTTP 503): Provider returned error',
  });
  assert.equal(posted.some((m) => m.type === 'item' && m.item.kind === 'notice' && m.item.tone === 'error'), false);
  // The report is meant to be shared, and what a provider says can quote anything.
  assert.match(hub.diagnostics(), /\[retry\] server HTTP 503/);
  assert.ok(!hub.diagnostics().includes('Provider returned error'));

  hub.onEvent({
    type: 'session.step.started',
    data: { sessionID: 'ses_1', assistantMessageID: 'm1', agent: 'plan', model: { providerID: 'opencode', id: 'mimo' } },
  });
  assert.equal(chat.state().retry, undefined);
  assert.equal(chat.state().continuingAfterRestart, undefined);
  hub.dispose();
});

test('what a restart would interrupt is counted once per chat', async () => {
  const waiting = [
    { id: 'msg_1', type: 'user', delivery: 'queue', payload: { text: 'one' } },
    { id: 'msg_2', type: 'user', delivery: 'queue', payload: { text: 'two' } },
  ];
  const { hub, client, chat } = await readyHub({ permissions: [{ id: 'per_1', sessionID: 'ses_1', action: 'shell', resources: ['ls'] }] });
  client.session.inbox.list = async () => waiting;
  hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'ses_1' } });
  hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'ses_2' } });
  client.session.active = async () => ({ ses_1: {}, ses_2: {} });
  await chat.open('ses_1');
  // The same chat open in a second place.
  await hub.createChat(() => {}).open('ses_1');
  assert.deepEqual(hub.serverActivitySummary(), {
    connectionStatus: 'ready',
    activeSessions: 2,
    pendingRequests: 1,
    queuedMessages: 2,
    imminentSchedules: 0,
    recovering: 0,
  });
  hub.dispose();
});

test('persisted service ownership survives extension reload while rejecting mismatched registrations', async () => {
  resetServiceOwnershipForTest();
  const backing = new Map<string, unknown>();
  const store = {
    get: <T>(k: string) => backing.get(k) as T | undefined,
    update: async (k: string, v: unknown) => void backing.set(k, v),
  };
  configureServiceOwnership(store);

  const reg = { pid: 2042, url: 'http://127.0.0.1:6042', id: 'srv_2042' };
  await startService(['opencode', 'serve', '--service'], new AbortController().signal, {
    spawn: (cmd) => ({ command: cmd.join('\0'), pid: 2042, ended: false }),
    discover: async () => ({ url: reg.url, auth: undefined }),
    registration: async () => reg,
  });

  // Simulate extension host reload: clear in-memory state, re-attach persisted store.
  resetServiceOwnershipForTest();
  configureServiceOwnership(store);
  const afterReload = await inspectOwnership({ url: reg.url, auth: undefined }, { registration: async () => reg });
  assert.equal(afterReload.kind, 'managed');

  const mismatched = await inspectOwnership(
    { url: reg.url, auth: undefined },
    { registration: async () => ({ pid: 9999, url: reg.url, id: 'srv_9999' }) },
  );
  assert.equal(mismatched.kind, 'external');

  // Another window restarted the service: what it stored is newer than what this one remembers.
  const newer = { pid: 3042, url: 'http://127.0.0.1:7042', id: 'srv_3042' };
  await startService(['opencode', 'serve', '--service'], new AbortController().signal, {
    spawn: (cmd) => ({ command: cmd.join('\0'), pid: 2042, ended: false }),
    discover: async () => ({ url: reg.url, auth: undefined }),
    registration: async () => reg,
  });
  backing.set('managedService', newer);
  const elsewhere = await inspectOwnership({ url: newer.url, auth: undefined }, { registration: async () => newer });
  assert.equal(elsewhere.kind, 'managed');
  resetServiceOwnershipForTest();
});

test('assessUpdateStatus distinguishes restart-required, update-available, up-to-date, and non-local servers', () => {
  const restart = assessUpdateStatus({ running: '2.6.4', installed: '2.6.7', latest: '2.6.7', isLocalServer: true });
  assert.equal(restart.restartRequired, true);
  assert.equal(restart.tone, 'warning');

  const avail = assessUpdateStatus({ running: '2.6.7', installed: '2.6.7', latest: '2.7.0', isLocalServer: true });
  assert.equal(avail.restartRequired, false);
  assert.equal(avail.updateAvailable, true);
  assert.equal(avail.tone, 'info');

  const current = assessUpdateStatus({ running: '2.6.7', installed: '2.6.7', latest: '2.6.7', isLocalServer: true });
  assert.equal(current.restartRequired, false);
  assert.equal(current.updateAvailable, false);
  assert.equal(current.tone, 'neutral');

  const remote = assessUpdateStatus({ running: '2.6.4', installed: '2.6.7', latest: '2.6.7', isLocalServer: false });
  assert.equal(remote.restartRequired, false);
});

test('responseDuration includes retry delays between user prompt start and failed terminal notice', () => {
  const items: Item[] = [
    {
      kind: 'assistant',
      id: 'a1',
      agent: 'plan',
      model: { providerID: 'openrouter', id: 'glm' },
      parts: [],
      error: 'Rate limited',
      done: true,
      startedAt: 119_100,
      endedAt: 120_000,
    },
    {
      kind: 'notice',
      id: 'i1',
      tone: 'error',
      outcome: 'failed',
      text: 'Rate limited',
      at: 120_000,
    },
  ];
  // Final attempt took 0.9s (119_100..120_000), while full turn from user prompt (0..120_000) took 120s.
  assert.equal(responseDuration(items), 900);
  assert.equal(responseDuration(items, 0), 120_000);
});
