// Deadlines for calls to OpenCode, so one that never answers cannot hold a chat for good.
import { classifyError } from '../core/errors';

export const PROMPT_TIMEOUT_MS = 60_000;
export const READ_TIMEOUT_MS = 15_000;

export const within = (ms: number = READ_TIMEOUT_MS) => ({ signal: AbortSignal.timeout(ms) });

/** True when a failed change may still have been applied: no answer came, rather than a refusal. */
export function mayHaveArrived(error: unknown): boolean {
  const kind = classifyError(error);
  return kind === 'timeout' || kind === 'unreachable';
}
