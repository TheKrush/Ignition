// Error text that is safe to show and to log. SDK errors can carry a subprocess's stderr,
// request details or credentials, so nothing is shown as it came.

export type ErrorKind = 'timeout' | 'unreachable' | 'unauthorized' | 'other';

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
/** How much of an error is searched. More than is ever shown, and short enough to stay fast. */
const MAX_SCANNED = 2000;
const MAX_REDACTED = 8000;
const SECRET_NAME = 'authorization|password|passwd|pwd|token|secret|api[_ -]?key|access[_-]?key|cookie|credential';
/** A whole `Authorization` value, scheme word included. */
const AUTH_HEADER = /(authorization\\?["']?\s*[:=]\s*\\?["']?)(?:(?:basic|bearer|token|apikey|digest)\s+)?[^\s"'\\,]+/gi;
const COOKIE = /(cookie\\?["']?\s*:\s*)[^\r\n]+/gi;
/** `--password value` and the like. */
const FLAG_SECRET = new RegExp(`(--[\\w-]*(?:${SECRET_NAME}|key))(\\s+|=)(\\S+)`, 'gi');
/** `name=value`, `"name": "value"`, the same inside escaped JSON, and `PREFIXED_NAME=value`. */
const KEYED_SECRET = new RegExp(
  `(?<![\\w-])([\\w-]*(?:${SECRET_NAME})s?)(\\\\?["']?\\s*[:=]\\s*)(\\\\?"[^"]*"|'[^']*'|\\S+)`,
  'gi',
);
const BARE_KEY = /(?<![\w-])(key=)\S+/gi;
const QUOTED_SECRET = new RegExp(`\\b(${SECRET_NAME})(\\s+)("[^"]*"|'[^']*')`, 'gi');
/** `password hunter2`: a value that does not read as an ordinary word. */
const SPACED_SECRET = new RegExp(`\\b((?:${SECRET_NAME})s?)(\\s+)(?=\\S*[0-9!@#$%^&*+=])\\S+`, 'gi');
const BEARER = /\bbearer\s+\S+/gi;
const BASIC = /\b[Bb]asic\s+(?=[A-Za-z0-9+/]*[A-Z0-9+/=])[A-Za-z0-9+/=]{6,}/g;
const KNOWN_KEYS = /\b(?:sk|rk|pk|ghp|gho|ghs|ghu|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{16,}|\bAKIA[A-Z0-9]{16}\b/g;
const URL_CREDENTIALS = /(\/\/)[^\s/@:]+:[^\s/@]+@/g;
const OPAQUE = /[A-Za-z0-9_\-+/=]{32,}/g;
/** A profile folder name may contain spaces and apostrophes; at the end of a text, a second name is taken too. */
const WINDOWS_HOME =
  /[A-Za-z]:[\\/]+[Uu]sers[\\/]+(?:[^\\/:"\r\n]+(?=[\\/])|[^\\/\s:"]+(?: [A-Z][\w'-]*(?=$|["'.,;)]))?)/g;
const POSIX_HOME = /(^|[\s"'(])(?:\/[a-z])?\/(?:home|Users)\/[^/\s"')]+/g;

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

/**
 * Text with credentials removed and everything else kept, for errors that belong to the
 * conversation, such as a failed tool call.
 */
export function redactSecrets(value: string): string {
  return value
    .slice(0, MAX_REDACTED)
    .replace(AUTH_HEADER, '$1[redacted]')
    .replace(COOKIE, '$1[redacted]')
    .replace(BEARER, 'Bearer [redacted]')
    .replace(BASIC, 'Basic [redacted]')
    .replace(URL_CREDENTIALS, '$1[redacted]@')
    .replace(FLAG_SECRET, '$1$2[redacted]')
    .replace(KEYED_SECRET, (all, name: string, separator: string, secret: string) =>
      // A count such as `max_tokens: 4096` is not a secret.
      /tokens$/i.test(name) && /^\d+\W*$/.test(secret) ? all : `${name}${separator}[redacted]`,
    )
    .replace(BARE_KEY, '$1[redacted]')
    .replace(QUOTED_SECRET, '$1$2[redacted]')
    .replace(SPACED_SECRET, '$1$2[redacted]')
    .replace(KNOWN_KEYS, '[redacted]');
}

/** One short line with secrets, long opaque strings and home directories removed. */
export function safeErrorText(error: unknown): string {
  const first =
    rawMessage(error)
      .replace(ANSI, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? 'unknown error';
  const clean = redactSecrets(first.slice(0, MAX_SCANNED))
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
