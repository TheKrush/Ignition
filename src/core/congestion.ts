// Confirmed OpenRouter upstream shared-pool congestion and recovery timing rules.
// These fields are observed provider behavior, not documented guarantees: fail open when anything is unknown.

export const CONGESTION_PROVIDER_ID = 'openrouter';
export const CONGESTION_LIMIT_SOURCE = 'upstream_provider_shared_pool';
export const CONGESTION_PROVIDER_CODE = 'overloaded';
export const MAX_CONGESTION_WAIT_MS = 15 * 60 * 1000;
export const CONGESTION_JITTER_RATIO = 0.2;
export const MAX_CONGESTION_BODY_CHARS = 64 * 1024;

/** Progress renews the consecutive and inactivity budgets, never the overall ceiling. */
export const RECOVERY_MAX_ATTEMPTS = 10;
export const RECOVERY_MAX_WINDOW_MS = 30 * 60 * 1000;
export const RECOVERY_MAX_TOTAL = 30;

export const RECOVERY_CONTINUATION_TEXT =
  'Continue the previous assignment after upstream provider congestion. Inspect the current state, preserve completed work, and do not repeat actions that have already succeeded. Continue within the original authorization and stopping conditions.';
export const RECOVERY_CONTINUATION_DESCRIPTION = 'Continuing after confirmed upstream provider congestion';

export interface CongestionClassification {
  /** Provider-requested delay. Never includes the raw provider payload. */
  waitMs: number;
}

export interface CongestionRecoveryView {
  enabled: boolean;
  /** Present while Ignition is waiting to submit the next synthetic continuation. */
  waiting?: { attempt: number; at: number };
  /** Present while the synthetic continuation has been accepted and its execution has not settled. */
  continuing?: { attempt: number };
  /** Last user-visible stopping reason, until dismissed or a new recovery episode begins. */
  stopped?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Exact structured classification from the accepted OpenRouter research sections 14-17.
 * Only reads status, structured error code, the two observed metadata fields, and positive retryAfterMs.
 */
export function classifyProviderCongestion(error: unknown): CongestionClassification | undefined {
  if (!isRecord(error) || error.status !== 429) return undefined;
  const retryAfterMs = error.retryAfterMs;
  if (typeof retryAfterMs !== 'number' || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0 || retryAfterMs > MAX_CONGESTION_WAIT_MS) return undefined;
  const response = error.response;
  if (!isRecord(response)) return undefined;
  const body = response.body;
  if (typeof body !== 'string' || body.length === 0 || body.length > MAX_CONGESTION_BODY_CHARS) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined;
  if (parsed.error.code !== 429) return undefined;
  const metadata = parsed.error.metadata;
  if (!isRecord(metadata)) return undefined;
  if (metadata.limit_source !== CONGESTION_LIMIT_SOURCE) return undefined;
  if (metadata.provider_error_code !== CONGESTION_PROVIDER_CODE) return undefined;
  return { waitMs: retryAfterMs };
}

/** Provider wait (capped at 15 minutes) plus bounded positive jitter up to 20%, clamped to the same cap. */
export function recoveryDelayMs(waitMs: number, random: () => number = Math.random): number {
  if (!Number.isFinite(waitMs) || waitMs <= 0) return 0;
  const sample = random();
  const fraction = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0;
  const jitter = Math.floor(waitMs * CONGESTION_JITTER_RATIO * fraction);
  return Math.max(waitMs, Math.min(MAX_CONGESTION_WAIT_MS, waitMs + jitter));
}

/** User-visible recovery wait text, including the next-attempt countdown. */
export function recoveryStatusParts(
  waiting: { attempt: number; at: number },
  now: number,
): { phase: string; countdown: string } {
  const seconds = Math.ceil(Math.max(0, waiting.at - now) / 1000);
  return {
    phase: `Provider congested · Recovery ${waiting.attempt}`,
    countdown: seconds > 0 ? `Next attempt in ${seconds}s` : 'Continuing shortly',
  };
}

export function formatRecoveryStatus(waiting: { attempt: number; at: number }, now: number): string {
  const parts = recoveryStatusParts(waiting, now);
  return `${parts.phase} · ${parts.countdown}`;
}
