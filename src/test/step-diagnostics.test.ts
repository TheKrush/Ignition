import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StepDiagnostics, STEP_MAX_BYTES, type StepRow } from '../host/step-diagnostics';
import { readyHub, until } from './fakes';

const GLM = { providerID: 'openrouter', id: 'z-ai/glm-5.3:free' };
const QWEN = { providerID: 'lmstudio', id: 'qwen' };
const USAGE = {
  window: { measured: 12000, limit: 60000, compactionTrigger: 50000 },
  cache: { last: { input: 100, cacheRead: 10, cacheWrite: 5 } },
};

/** A scripted experimental.contextUsage: records every pulled session id like the rest of the fake client. */
function contextUsage(usage: unknown = USAGE, calls: { method: string; input: any }[] = []) {
  return {
    experimental: {
      session: {
        contextUsage: async (input: any) => {
          calls.push({ method: 'experimental.session.contextUsage', input });
          return typeof usage === 'function' ? (usage as (input: any) => unknown)(input) : usage;
        },
      },
    },
  };
}

function congestionBody(raw = 'z-ai/glm-5.3:free is temporarily rate-limited upstream.') {
  return JSON.stringify({
    error: {
      message: 'Provider returned error',
      code: 429,
      metadata: {
        provider_name: 'Decart',
        is_byok: false,
        provider_error_code: 'overloaded',
        limit_source: 'upstream_provider_shared_pool',
        retry_after_seconds: 5,
        headers: { 'Retry-After': '5' },
        raw,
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

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const rowsOf = async (directory: string): Promise<StepRow[]> => {
  const file = join(directory, 'records.json');
  await until(() => existsSync(file));
  return JSON.parse(await readFile(file, 'utf8')) as StepRow[];
};
/** Reads once at least `count` rows have landed, so later reads never see a stale snapshot. */
const rowsWhen = async (directory: string, count: number): Promise<StepRow[]> => {
  const file = join(directory, 'records.json');
  let rows: StepRow[] = [];
  await until(() => {
    if (!existsSync(file)) return false;
    try { rows = JSON.parse(readFileSync(file, 'utf8')) as StepRow[]; } catch { return false; }
    return rows.length >= count;
  });
  return rows;
};
const allowlist = new Set([
  'at', 'session', 'kind', 'route', 'model', 'agent', 'errorClass', 'status', 'retryAttempt', 'waitMs', 'context', 'elapsedMs', 'recovery',
]);

/** The same scripted event sequence for every run of the default-off comparison. */
function feed(hub: { onEvent(event: any): void }): void {
  hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'ses_1' } });
  hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: GLM } });
  hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
  hub.onEvent({ type: 'session.execution.failed', data: { sessionID: 'ses_1', error: congestionError() } });
  hub.onEvent({ type: 'session.retry.scheduled', data: { sessionID: 'ses_1', assistantMessageID: 'a1', attempt: 1, at: 5, error: congestionError() } });
  hub.onEvent({ type: 'session.execution.interrupted', data: { sessionID: 'ses_1', reason: 'user' } });
}

test('default-off capture creates no storage and changes no hub behavior', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-steps-'));
  const off = await readyHub();
  const on = await readyHub();
  const base = await readyHub();
  const offSteps = new StepDiagnostics(join(root, 'off'), { client: () => off.client, setting: () => false });
  const onSteps = new StepDiagnostics(join(root, 'on'), { client: () => on.client });
  try {
    off.hub.stepDiagnostics = offSteps;
    on.hub.stepDiagnostics = onSteps;
    (on.client as any).experimental = contextUsage(undefined, on.calls).experimental;
    await onSteps.enable();
    feed(off.hub);
    feed(on.hub);
    feed(base.hub);
    await settle();
    // Off: no directory, no file, and the hub worked exactly as it does today with no module at all.
    await assert.rejects(stat(join(root, 'off')), { code: 'ENOENT' });
    assert.deepEqual(off.calls, base.calls);
    // On: the only added client traffic is the module's own one-per-row context read.
    assert.deepEqual(on.calls.filter((call) => call.method !== 'experimental.session.contextUsage'), off.calls);
    assert.equal(on.calls.filter((call) => call.method === 'experimental.session.contextUsage').length, 4);
    const rows = await rowsOf(join(root, 'on'));
    assert.equal(rows.length, 4);
  } finally {
    off.hub.dispose();
    base.hub.dispose();
    on.hub.dispose();
    await onSteps.disable();
    await offSteps.disable();
    await rm(root, { recursive: true, force: true });
  }
});

test('a succeeded step records one row with measured context, timing and route', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-steps-'));
  const directory = join(root, 'steps');
  const { hub, client, calls } = await readyHub();
  const clock = { now: 1_000_000 };
  const steps = new StepDiagnostics(directory, { client: () => client, now: () => clock.now });
  hub.stepDiagnostics = steps;
  try {
    (client as any).experimental = contextUsage(undefined, calls).experimental;
    await steps.enable();
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: GLM } });
    clock.now += 2500;
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    const rows = await rowsOf(directory);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.kind, 'succeeded');
    assert.equal(row.at, 1_002_500);
    assert.deepEqual(row.context, {
      provenance: 'measured-at-completed-step',
      measured: 12000,
      limit: 60000,
      trigger: 50000,
      cache: { last: { input: 100, cacheRead: 10, cacheWrite: 5 } },
    });
    assert.equal(row.elapsedMs, 2500);
    assert.deepEqual(row.route, { providerID: 'openrouter', modelID: 'z-ai/glm-5.3:free' });
    assert.deepEqual(row.model, { providerID: 'openrouter', id: 'z-ai/glm-5.3:free' });
    assert.equal(row.agent, 'plan');
    assert.equal(calls.filter((call) => call.method === 'experimental.session.contextUsage').length, 1);
  } finally {
    hub.dispose();
    await steps.disable();
    await rm(root, { recursive: true, force: true });
  }
});

test('a confirmed congestion failure classifies with its wait and no error text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-steps-'));
  const directory = join(root, 'steps');
  const { hub, client } = await readyHub();
  const steps = new StepDiagnostics(directory, { client: () => client });
  hub.stepDiagnostics = steps;
  try {
    (client as any).experimental = contextUsage().experimental;
    await steps.enable();
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: GLM } });
    hub.onEvent({ type: 'session.execution.failed', data: { sessionID: 'ses_1', error: congestionError() } });
    const rows = await rowsOf(directory);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.kind, 'failed');
    assert.equal(row.errorClass, 'congestion');
    assert.equal(row.waitMs, 5000);
    assert.equal(row.status, 429);
    assert.equal((row.context as { provenance?: string })?.provenance, 'last-known-at-observation');
    const raw = await readFile(join(directory, 'records.json'), 'utf8');
    for (const forbidden of ['Provider returned error', 'Decart', 'rate-limited', 'message', 'response', 'metadata']) {
      assert.equal(raw.includes(forbidden), false, forbidden);
    }
  } finally {
    hub.dispose();
    await steps.disable();
    await rm(root, { recursive: true, force: true });
  }
});

test('a retry-scheduled event records its attempt and classification as a retry row', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-steps-'));
  const directory = join(root, 'steps');
  const { hub, client } = await readyHub();
  const steps = new StepDiagnostics(directory, { client: () => client });
  hub.stepDiagnostics = steps;
  try {
    (client as any).experimental = contextUsage().experimental;
    await steps.enable();
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: GLM } });
    hub.onEvent({
      type: 'session.retry.scheduled',
      data: { sessionID: 'ses_1', assistantMessageID: 'a1', attempt: 2, at: 12345, error: congestionError() },
    });
    const rows = await rowsOf(directory);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.kind, 'retry');
    assert.equal(row.retryAttempt, 2);
    assert.equal(row.errorClass, 'congestion');
    assert.equal(row.waitMs, 5000);
    assert.equal((row.context as { provenance?: string })?.provenance, 'last-known-at-observation');
  } finally {
    hub.dispose();
    await steps.disable();
    await rm(root, { recursive: true, force: true });
  }
});

test('an unreadable context marks the row explicitly unavailable, never silently absent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-steps-'));
  const directory = join(root, 'steps');
  const { hub, client } = await readyHub();
  const steps = new StepDiagnostics(directory, { client: () => client });
  hub.stepDiagnostics = steps;
  try {
    let broken = true;
    (client as any).experimental = contextUsage(async () => (broken ? Promise.reject(new Error('no context')) : Promise.resolve({}))).experimental;
    await steps.enable();
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: GLM } });
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    broken = false;
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    const rows = await rowsOf(directory);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0].context, { unavailable: true });
    assert.deepEqual(rows[1].context, { unavailable: true });
    for (const row of rows) for (const key of Object.keys(row)) assert.ok(allowlist.has(key), key);
  } finally {
    hub.dispose();
    await steps.disable();
    await rm(root, { recursive: true, force: true });
  }
});

test('a failed step never claims its context was measured at the failed request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-steps-'));
  const directory = join(root, 'steps');
  const { hub, client } = await readyHub();
  const steps = new StepDiagnostics(directory, { client: () => client });
  hub.stepDiagnostics = steps;
  try {
    (client as any).experimental = contextUsage().experimental;
    await steps.enable();
    // A 429 without the confirmed shared-pool signature is a plain rate limit, not congestion.
    const error = congestionError({
      response: {
        body: JSON.stringify({
          error: { message: 'Provider returned error', code: 429, metadata: { limit_source: 'openrouter_credits', provider_error_code: 'overloaded' } },
        }),
      },
    });
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: GLM } });
    hub.onEvent({ type: 'session.execution.failed', data: { sessionID: 'ses_1', error } });
    hub.onEvent({ type: 'session.retry.scheduled', data: { sessionID: 'ses_1', assistantMessageID: 'a1', attempt: 1, at: 5, error } });
    const rows = await rowsOf(directory);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.errorClass, 'rate_limit');
      const provenance = (row.context as { provenance?: string })?.provenance;
      assert.equal(provenance, 'last-known-at-observation');
      assert.notEqual(provenance, 'measured-at-completed-step');
    }
  } finally {
    hub.dispose();
    await steps.disable();
    await rm(root, { recursive: true, force: true });
  }
});

test('synthetic tokens and account identifiers in error payloads never reach stored bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-steps-'));
  const directory = join(root, 'steps');
  const { hub, client } = await readyHub();
  const steps = new StepDiagnostics(directory, { client: () => client });
  hub.stepDiagnostics = steps;
  try {
    (client as any).experimental = contextUsage().experimental;
    await steps.enable();
    const error = congestionError({
      message: 'acct-987654321 hit its sk-fake-abcdef123456 limit',
      response: {
        body: JSON.stringify({
          error: {
            message: 'quota exhausted for acct-987654321 with key sk-fake-abcdef123456',
            code: 429,
            metadata: { provider_name: 'acct-987654321', provider_error_code: 'overloaded', limit_source: 'upstream_provider_shared_pool' },
          },
        }),
      },
    });
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: GLM } });
    hub.onEvent({ type: 'session.execution.failed', data: { sessionID: 'ses_1', error } });
    const rows = await rowsOf(directory);
    assert.equal(rows.length, 1);
    const raw = await readFile(join(directory, 'records.json'), 'utf8');
    assert.doesNotMatch(raw, /sk-fake-abcdef123456/);
    assert.doesNotMatch(raw, /acct-987654321/);
    for (const key of Object.keys(rows[0])) assert.ok(allowlist.has(key), key);
    assert.equal(rows[0].errorClass, 'congestion');
  } finally {
    hub.dispose();
    await steps.disable();
    await rm(root, { recursive: true, force: true });
  }
});

test('raw session ids never persist and one conversation keeps one pseudonym', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-steps-'));
  const directory = join(root, 'steps');
  const { hub, client } = await readyHub();
  const steps = new StepDiagnostics(directory, { client: () => client });
  hub.stepDiagnostics = steps;
  try {
    (client as any).experimental = contextUsage().experimental;
    await steps.enable();
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_first', assistantMessageID: 'a1', agent: 'plan', model: GLM } });
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_first' } });
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_second', assistantMessageID: 'a2', agent: 'build', model: QWEN } });
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_second' } });
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_first' } });
    const rows = await rowsOf(directory);
    assert.equal(rows.length, 3);
    const raw = await readFile(join(directory, 'records.json'), 'utf8');
    assert.doesNotMatch(raw, /ses_first/);
    assert.doesNotMatch(raw, /ses_second/);
    assert.match(rows[0].session, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(rows[0].session, rows[2].session);
    assert.notEqual(rows[0].session, rows[1].session);
  } finally {
    hub.dispose();
    await steps.disable();
    await rm(root, { recursive: true, force: true });
  }
});

test('interleaved conversations keep their route, timing and context reads separate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-steps-'));
  const directory = join(root, 'steps');
  const { hub, client, calls } = await readyHub();
  const clock = { now: 1_000_000 };
  const steps = new StepDiagnostics(directory, { client: () => client, now: () => clock.now });
  hub.stepDiagnostics = steps;
  try {
    (client as any).experimental = contextUsage(undefined, calls).experimental;
    await steps.enable();
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: GLM } });
    clock.now += 1000;
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_2', assistantMessageID: 'a2', agent: 'build', model: QWEN } });
    clock.now += 3000;
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    clock.now += 3000;
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_2' } });
    const rows = await rowsOf(directory);
    assert.equal(rows.length, 2);
    const byModel = new Map(rows.map((row) => [row.route?.modelID, row]));
    const first = byModel.get('z-ai/glm-5.3:free');
    const second = byModel.get('qwen');
    assert.ok(first && second);
    assert.equal(first.agent, 'plan');
    assert.equal(first.elapsedMs, 4000);
    assert.equal(second.agent, 'build');
    assert.equal(second.elapsedMs, 6000);
    assert.notEqual(first.session, second.session);
    assert.deepEqual(calls.filter((call) => call.method === 'experimental.session.contextUsage').map((call) => call.input.sessionID), ['ses_1', 'ses_2']);
  } finally {
    hub.dispose();
    await steps.disable();
    await rm(root, { recursive: true, force: true });
  }
});

test('a storage write failure is counted without throwing or affecting the hub', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-steps-'));
  const directory = join(root, 'steps');
  const { hub, client } = await readyHub();
  const steps = new StepDiagnostics(directory, { client: () => client });
  hub.stepDiagnostics = steps;
  try {
    (client as any).experimental = contextUsage().experimental;
    await steps.enable();
    // The approvals-test precedent: a directory squatting on the tmp name makes every replacement fail.
    await mkdir(join(directory, 'records.tmp'));
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: GLM } });
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    await settle();
    await assert.rejects(stat(join(directory, 'records.json')), { code: 'ENOENT' });
    assert.ok(steps.storageFailures >= 1);
    // The hub still settled the execution normally; the reply path never saw the failure.
    assert.equal(hub.active.has('ses_1'), false);
    assert.equal(steps.droppedRows, 0);
  } finally {
    hub.dispose();
    await steps.disable();
    await rm(root, { recursive: true, force: true });
  }
});

test('retention stays under the byte ceiling by evicting the oldest whole rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-steps-'));
  const directory = join(root, 'steps');
  const { hub, client } = await readyHub();
  const clock = { now: 1_000_000 };
  const steps = new StepDiagnostics(directory, { client: () => client, now: () => clock.now });
  hub.stepDiagnostics = steps;
  try {
    (client as any).experimental = contextUsage().experimental;
    await steps.enable();
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: GLM } });
    for (let index = 0; index < 1200; index++) {
      clock.now += 10;
      hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    }
    const rows = await rowsOf(directory);
    assert.ok(rows.length < 1200, `expected eviction, kept ${rows.length}`);
    assert.ok(rows.length > 1);
    const info = await stat(join(directory, 'records.json'));
    assert.ok(info.size <= STEP_MAX_BYTES, `file is ${info.size} bytes`);
    const first = await rowsOf(directory);
    assert.ok(first[0].at > 1_000_000, 'the oldest rows were evicted');
    assert.equal(rows.at(-1)?.at, 1_012_000);
    // Every retained row is whole and parses through the strict reader.
    const raw = JSON.parse(await readFile(join(directory, 'records.json'), 'utf8')) as unknown[];
    assert.ok(Array.isArray(raw));
  } finally {
    hub.dispose();
    await steps.disable();
    await rm(root, { recursive: true, force: true });
  }
});

test('the setting arms capture on its own and disarms only its own capture', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-steps-'));
  const directory = join(root, 'steps');
  const { hub, client } = await readyHub();
  let setting = false;
  const steps = new StepDiagnostics(directory, { client: () => client, setting: () => setting });
  hub.stepDiagnostics = steps;
  try {
    (client as any).experimental = contextUsage().experimental;
    setting = true;
    // The event that arms capture is itself dropped; capture starts once the lock is held.
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    await until(() => steps.enabled);
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    assert.equal((await rowsOf(directory)).length, 1);
    // Turning the setting off stops flag-armed capture and keeps the record it already made.
    setting = false;
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    await settle();
    assert.equal(steps.enabled, false);
    assert.equal((await rowsOf(directory)).length, 1);
    // An explicit Disable is not undone by a setting that is still on.
    setting = true;
    await steps.enable();
    await steps.disable();
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    await settle();
    assert.equal(steps.enabled, false);
    assert.equal((await rowsOf(directory)).length, 1);
  } finally {
    hub.dispose();
    await steps.disable();
    await rm(root, { recursive: true, force: true });
  }
});

test('a synthetic recovery continuation arms attribution for its own session only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ignition-steps-'));
  const directory = join(root, 'steps');
  const { hub, client } = await readyHub();
  const clock = { now: 1_000_000 };
  const steps = new StepDiagnostics(directory, { client: () => client, now: () => clock.now });
  hub.stepDiagnostics = steps;
  const retry = (sessionID: string, assistant: string, attempt: number) => {
    clock.now += 1000;
    hub.onEvent({ type: 'session.retry.scheduled', data: { sessionID, assistantMessageID: assistant, attempt, at: clock.now, error: congestionError() } });
  };
  try {
    (client as any).experimental = contextUsage().experimental;
    await steps.enable();
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_1', assistantMessageID: 'a1', agent: 'plan', model: GLM } });
    hub.onEvent({ type: 'session.step.started', data: { sessionID: 'ses_2', assistantMessageID: 'a2', agent: 'build', model: QWEN } });
    // Without the recovery marker, or with malformed counts, a synthetic event records and arms nothing.
    hub.onEvent({ type: 'session.synthetic', data: { sessionID: 'ses_1', text: 'x', description: 'plain' } });
    hub.onEvent({ type: 'session.synthetic', data: { sessionID: 'ses_1', text: 'x', metadata: { ignition: { congestionRecovery: true, attempt: 0, total: -2 } } } });
    await settle();
    await assert.rejects(stat(join(directory, 'records.json')), { code: 'ENOENT' });
    retry('ses_1', 'a1', 1);
    const first = await rowsOf(directory);
    assert.equal(first.length, 1);
    assert.equal(first[0].recovery, undefined);
    // The confirmed continuation arms its session; the very next row of that session carries it.
    hub.onEvent({ type: 'session.synthetic', data: { sessionID: 'ses_1', text: 'x', metadata: { ignition: { congestionRecovery: true, attempt: 3, total: 4 } } } });
    retry('ses_1', 'a1', 2);
    // A row of another session never carries it.
    retry('ses_2', 'a2', 1);
    // A non-retry row settles the continuation: it is attributed, and it clears the tag.
    hub.onEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } });
    // Without a new synthetic event, the next row carries nothing.
    retry('ses_1', 'a1', 3);
    // A later continuation re-arms the tag.
    hub.onEvent({ type: 'session.synthetic', data: { sessionID: 'ses_1', text: 'x', metadata: { ignition: { congestionRecovery: true, attempt: 5, total: 5 } } } });
    retry('ses_1', 'a1', 4);
    const rows = await rowsWhen(directory, 6);
    assert.equal(rows.length, 6);
    assert.deepEqual(rows[1].recovery, { attempt: 3, total: 4 });
    assert.equal(rows[2].recovery, undefined);
    assert.notEqual(rows[2].session, rows[0].session);
    assert.equal(rows[2].route?.modelID, 'qwen');
    assert.equal(rows[3].kind, 'succeeded');
    assert.deepEqual(rows[3].recovery, { attempt: 3, total: 4 });
    assert.equal(rows[4].recovery, undefined);
    assert.deepEqual(rows[5].recovery, { attempt: 5, total: 5 });
  } finally {
    hub.dispose();
    await steps.disable();
    await rm(root, { recursive: true, force: true });
  }
});
