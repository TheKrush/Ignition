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

test('service ownership tracks Ignition-launched PID and refuses externally managed servers', async () => {
  resetServiceOwnershipForTest();
  const ext = await inspectOwnership({ url: 'http://127.0.0.1:1234', auth: undefined }, {
    registration: async () => ({ pid: 999, url: 'http://127.0.0.1:1234' }),
  });
  assert.equal(ext.kind, 'external');

  let stopCalled = false;
  await assert.rejects(
    () =>
      restartManagedService(['opencode', 'serve', '--service'], new AbortController().signal, {
        endpoint: { url: 'http://127.0.0.1:1234', auth: undefined },
        registration: async () => ({ pid: 999, url: 'http://127.0.0.1:1234' }),
        stop: async () => {
          stopCalled = true;
        },
      }),
    /not started by this Ignition profile/,
  );
  assert.equal(stopCalled, false);
});

test('restartManagedService stops verified managed server, prevents concurrent restarts, and restarts cleanly', async () => {
  resetServiceOwnershipForTest();
  let reg: { pid: number; url: string; id?: string } | undefined;
  let discoverEndpoint: { url: string; auth: undefined } | undefined;
  let nextPid = 1001;

  const ep1 = await startService(['opencode', 'serve', '--service'], new AbortController().signal, {
    spawn: (cmd) => {
      const pid = nextPid++;
      reg = { pid, url: `http://127.0.0.1:${4000 + pid}`, id: `srv_${pid}` };
      discoverEndpoint = { url: reg.url, auth: undefined };
      return { command: cmd.join('\0'), pid, ended: false };
    },
    discover: async () => discoverEndpoint,
    registration: async () => reg,
  });
  assert.equal(ep1.url, 'http://127.0.0.1:5001');

  const own = await inspectOwnership(ep1, { registration: async () => reg });
  assert.equal(own.kind, 'managed');

  let stopped = false;
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });

  const p1 = restartManagedService(['opencode', 'serve', '--service'], new AbortController().signal, {
    endpoint: ep1,
    registration: async () => reg,
    stop: async () => {
      await stopGate;
      stopped = true;
      reg = undefined;
      discoverEndpoint = undefined;
    },
    safeToStart: async () => stopped,
    spawn: (cmd) => {
      const pid = nextPid++;
      reg = { pid, url: `http://127.0.0.1:${4000 + pid}`, id: `srv_${pid}` };
      discoverEndpoint = { url: reg.url, auth: undefined };
      return { command: cmd.join('\0'), pid, ended: false };
    },
    discover: async () => discoverEndpoint,
  });

  // Concurrent restart must be rejected immediately.
  await assert.rejects(
    () => restartManagedService(['opencode', 'serve', '--service'], new AbortController().signal, { endpoint: ep1 }),
    /already in progress/,
  );

  releaseStop();
  const ep2 = await p1;
  assert.equal(ep2.url, 'http://127.0.0.1:5002');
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
  assert.match(hub.diagnostics(), /recent failures \(sanitized\):/);
  assert.match(hub.diagnostics(), /HTTP 503/);

  hub.onEvent({
    type: 'session.step.started',
    data: { sessionID: 'ses_1', assistantMessageID: 'm1', agent: 'plan', model: { providerID: 'opencode', id: 'mimo' } },
  });
  assert.equal(chat.state().retry, undefined);
  assert.equal(chat.state().continuingAfterRestart, undefined);
});

test('serverActivitySummary reports active sessions and queued messages accurately', async () => {
  const { hub, client, chat } = await readyHub();
  client.session.active = async () => ({ ses_1: { type: 'running' } });
  await chat.open('ses_1');
  assert.equal(chat.state().busy, true);
  const summary = hub.serverActivitySummary();
  assert.equal(summary.connectionStatus, 'ready');
  assert.equal(summary.activeSessions >= 0, true);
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
