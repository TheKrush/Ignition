import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  RECOVERY_CONTINUATION_TEXT,
  RECOVERY_MAX_ATTEMPTS,
  RECOVERY_MAX_TOTAL,
  RECOVERY_MAX_WINDOW_MS,
} from '../core/congestion';
import { ScheduleStore } from '../host/schedule-store';
import { Scheduler } from '../host/scheduler';
import { readyHub, until } from './fakes';

const GLM = { providerID: 'openrouter', id: 'z-ai/glm-5.3:free' };
const QWEN = { providerID: 'lmstudio', id: 'qwen' };
const GLM_MODEL = {
  providerID: 'openrouter',
  id: 'z-ai/glm-5.3:free',
  modelID: 'z-ai/glm-5.3:free',
  name: 'GLM-5.3 Free',
  enabled: true,
  variants: [],
};
const named = (calls: { method: string; input: any }[], method: string) =>
  calls.filter((call) => call.method === method).map((call) => call.input);
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function congestionBody(limitSource = 'upstream_provider_shared_pool', providerCode = 'overloaded') {
  return JSON.stringify({
    error: {
      message: 'Provider returned error',
      code: 429,
      metadata: {
        provider_name: 'Decart',
        is_byok: false,
        provider_error_code: providerCode,
        limit_source: limitSource,
        retry_after_seconds: 5,
        headers: { 'Retry-After': '5' },
        raw: 'z-ai/glm-5.3:free is temporarily rate-limited upstream.',
      },
    },
  });
}

function congestionError(overrides: Record<string, any> = {}) {
  return {
    type: 'provider.rate-limit',
    message: 'Provider returned error',
    status: 429,
    retryAfterMs: 5000,
    response: { body: congestionBody() },
    ...overrides,
  };
}

function fakeTimers(clock: { now: number }, random: { value: number }) {
  let next = 0;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  return {
    options: {
      now: () => clock.now,
      random: () => random.value,
      schedule: (fn: () => void, ms: number) => {
        const id = ++next;
        timers.set(id, { fn, ms });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      cancel: (handle: ReturnType<typeof setTimeout>) => {
        timers.delete(Number(handle));
      },
    },
    count: () => timers.size,
    delays: () => [...timers.values()].map((timer) => timer.ms),
    fire: () => {
      const first = timers.entries().next().value as [number, { fn: () => void; ms: number }] | undefined;
      if (!first) throw new Error('no pending timer');
      timers.delete(first[0]);
      first[1].fn();
      return first[1].ms;
    },
  };
}

async function setup() {
  const clock = { now: 1_000_000 };
  const random = { value: 0 };
  const timers = fakeTimers(clock, random);
  const base = await readyHub(
    { info: { model: GLM, agent: 'plan', location: { directory: '/work' } }, models: [GLM_MODEL] },
    [],
    timers.options,
  );
  await base.chat.open('ses_1');
  return { ...base, clock, random, timers };
}

async function enable(chat: { handle(message: unknown): Promise<void> }) {
  await chat.handle({ type: 'setCongestionRecovery', enabled: true });
}

let assistant = 0;
function failExecution(
  hub: Awaited<ReturnType<typeof setup>>['hub'],
  options: { sessionID?: string; model?: any; agent?: string; error?: any; finish?: string } = {},
) {
  const sessionID = options.sessionID ?? 'ses_1';
  hub.onEvent({ type: 'session.execution.started', data: { sessionID } });
  hub.onEvent({
    type: 'session.step.started',
    data: { sessionID, assistantMessageID: `a${++assistant}`, agent: options.agent ?? 'plan', model: options.model ?? GLM },
  });
  if (options.finish) {
    hub.onEvent({ type: 'session.step.ended', data: { sessionID, assistantMessageID: `a${assistant}`, finish: options.finish } });
  }
  hub.onEvent({ type: 'session.execution.failed', data: { sessionID, error: options.error ?? congestionError() } });
}

test('recovery is disabled by default and does nothing until explicitly enabled', async () => {
  const { chat, hub, calls, timers } = await setup();
  try {
    assert.deepEqual(chat.state().recovery, { enabled: false });
    failExecution(hub);
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: false });
    assert.equal(timers.count(), 0);
    assert.equal(named(calls, 'session.synthetic').length, 0);
    assert.equal(named(calls, 'session.prompt').length, 0);
  } finally {
    hub.dispose();
  }
});

test('recovery is per conversation and exact structured classification is required', async () => {
  const { chat, hub, calls, timers } = await setup();
  try {
    await enable(chat);
    assert.equal(chat.state().recovery?.enabled, true);

    for (const error of [
      congestionError({ status: 402 }),
      congestionError({ response: { body: congestionBody('openrouter_credits') } }),
      congestionError({ response: { body: congestionBody('upstream_provider_shared_pool', 'overloaded_error') } }),
      congestionError({ response: { body: '{"error":{"code":429,"metadata":{"limit_source":"upstream_provider_shared_pool","provider_error_code":"overloaded"}' } }),
      congestionError({ retryAfterMs: 0 }),
      congestionError({ retryAfterMs: undefined }),
    ]) {
      failExecution(hub, { error });
      assert.equal(hub.recovery.view('ses_1').waiting, undefined, JSON.stringify(error).slice(0, 120));
      assert.equal(timers.count(), 0);
      assert.equal(named(calls, 'session.synthetic').length, 0);
    }

    failExecution(hub, { model: QWEN });
    assert.equal(hub.recovery.view('ses_1').waiting, undefined);
    assert.equal(timers.count(), 0);
    assert.equal(named(calls, 'session.synthetic').length, 0);
  } finally {
    hub.dispose();
  }
});

test('repeated eligible congestion failures schedule provider-timed synthetic continuations', async () => {
  const { chat, hub, calls, timers, clock, random } = await setup();
  try {
    await enable(chat);
    failExecution(hub);
    assert.deepEqual(hub.recovery.view('ses_1').waiting, { attempt: 1, at: clock.now + 5000 });
    assert.deepEqual(timers.delays(), [5000]);
    assert.equal(named(calls, 'session.synthetic').length, 0);

    timers.fire();
    await until(() => named(calls, 'session.synthetic').length === 1);
    const first = named(calls, 'session.synthetic')[0];
    assert.equal(first.sessionID, 'ses_1');
    assert.equal(first.text, RECOVERY_CONTINUATION_TEXT);
    assert.match(first.id, /^msg_/);
    assert.deepEqual(first.metadata, { ignition: { congestionRecovery: true, attempt: 1, total: 1 } });
    assert.equal(named(calls, 'session.prompt').length, 0, 'the original prompt is never resent');
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: true, continuing: { attempt: 1 } });

    random.value = 0.5;
    failExecution(hub);
    assert.deepEqual(hub.recovery.view('ses_1').waiting, { attempt: 2, at: clock.now + 5500 });
    assert.deepEqual(timers.delays(), [5500]);
    timers.fire();
    await until(() => named(calls, 'session.synthetic').length === 2);
    const second = named(calls, 'session.synthetic')[1];
    assert.notEqual(second.id, first.id);
    assert.equal(second.metadata.ignition.attempt, 2);
    assert.equal(named(calls, 'session.prompt').length, 0);
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: true, continuing: { attempt: 2 } });
  } finally {
    hub.dispose();
  }
});

test('provider timing is capped and jitter is bounded in the scheduled wait', async () => {
  const { chat, hub, timers, clock, random } = await setup();
  try {
    await enable(chat);
    random.value = 0.9999999999999999;
    failExecution(hub, { error: congestionError({ retryAfterMs: 5000 }) });
    assert.deepEqual(timers.delays(), [5999]);
    assert.equal(hub.recovery.view('ses_1').waiting?.at, clock.now + 5999);
    hub.recovery.cancel('ses_1');

    await enable(chat);
    failExecution(hub, { error: congestionError({ retryAfterMs: 1_200_000 }) });
    assert.deepEqual(timers.delays(), []);
    assert.match(hub.recovery.view('ses_1').stopped ?? '', /exceeds 15 minutes/);
  } finally {
    hub.dispose();
  }
});

test('recovery stops after the bounded attempt count and after the bounded time window', async () => {
  const { chat, hub, calls, timers, clock } = await setup();
  try {
    await enable(chat);
    for (let attempt = 1; attempt <= RECOVERY_MAX_ATTEMPTS; attempt++) {
      failExecution(hub);
      assert.equal(hub.recovery.view('ses_1').waiting?.attempt, attempt);
      timers.fire();
      await until(() => named(calls, 'session.synthetic').length === attempt && hub.recovery.view('ses_1').continuing?.attempt === attempt);
    }
    failExecution(hub);
    const exhausted = hub.recovery.view('ses_1');
    assert.equal(exhausted.enabled, true);
    assert.equal(exhausted.waiting, undefined);
    assert.match(exhausted.stopped ?? '', /attempt limit/);
    assert.equal(timers.count(), 0);
    assert.equal(named(calls, 'session.synthetic').length, RECOVERY_MAX_ATTEMPTS);
    await chat.handle({ type: 'dismissCongestionRecovery' });
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: true });
    assert.equal(timers.count(), 0);
    await chat.send('new work');
    failExecution(hub);
    assert.equal(hub.recovery.view('ses_1').waiting?.attempt, 1);
  } finally {
    hub.dispose();
  }

  const second = await setup();
  try {
    await enable(second.chat);
    failExecution(second.hub);
    second.timers.fire();
    await until(() => named(second.calls, 'session.synthetic').length === 1);
    second.clock.now += RECOVERY_MAX_WINDOW_MS;
    failExecution(second.hub);
    const expired = second.hub.recovery.view('ses_1');
    assert.equal(expired.enabled, true);
    assert.equal(expired.waiting, undefined);
    assert.match(expired.stopped ?? '', /time limit/);
    assert.equal(second.timers.count(), 0);
  } finally {
    second.hub.dispose();
  }
});

test('completed model steps renew the inactivity and consecutive budgets but never the total ceiling', async () => {
  const { chat, hub, calls, timers, clock } = await setup();
  try {
    await enable(chat);
    failExecution(hub);
    for (let total = 1; total <= RECOVERY_MAX_TOTAL; total++) {
      assert.equal(hub.recovery.view('ses_1').waiting?.attempt, 1);
      timers.fire();
      await until(() => named(calls, 'session.synthetic').length === total);
      assert.equal(named(calls, 'session.synthetic')[total - 1].metadata.ignition.total, total);
      clock.now += RECOVERY_MAX_WINDOW_MS - 1000;
      failExecution(hub, { finish: total % 2 ? 'tool-calls' : 'stop' });
    }
    assert.match(hub.recovery.view('ses_1').stopped ?? '', /overall limit/);
    assert.equal(timers.count(), 0);
    failExecution(hub);
    assert.equal(hub.recovery.view('ses_1').waiting?.attempt, 1);
  } finally {
    hub.dispose();
  }
});

test('only the current successful assistant step counts, and replayed terminal events cannot rearm recovery', async () => {
  const { chat, hub, calls, timers } = await setup();
  try {
    await enable(chat);
    failExecution(hub);
    timers.fire();
    await until(() => named(calls, 'session.synthetic').length === 1);
    const data = { sessionID: 'ses_1', assistantMessageID: 'current', model: GLM, agent: 'plan' };
    hub.onEvent({ type: 'session.execution.started', data, durable: { seq: 20 } });
    hub.onEvent({ type: 'session.step.started', data, durable: { seq: 21 } });
    for (const type of ['session.text.delta', 'session.step.streamed', 'session.tool.success', 'session.retry.scheduled']) {
      hub.onEvent({ type, data: { ...data, finish: 'stop', error: congestionError() } });
    }
    hub.onEvent({ type: 'session.step.ended', data: { ...data, finish: 'error' } });
    hub.onEvent({ type: 'session.step.ended', data: { ...data, assistantMessageID: 'old', finish: 'stop' } });
    hub.onEvent({ type: 'session.step.ended', data: { ...data, sessionID: 'child', finish: 'tool-calls' } });
    hub.onEvent({ type: 'session.execution.failed', data: { ...data, error: congestionError() }, durable: { seq: 19 } });
    assert.equal(timers.count(), 0);
    hub.onEvent({ type: 'session.execution.failed', data: { ...data, error: congestionError() }, durable: { seq: 22 } });
    assert.equal(hub.recovery.view('ses_1').waiting?.attempt, 2);
  } finally {
    hub.dispose();
  }
});

test('the recovery window is enforced on the timer and when a second wait would cross it', async () => {
  const first = await setup();
  try {
    await enable(first.chat);
    failExecution(first.hub);
    first.timers.fire();
    await until(() => named(first.calls, 'session.synthetic').length === 1);
    first.clock.now += RECOVERY_MAX_WINDOW_MS - 1000;
    failExecution(first.hub);
    const view = first.hub.recovery.view('ses_1');
    assert.equal(view.enabled, true);
    assert.equal(view.waiting, undefined);
    assert.match(view.stopped ?? '', /time limit/);
    assert.equal(first.timers.count(), 0);
    assert.equal(named(first.calls, 'session.synthetic').length, 1);
  } finally {
    first.hub.dispose();
  }

  const second = await setup();
  try {
    await enable(second.chat);
    failExecution(second.hub);
    assert.equal(second.timers.count(), 1);
    second.clock.now += RECOVERY_MAX_WINDOW_MS;
    second.timers.fire();
    await until(() => !!second.hub.recovery.view('ses_1').stopped);
    assert.match(second.hub.recovery.view('ses_1').stopped ?? '', /time limit/);
    assert.equal(named(second.calls, 'session.synthetic').length, 0);
    assert.equal(second.timers.count(), 0);
  } finally {
    second.hub.dispose();
  }

  const third = await setup();
  try {
    await enable(third.chat);
    failExecution(third.hub);
    await settle();
    const original = third.client.session.get;
    third.client.session.get = async (input: any) => {
      const result = await original(input);
      third.clock.now += RECOVERY_MAX_WINDOW_MS;
      return result;
    };
    third.timers.fire();
    await until(() => !!third.hub.recovery.view('ses_1').stopped);
    assert.match(third.hub.recovery.view('ses_1').stopped ?? '', /time limit/);
    assert.equal(named(third.calls, 'session.synthetic').length, 0);
    assert.equal(third.timers.count(), 0);
  } finally {
    third.hub.dispose();
  }
});

test('a duplicate failure while a continuation is tracked but not started cannot arm another wait', async () => {
  const { chat, hub, calls, timers } = await setup();
  try {
    await enable(chat);
    failExecution(hub);
    timers.fire();
    await until(() => named(calls, 'session.synthetic').length === 1);
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: true, continuing: { attempt: 1 } });
    hub.onEvent({ type: 'session.execution.failed', data: { sessionID: 'ses_1', error: congestionError() } });
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: true, continuing: { attempt: 1 } });
    assert.equal(timers.count(), 0);
    assert.equal(named(calls, 'session.synthetic').length, 1);
  } finally {
    hub.dispose();
  }
});

test('disabling or cancelling an active continuation interrupts it, including during submission', async () => {
  const { chat, hub, client, calls, timers } = await setup();
  try {
    await enable(chat);
    failExecution(hub);
    const reply = deferred<any>();
    client.session.synthetic = async (input: any) => {
      calls.push({ method: 'session.synthetic', input });
      return reply.promise;
    };
    timers.fire();
    await until(() => named(calls, 'session.synthetic').length === 1);
    assert.equal(hub.recovery.view('ses_1').continuing?.attempt, 1);
    await chat.handle({ type: 'setCongestionRecovery', enabled: false });
    const stopped = hub.recovery.view('ses_1');
    assert.equal(stopped.enabled, false);
    assert.equal(stopped.continuing, undefined);
    assert.match(stopped.stopped ?? '', /turned off/);
    assert.equal(named(calls, 'session.interrupt').length, 1);
    reply.resolve({ id: named(calls, 'session.synthetic')[0].id, sessionID: 'ses_1' });
    await until(() => named(calls, 'session.interrupt').length >= 2);
    assert.equal(hub.recovery.view('ses_1').continuing, undefined);
    assert.equal(hub.recovery.view('ses_1').enabled, false);
    assert.match(hub.recovery.view('ses_1').stopped ?? '', /cancelled while submitting/);
    assert.equal(named(calls, 'session.inbox.cancel').length, 1);
    assert.equal(named(calls, 'session.synthetic').length, 1);
    assert.equal(timers.count(), 0);
  } finally {
    hub.dispose();
  }
});

test('a success arriving before the deferred synthetic response resolves does not interrupt or rewrite the notice', async () => {
  const { chat, hub, client, calls, timers } = await setup();
  try {
    await enable(chat);
    failExecution(hub);
    const reply = deferred<any>();
    client.session.synthetic = async (input: any) => {
      calls.push({ method: 'session.synthetic', input });
      return reply.promise;
    };
    timers.fire();
    await until(() => named(calls, 'session.synthetic').length === 1);
    hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'ses_1' } });
    hub.onEvent({
      type: 'session.step.started',
      data: { sessionID: 'ses_1', assistantMessageID: 'a-early-success', agent: 'plan', model: GLM },
    });
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: true });
    reply.resolve({ id: named(calls, 'session.synthetic')[0].id, sessionID: 'ses_1' });
    await settle();
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: true });
    assert.equal(named(calls, 'session.interrupt').length, 0);
    assert.equal(named(calls, 'session.inbox.cancel').length, 0);
    assert.equal(named(calls, 'session.synthetic').length, 1);
    assert.equal(timers.count(), 0);
  } finally {
    hub.dispose();
  }
});

test('a route change between timer fire and accepted continuation stops recovery', async () => {
  const { chat, hub, client, calls, timers } = await setup();
  try {
    await enable(chat);
    failExecution(hub);
    const reply = deferred<any>();
    client.session.synthetic = async (input: any) => {
      calls.push({ method: 'session.synthetic', input });
      return reply.promise;
    };
    timers.fire();
    await until(() => named(calls, 'session.synthetic').length === 1);
    hub.onEvent({ type: 'session.model.selected', data: { sessionID: 'ses_1', model: { ...GLM, variant: 'high' } } });
    const stopped = hub.recovery.view('ses_1');
    assert.equal(stopped.enabled, false);
    assert.match(stopped.stopped ?? '', /reasoning effort/);
    reply.resolve({ id: named(calls, 'session.synthetic')[0].id, sessionID: 'ses_1' });
    await settle();
    assert.equal(hub.recovery.view('ses_1').enabled, false);
    assert.equal(named(calls, 'session.synthetic').length, 1);
    assert.equal(timers.count(), 0);
  } finally {
    hub.dispose();
  }
});

test('revalidation stops before synthetic when the conversation changed while waiting', async () => {
  const cases: Array<[string, RegExp, (client: any, info: any) => void]> = [
    ['model or effort changed', /model or reasoning effort/, (client, info) => {
      client.session.get = async () => ({ ...(await info()), model: { ...GLM, variant: 'high' } });
    }],
    ['agent changed', /agent changed/, (client, info) => {
      client.session.get = async () => ({ ...(await info()), agent: 'free' });
    }],
    ['staged revert', /staged revert/, (client, info) => {
      client.session.get = async () => ({ ...(await info()), revert: { messageID: 'm1' } });
    }],
    ['moved folder', /moved to another folder/, (client, info) => {
      client.session.get = async () => ({ ...(await info()), location: { directory: '/elsewhere' } });
    }],
    ['identity changed', /identity changed/, (client, info) => {
      client.session.get = async () => ({ ...(await info()), id: 'ses_other' });
    }],
    ['already running', /already running/, (client) => {
      client.session.active = async () => ({ ses_1: {} });
    }],
    ['queued inbox work', /waiting work is already queued/, (client) => {
      client.session.inbox.list = async () => [{ id: 'u1', type: 'user', delivery: 'queue', payload: { text: 'later' } }];
    }],
  ];
  for (const [name, reason, mutate] of cases) {
    const { chat, hub, client, calls, timers } = await setup();
    try {
      const original = client.session.get;
      const info = async () => {
        const value = await original({ sessionID: 'ses_1' });
        return { ...value, id: 'ses_1', model: GLM, agent: 'plan', location: { directory: '/work' } };
      };
      await enable(chat);
      failExecution(hub);
      await settle();
      mutate(client, info);
      if (name === 'already running' || name === 'queued inbox work') {
        // Keep session.get consistent when a case overrides only active/inbox.
        client.session.get = info;
      }
      timers.fire();
      await until(() => !!hub.recovery.view('ses_1').stopped);
      assert.match(hub.recovery.view('ses_1').stopped ?? '', reason, name);
      assert.equal(hub.recovery.view('ses_1').enabled, false, name);
      assert.equal(named(calls, 'session.synthetic').length, 0, name);
      assert.equal(timers.count(), 0, name);
    } finally {
      hub.dispose();
    }
  }
});

test('an unexpected accepted continuation record and an accepted continuation without events are handled', async () => {
  const first = await setup();
  try {
    await enable(first.chat);
    failExecution(first.hub);
    first.client.session.synthetic = async (input: any) => {
      first.calls.push({ method: 'session.synthetic', input });
      return { id: input.id, sessionID: 'ses_other' };
    };
    first.timers.fire();
    await until(() => !!first.hub.recovery.view('ses_1').stopped);
    assert.match(first.hub.recovery.view('ses_1').stopped ?? '', /unexpected continuation/);
    assert.equal(first.hub.recovery.view('ses_1').enabled, false);
    assert.equal(first.timers.count(), 0);
  } finally {
    first.hub.dispose();
  }

  const second = await setup();
  try {
    await enable(second.chat);
    failExecution(second.hub);
    second.timers.fire();
    await until(() => named(second.calls, 'session.synthetic').length === 1);
    assert.deepEqual(second.hub.recovery.view('ses_1'), { enabled: true, continuing: { attempt: 1 } });
    assert.equal(second.hub.recovery.isBusy('ses_1'), true);
    assert.equal(second.timers.count(), 0);
    await second.chat.stop();
    assert.equal(second.hub.recovery.isBusy('ses_1'), false);
    assert.equal(second.hub.recovery.view('ses_1').enabled, false);
    assert.equal(named(second.calls, 'session.interrupt').length, 1);
    assert.equal(named(second.calls, 'session.synthetic').length, 1);
  } finally {
    second.hub.dispose();
  }
});

test('a failed switch to another tab releases the previous conversation recovery', async () => {
  const { chat, hub, client, timers } = await setup();
  try {
    await enable(chat);
    failExecution(hub);
    assert.equal(timers.count(), 1);
    const original = client.session.get;
    client.session.get = async (input: any) => {
      if (input.sessionID === 'ses_2') throw new Error('cannot load');
      return original(input);
    };
    await chat.open('ses_2');
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: false });
    assert.equal(timers.count(), 0);
  } finally {
    hub.dispose();
  }
});

test('a successful continuation clears recovery while keeping the conversation opt-in', async () => {
  const { chat, hub, calls, timers } = await setup();
  try {
    await enable(chat);
    failExecution(hub);
    timers.fire();
    await until(() => named(calls, 'session.synthetic').length === 1);
    hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'ses_1' } });
    hub.onEvent({
      type: 'session.step.started',
      data: { sessionID: 'ses_1', assistantMessageID: 'a-ok', agent: 'plan', model: GLM },
    });
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: true });
    assert.equal(chat.state().recovery?.enabled, true);
    assert.equal(timers.count(), 0);
    assert.equal(named(calls, 'session.synthetic').length, 1);

    failExecution(hub);
    assert.equal(hub.recovery.view('ses_1').waiting?.attempt, 1);
  } finally {
    hub.dispose();
  }
});

test('cancelling a wait, turning recovery off, and stopping an active continuation end recovery', async () => {
  const { chat, hub, calls, timers } = await setup();
  try {
    await enable(chat);
    failExecution(hub);
    await chat.handle({ type: 'cancelCongestionRecovery' });
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: false, stopped: 'Recovery stopped: cancelled.' });
    assert.equal(timers.count(), 0);
    await settle();
    assert.equal(named(calls, 'session.synthetic').length, 0);

    await enable(chat);
    failExecution(hub);
    await chat.handle({ type: 'setCongestionRecovery', enabled: false });
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: false, stopped: 'Recovery stopped: turned off.' });
    assert.equal(timers.count(), 0);

    await enable(chat);
    failExecution(hub);
    timers.fire();
    await until(() => named(calls, 'session.synthetic').length === 1);
    await chat.stop();
    const stopped = hub.recovery.view('ses_1');
    assert.equal(stopped.enabled, false);
    assert.equal(stopped.continuing, undefined);
    assert.match(stopped.stopped ?? '', /stopped by you/);
    assert.equal(named(calls, 'session.interrupt').length, 1);
    assert.equal(named(calls, 'session.synthetic').length, 1);
  } finally {
    hub.dispose();
  }
});

test('duplicate and late failure events cannot create duplicate or reactivated recovery', async () => {
  const { chat, hub, calls, timers } = await setup();
  try {
    await enable(chat);
    failExecution(hub);
    hub.onEvent({ type: 'session.execution.failed', data: { sessionID: 'ses_1', error: congestionError() } });
    assert.equal(timers.count(), 1);
    assert.equal(hub.recovery.view('ses_1').waiting?.attempt, 1);
    timers.fire();
    await until(() => named(calls, 'session.synthetic').length === 1);
    await chat.handle({ type: 'cancelCongestionRecovery' });
    hub.onEvent({ type: 'session.execution.failed', data: { sessionID: 'ses_1', error: congestionError() } });
    hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'ses_1' } });
    hub.onEvent({ type: 'session.execution.failed', data: { sessionID: 'ses_1', error: congestionError() } });
    assert.equal(timers.count(), 0);
    assert.equal(hub.recovery.view('ses_1').waiting, undefined);
    assert.equal(named(calls, 'session.synthetic').length, 1);
  } finally {
    hub.dispose();
  }
});

test('manual input, queued input, and route changes stop recovery without continuing', async () => {
  const { chat, hub, calls, timers } = await setup();
  try {
    await enable(chat);
    failExecution(hub);
    hub.onEvent({
      type: 'session.inbox.enqueued',
      data: { sessionID: 'ses_1', inboxID: 'u1', item: { type: 'user', delivery: 'queue', payload: { text: 'manual' } } },
    });
    assert.equal(hub.recovery.view('ses_1').enabled, false);
    assert.equal(hub.recovery.view('ses_1').waiting, undefined);
    assert.match(hub.recovery.view('ses_1').stopped ?? '', /user input/);
    assert.equal(timers.count(), 0);
    assert.equal(chat.hasQueuedInput, true, 'queued user work is preserved');
    hub.onEvent({ type: 'session.inbox.delivered', data: { sessionID: 'ses_1', inboxID: 'u1' } });

    await enable(chat);
    hub.onEvent({
      type: 'session.inbox.enqueued',
      data: { sessionID: 'ses_1', inboxID: 'u2', item: { type: 'user', delivery: 'queue', payload: { text: 'next' } } },
    });
    failExecution(hub);
    assert.equal(hub.recovery.view('ses_1').enabled, false);
    assert.match(hub.recovery.view('ses_1').stopped ?? '', /queued user message/);
    assert.equal(timers.count(), 0);
    assert.equal(named(calls, 'session.synthetic').length, 0);
    hub.onEvent({ type: 'session.inbox.delivered', data: { sessionID: 'ses_1', inboxID: 'u2' } });

    await enable(chat);
    failExecution(hub);
    hub.onEvent({
      type: 'session.model.selected',
      data: { sessionID: 'ses_1', model: { ...GLM, variant: 'high' } },
    });
    assert.equal(hub.recovery.view('ses_1').enabled, false);
    assert.match(hub.recovery.view('ses_1').stopped ?? '', /reasoning effort/);
    assert.equal(timers.count(), 0);

    await enable(chat);
    failExecution(hub);
    hub.onEvent({ type: 'session.agent.selected', data: { sessionID: 'ses_1', agent: 'free' } });
    assert.equal(hub.recovery.view('ses_1').enabled, false);
    assert.match(hub.recovery.view('ses_1').stopped ?? '', /agent changed/);
    assert.equal(timers.count(), 0);
    await settle();
    assert.equal(named(calls, 'session.synthetic').length, 0);
  } finally {
    hub.dispose();
  }
});

test('session replacement, reversion, deletion, and host disposal stop recovery', async () => {
  const { chat, hub, client, calls, timers } = await setup();
  try {
    const originalGet = client.session.get;
    client.session.get = async (input: any) => ({ ...(await originalGet(input)), id: input.sessionID });
    await enable(chat);
    failExecution(hub);
    assert.equal(timers.count(), 1);
    await chat.open('ses_2');
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: false });
    assert.equal(timers.count(), 0);
    assert.equal(named(calls, 'session.synthetic').length, 0);

    await chat.open('ses_1');
    await enable(chat);
    failExecution(hub);
    hub.onEvent({ type: 'session.revert.staged', data: { sessionID: 'ses_1', revert: { messageID: 'm1' } } });
    assert.equal(hub.recovery.view('ses_1').enabled, false);
    assert.match(hub.recovery.view('ses_1').stopped ?? '', /staged revert/);
    assert.equal(timers.count(), 0);

    hub.onEvent({ type: 'session.revert.cleared', data: { sessionID: 'ses_1' } });
    await enable(chat);
    failExecution(hub);
    if (timers.count()) timers.fire();
    hub.onEvent({ type: 'session.deleted', data: { sessionID: 'ses_1' } });
    assert.deepEqual(hub.recovery.view('ses_1'), { enabled: false });
    assert.equal(timers.count(), 0);
  } finally {
    hub.dispose();
  }
});

test('an uncertain synthetic submission stops recovery without duplicate delivery', async () => {
  const { chat, hub, client, calls, timers } = await setup();
  try {
    client.session.synthetic = async (input: any) => {
      calls.push({ method: 'session.synthetic', input });
      throw new Error('network lost');
    };
    await enable(chat);
    failExecution(hub);
    timers.fire();
    await until(() => !!hub.recovery.view('ses_1').stopped);
    const view = hub.recovery.view('ses_1');
    assert.equal(view.enabled, false);
    assert.equal(view.continuing, undefined);
    assert.match(view.stopped ?? '', /not known whether the continuation was delivered/);
    assert.equal(named(calls, 'session.synthetic').length, 1);
    assert.equal(timers.count(), 0);
    await settle();
    assert.equal(named(calls, 'session.synthetic').length, 1);
  } finally {
    hub.dispose();
  }
});

test('a refused synthetic submission stops recovery with a clear refusal', async () => {
  const { chat, hub, client, calls, timers } = await setup();
  try {
    client.session.synthetic = async (input: any) => {
      calls.push({ method: 'session.synthetic', input });
      throw Object.assign(new Error('rejected'), { _tag: 'InvalidRequestError' });
    };
    await enable(chat);
    failExecution(hub);
    timers.fire();
    await until(() => !!hub.recovery.view('ses_1').stopped);
    const view = hub.recovery.view('ses_1');
    assert.equal(view.enabled, false);
    assert.match(view.stopped ?? '', /refused/);
    assert.equal(named(calls, 'session.synthetic').length, 1);
    assert.equal(timers.count(), 0);
  } finally {
    hub.dispose();
  }
});

test('a disabled conversation can rearm after reconnecting to a replacement event stream', async () => {
  const { chat, hub, client, timers } = await setup();
  try {
    await enable(chat);
    const data = { sessionID: 'ses_1', model: GLM, agent: 'plan', assistantMessageID: 'step' };
    hub.onEvent({ type: 'session.step.started', data, durable: { seq: 100 } });
    await chat.handle({ type: 'setCongestionRecovery', enabled: false });
    hub.onStatus('connecting');
    hub.onStatus('ready');
    await hub.onReady(client);
    await enable(chat);
    hub.onEvent({ type: 'session.execution.started', data, durable: { seq: 1 } });
    hub.onEvent({ type: 'session.step.started', data, durable: { seq: 2 } });
    hub.onEvent({ type: 'session.execution.failed', data: { ...data, error: congestionError() }, durable: { seq: 3 } });
    assert.equal(timers.count(), 1);
  } finally {
    hub.dispose();
  }
});

test('connection loss and host disposal disarm recovery, and multiple tabs share one controller', async () => {
  const { chat, hub, client, calls, timers, posted } = await setup();
  const second = hub.createChat((message) => posted.push(message));
  try {
    await second.open('ses_1');
    await enable(chat);
    assert.equal(second.state().recovery?.enabled, true);
    failExecution(hub);
    assert.equal(timers.count(), 1);
    timers.fire();
    await until(() => named(calls, 'session.synthetic').length === 1);
    assert.equal(named(calls, 'session.synthetic').length, 1, 'one shared controller prevents duplicate submissions');

    hub.onStatus('connecting', 'lost');
    assert.equal(hub.recovery.view('ses_1').enabled, false);
    assert.equal(hub.recovery.view('ses_1').continuing, undefined);
    assert.match(hub.recovery.view('ses_1').stopped ?? '', /disconnected/);
    assert.equal(timers.count(), 0);

    hub.onStatus('ready', '2.7.0');
    await hub.onReady(client);
    assert.equal(hub.recovery.view('ses_1').enabled, false, 'reconnect never resumes recovery automatically');
    await enable(chat);
    failExecution(hub);
    assert.equal(timers.count(), 1);
    hub.dispose();
    assert.equal(timers.count(), 0);
  } finally {
    hub.dispose();
  }
});

const directories: string[] = [];
after(async () => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
});

test('scheduler waits for recovery and a scheduled execution gets a fresh budget after exhaustion', async () => {
  const clock = { now: 1_800_000_000_000 };
  const random = { value: 0 };
  const timers = fakeTimers(clock, random);
  const base = await readyHub(
    { info: { model: GLM, agent: 'plan', location: { directory: '/work' } }, models: [GLM_MODEL] },
    [],
    timers.options,
  );
  const directory = await mkdtemp(join(tmpdir(), 'ignition-recovery-'));
  directories.push(directory);
  const scheduler = new Scheduler(base.hub, new ScheduleStore(directory), { now: () => clock.now });
  try {
    await base.chat.open('ses_1');
    await enable(base.chat);
    failExecution(base.hub);
    assert.equal(await scheduler.create('ses_1', 'scheduled prompt', clock.now + RECOVERY_MAX_WINDOW_MS), undefined);
    clock.now += RECOVERY_MAX_WINDOW_MS;
    assert.equal(base.hub.recovery.isBusy('ses_1'), true);
    await scheduler.tick();
    assert.equal(named(base.calls, 'session.prompt').length, 0);
    assert.equal(scheduler.list()[0].status, 'waiting');

    timers.fire();
    assert.match(base.hub.recovery.view('ses_1').stopped ?? '', /time limit/);
    assert.equal(base.hub.recovery.isBusy('ses_1'), false);
    await scheduler.tick();
    assert.equal(named(base.calls, 'session.prompt').length, 1);
    assert.equal(scheduler.list()[0].status, 'submitted');
    failExecution(base.hub);
    assert.equal(base.hub.recovery.view('ses_1').waiting?.attempt, 1);
  } finally {
    scheduler.dispose();
    base.hub.dispose();
  }
});
