// Error text that is safe to show and to log. SDK errors can carry a subprocess's stderr,
// request details or credentials, so nothing is shown as it came.

export type ErrorKind = 'timeout' | 'unreachable' | 'unauthorized' | 'other';

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const SECRET_NAME = 'authorization|password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key|cookie|credential';
/** `name=value`, `"name": "value"` and `PREFIXED_NAME=value`. */
const KEYED_SECRET = new RegExp(`([\\w-]*(?:${SECRET_NAME})s?)(["']?\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;}]+)`, 'gi');
const QUOTED_SECRET = new RegExp(`\\b(${SECRET_NAME}|key)(\\s+)("[^"]*"|'[^']*')`, 'gi');
const BEARER = /\bbearer\s+\S+/gi;
const BASIC = /\bBasic\s+(?=[A-Za-z0-9+/]*[A-Z0-9+/=])[A-Za-z0-9+/=]{6,}/g;
const URL_CREDENTIALS = /(\/\/)[^\s/@:]+:[^\s/@]+@/g;
const OPAQUE = /[A-Za-z0-9_\-+/=]{32,}/g;
/** A profile folder name may contain spaces; with nothing after it, it ends at the first space. */
const WINDOWS_HOME = /[A-Za-z]:[\\/]+Users[\\/]+(?:[^\\/:"'\r\n]+(?=[\\/])|[^\\/\s:"']+)/gi;
const POSIX_HOME = /(^|[\s"'(])\/(?:home|Users)\/[^/\s"')]+/g;

function rawMessage(error: unknown): string {
  const value = error as { message?: unknown; _tag?: unknown; name?: unknown } | undefined;
  if (typeof value?.message === 'string' && value.message) return value.message;
  if (typeof value?._tag === 'string' && value._tag) return value._tag;
  if (typeof error === 'string') return error;
  if (typeof value?.name === 'string' && value.name) return value.name;
  return 'unknown error';
}

export function classifyError(error: unknown): ErrorKind {
  // OpenCode's own errors are told apart by their tag: a 401 just says "Authentication required".
  const value = error as { _tag?: unknown; name?: unknown } | undefined;
  if (/^(Unauthorized|Forbidden)/.test(String(value?._tag ?? value?.name ?? ''))) return 'unauthorized';
  const text = `${rawMessage(error)} ${(error as { code?: unknown } | undefined)?.code ?? ''}`;
  if (/timed? ?out|timeout|ETIMEDOUT|AbortError/i.test(text)) return 'timeout';
  if (/ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|fetch failed|socket|connection (closed|refused|reset)/i.test(text)) {
    return 'unreachable';
  }
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden/i.test(text)) return 'unauthorized';
  return 'other';
}

/** One short line with secrets, long opaque strings and home directories removed. */
export function safeErrorText(error: unknown): string {
  const first =
    rawMessage(error)
      .replace(ANSI, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? 'unknown error';
  const clean = first
    .replace(BEARER, 'Bearer [redacted]')
    .replace(BASIC, 'Basic [redacted]')
    .replace(URL_CREDENTIALS, '$1[redacted]@')
    .replace(KEYED_SECRET, '$1$2[redacted]')
    .replace(QUOTED_SECRET, '$1$2[redacted]')
    .replace(WINDOWS_HOME, '~')
    .replace(POSIX_HOME, '$1~')
    .replace(OPAQUE, '[redacted]');
  const text = clean.length > 200 ? `${clean.slice(0, 200)}...` : clean;
  switch (classifyError(error)) {
    case 'timeout':
      return `OpenCode did not answer in time (${text})`;
    case 'unreachable':
      return `Could not reach OpenCode (${text})`;
    case 'unauthorized':
      return `OpenCode refused the request (${text})`;
    default:
      return text;
  }
}
