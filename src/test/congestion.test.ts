import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_CONGESTION_WAIT_MS,
  RECOVERY_CONTINUATION_TEXT,
  RECOVERY_MAX_ATTEMPTS,
  RECOVERY_MAX_WINDOW_MS,
  classifyProviderCongestion,
  formatRecoveryStatus,
  recoveryDelayMs,
} from '../core/congestion';
import { parseMessage } from '../host/validate';

const body = (overrides: Record<string, any> = {}) =>
  JSON.stringify({
    error: {
      message: 'Provider returned error',
      code: 429,
      metadata: {
        provider_name: 'Decart',
        provider_error_code: 'overloaded',
        limit_source: 'upstream_provider_shared_pool',
        retry_after_seconds: 5,
        ...(overrides.metadata ?? {}),
      },
      ...(overrides.error ?? {}),
    },
  });

const congestionError = (overrides: Record<string, any> = {}) => ({
  type: 'provider.rate-limit',
  message: 'Provider returned error',
  status: 429,
  retryAfterMs: 5000,
  response: { body: body() },
  ...overrides,
});

test('confirms only the exact structured upstream shared-pool congestion shape', () => {
  assert.deepEqual(classifyProviderCongestion(congestionError()), { waitMs: 5000 });
  assert.deepEqual(classifyProviderCongestion(congestionError({ retryAfterMs: 1 })), { waitMs: 1 });
  assert.deepEqual(classifyProviderCongestion(congestionError({ retryAfterMs: 1_200_000 })), { waitMs: MAX_CONGESTION_WAIT_MS });
  assert.deepEqual(
    classifyProviderCongestion(congestionError({ response: { body: JSON.stringify({ error: { message: 'usage limit reached', code: 429, metadata: { provider_name: 'Other', provider_error_code: 'overloaded', limit_source: 'upstream_provider_shared_pool' } } }) } })),
    { waitMs: 5000 },
    'only the exact structured fields are used, not text or provider_name',
  );
});

test('malformed, contradictory, missing, or non-positive congestion signals fail open', () => {
  const invalid: Array<[string, unknown]> = [
    ['missing error', undefined],
    ['null error', null],
    ['status 402', congestionError({ status: 402 })],
    ['status string', congestionError({ status: '429' })],
    ['missing status', congestionError({ status: undefined })],
    ['missing response', congestionError({ response: undefined })],
    ['body not string', congestionError({ response: { body: { error: { code: 429 } } } })],
    ['empty body', congestionError({ response: { body: '' } })],
    ['malformed JSON', congestionError({ response: { body: '{"error":' } })],
    ['body null', congestionError({ response: { body: 'null' } })],
    ['body array', congestionError({ response: { body: '[]' } })],
    ['error array', congestionError({ response: { body: JSON.stringify({ error: [] }) } })],
    ['error.code 500', congestionError({ response: { body: body({ error: { code: 500 } }) } })],
    ['error.code string', congestionError({ response: { body: body({ error: { code: '429' } }) } })],
    ['missing error.code', congestionError({ response: { body: JSON.stringify({ error: { metadata: { limit_source: 'upstream_provider_shared_pool', provider_error_code: 'overloaded' } } }) } })],
    ['missing metadata', congestionError({ response: { body: JSON.stringify({ error: { code: 429 } }) } })],
    ['metadata null', congestionError({ response: { body: JSON.stringify({ error: { code: 429, metadata: null } }) } })],
    ['metadata array', congestionError({ response: { body: JSON.stringify({ error: { code: 429, metadata: [] } }) } })],
    ['wrong limit_source', congestionError({ response: { body: body({ metadata: { limit_source: 'openrouter_credits' } }) } })],
    ['wrong provider code', congestionError({ response: { body: body({ metadata: { provider_error_code: 'overloaded_error' } }) } })],
    ['missing limit_source', congestionError({ response: { body: JSON.stringify({ error: { code: 429, metadata: { provider_error_code: 'overloaded' } } }) } })],
    ['missing provider code', congestionError({ response: { body: JSON.stringify({ error: { code: 429, metadata: { limit_source: 'upstream_provider_shared_pool' } } }) } })],
    ['missing retryAfterMs', congestionError({ retryAfterMs: undefined })],
    ['zero retryAfterMs', congestionError({ retryAfterMs: 0 })],
    ['negative retryAfterMs', congestionError({ retryAfterMs: -1 })],
    ['NaN retryAfterMs', congestionError({ retryAfterMs: NaN })],
    ['infinite retryAfterMs', congestionError({ retryAfterMs: Infinity })],
    ['string retryAfterMs', congestionError({ retryAfterMs: '5000' })],
  ];
  for (const [name, error] of invalid) assert.equal(classifyProviderCongestion(error), undefined, name);
  const oversized = congestionError();
  oversized.response.body = JSON.stringify({ error: { code: 429, metadata: { limit_source: 'upstream_provider_shared_pool', provider_error_code: 'overloaded' }, raw: 'x'.repeat(65_536) } });
  assert.ok(oversized.response.body.length > 65_536);
  assert.equal(classifyProviderCongestion(oversized), undefined, 'oversized body');
});

test('recovery waits use provider timing plus bounded jitter and respect the 15-minute cap', () => {
  assert.equal(recoveryDelayMs(5000, () => 0), 5000);
  assert.equal(recoveryDelayMs(5000, () => 0.5), 5500);
  assert.equal(recoveryDelayMs(5000, () => 0.9999999999999999), 5999);
  assert.equal(recoveryDelayMs(1234, () => 0.5), 1357);
  assert.equal(recoveryDelayMs(800000, () => 0.5), 880000);
  assert.equal(recoveryDelayMs(800000, () => 0.9999999999999999), MAX_CONGESTION_WAIT_MS);
  assert.equal(recoveryDelayMs(900000, () => 0.5), MAX_CONGESTION_WAIT_MS);
  assert.equal(recoveryDelayMs(1_200_000, () => 0.5), MAX_CONGESTION_WAIT_MS);
  assert.equal(recoveryDelayMs(0, () => 0.5), 0);
});

test('recovery limits and status text are bounded and explicit', () => {
  assert.ok(RECOVERY_MAX_ATTEMPTS > 0 && Number.isInteger(RECOVERY_MAX_ATTEMPTS));
  assert.ok(RECOVERY_MAX_WINDOW_MS > 0);
  assert.match(RECOVERY_CONTINUATION_TEXT, /Continue the previous assignment after upstream provider congestion/);
  assert.equal(formatRecoveryStatus({ attempt: 2, at: 6000 }, 1000), 'Provider congested · Recovery 2 · Next attempt in 5s');
  assert.equal(formatRecoveryStatus({ attempt: 2, at: 1000 }, 1000), 'Provider congested · Recovery 2 · Continuing shortly');
  assert.equal(formatRecoveryStatus({ attempt: 1, at: 2500 }, 1000), 'Provider congested · Recovery 1 · Next attempt in 2s');
});

test('validates the conversation recovery webview messages', () => {
  assert.deepEqual(parseMessage({ type: 'setCongestionRecovery', enabled: true }), { message: { type: 'setCongestionRecovery', enabled: true } });
  assert.deepEqual(parseMessage({ type: 'setCongestionRecovery', enabled: false, extra: 'ignored' }), { message: { type: 'setCongestionRecovery', enabled: false } });
  assert.ok('error' in parseMessage({ type: 'setCongestionRecovery' }));
  assert.ok('error' in parseMessage({ type: 'setCongestionRecovery', enabled: 'true' }));
  assert.ok('error' in parseMessage({ type: 'setCongestionRecovery', enabled: 1 }));
  assert.deepEqual(parseMessage({ type: 'cancelCongestionRecovery' }), { message: { type: 'cancelCongestionRecovery' } });
  assert.deepEqual(parseMessage({ type: 'dismissCongestionRecovery', extra: 'ignored' }), { message: { type: 'dismissCongestionRecovery' } });
});
