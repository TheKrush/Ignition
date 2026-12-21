// Deadlines for calls to OpenCode, so one that never answers cannot hold a chat for good.

export const PROMPT_TIMEOUT_MS = 60_000;
export const READ_TIMEOUT_MS = 15_000;

export const within = (ms: number = READ_TIMEOUT_MS) => ({ signal: AbortSignal.timeout(ms) });
