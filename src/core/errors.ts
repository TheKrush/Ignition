// Error text that is safe to show and to log. SDK errors can carry a subprocess's stderr,
// request details or credentials, so nothing is shown as it came.

export type ErrorKind = 'timeout' | 'unreachable' | 'unauthorized' | 'other';

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
/** How much of an error is searched. More than is ever shown, and short enough to stay fast. */
const MAX_SCANNED = 2000;
const MAX_REDACTED = 8000;
const SECRET_NAME = 'authorization|password|passwd|pwd|token|secret|api[_ -]?key|access[_-]?key|private[_-]?key|cookie|credential';
/** A secret's name, with any prefix and the usual endings: `DB_PASSWORD`, `secret_key`, `TOKEN_VALUE`. */
const NAMED = `(?<![\\w-])([\\w-]*(?:${SECRET_NAME})(?:[_-]?(?:key|value))?s?)`;
/** A quoted value, including one inside escaped JSON and one with escaped quotes in it. */
const QUOTED = `\\\\"[^"]*"|"(?:[^"\\\\]|\\\\.)*"|'[^']*'`;
/**
 * Everything after an authorization header's name is hidden to the end of the line: a scheme can
 * put its secret anywhere in the rest of it. Lines joined by a trailing `\`, a backtick or `^` count
 * as one, and a scheme left alone on its line takes the next one too.
 */
const AUTH_HEADER =
  /(authorization\\?["']?\s*[:=]\s*(?:[\[({<]\s*)?\\?["']?)(?:(?:basic|bearer|token|key|splunk|apikey|api-key|bot|ntlm|negotiate|ssws|digest|oauth|hawk|signature|aws4-[\w-]+|hmac-[\w-]+):?[^\S\r\n]*[\\`^]?(?:\r\n?|\n)\s*)?[^\r\n]+(?:(?<=[\\`^])(?:\r\n?|\n)[^\r\n]*)*/gi;
const COOKIE = /(cookie\\?["']?\s*:\s*)[^\r\n]+(?:(?<=[\\`^])(?:\r\n?|\n)[^\r\n]*)*/gi;
/** `--password value`, `--token=value`, the same as two entries of an argument list, and the like. */
const FLAG_SECRET = new RegExp(`(--[\\w-]*(?:${SECRET_NAME}|key))(\\s*=\\s*|["']?\\s*,\\s*|\\s+)(?!-)(${QUOTED}|\\S+)`, 'gi');
/** The rest of a command, including lines it continues onto with `\`, a backtick or `^`. */
const SAME_COMMAND = '(?:[^\\r\\n]|[\\\\`^]\\r?\\n)*?';
/** A registry sign-in, the other command that takes credentials in short flags. */
const SIGN_IN = '(?:docker(?:\\.exe)?|podman|nerdctl|helm\\s+registry|az\\s+acr)\\s+login\\b';
/** `curl -u user:password`. Other tools use `-u` for harmless things, so only these are taken. */
const USER_FLAG = new RegExp(
  // `u` may be bundled with other short flags, as in `-su`; `-U` and `--proxy-user` are the proxy's.
  `(\\b(?:curl\\b|${SIGN_IN})${SAME_COMMAND}\\s(?:-[A-Za-z#]{0,10}?[uU]|--(?:proxy-)?user|--username)(?:\\s+|=)?)` +
    // A colon is excluded before the separating one, which keeps an unfinished quote from backtracking.
    `("[^":]*:[^"]*"|'[^':]*:[^']*'|(?:"[^":]*"|'[^':]*'):(?:"[^"]*"|'[^']*'|\\S+)|[^\\s:"'=]+:\\S+)`,
  'g',
);
/** `docker login -p password`. */
const SIGN_IN_PASSWORD = new RegExp(`(\\b${SIGN_IN}${SAME_COMMAND}\\s-p(?:\\s+|=)?)(${QUOTED}|\\S+)`, 'g');
const KEY_PROVIDED = /(api key provided:\s*)[^\s"',]+/gi;
/** A quoted name, as in JSON: an unquoted value ends where the next member begins. */
const JSON_SECRET = new RegExp(`${NAMED}(\\\\?["']\\s*:\\s*)(${QUOTED}|[^\\s,}\\]]+)`, 'gi');
/** `name=value`: the value runs to the next space, since a password may hold any punctuation. */
const ASSIGNED_SECRET = new RegExp(`${NAMED}(\\s*[:=]\\s*)(${QUOTED}|\\S+)`, 'gi');
const QUERY_SECRET = /([?&](?:key|code|sig|signature|x-amz-signature|x-amz-security-token|x-amz-credential)=)[^&\s"']+/gi;
const BARE_KEY = /(?<![\w-])(key=)\S+/gi;
const QUOTED_SECRET = new RegExp(`\\b(${SECRET_NAME})(\\s+)(${QUOTED})`, 'gi');
/** `password hunter2`: a value that does not read as an ordinary word. */
const SPACED_SECRET = new RegExp(`\\b((?:${SECRET_NAME})s?)(\\s+)(?=\\S*[0-9!@#$%^&*+=])\\S+`, 'gi');
const BEARER = /\bbearer\s+\S+/gi;
const BASIC = /\b[Bb]asic\s+(?=[A-Za-z0-9+/]*[A-Z0-9+/=])[A-Za-z0-9+/=]{6,}/g;
const KNOWN_KEYS =
  /\b(?:sk|rk|pk|ghp|gho|ghs|ghu|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{16,}|\bAKIA[A-Z0-9]{16}\b|\bAIza[\w-]{30,}|\beyJ[\w-]{8,}\.[\w-]{2,}\.[\w-]{2,}/g;
/** A password may hold a quote; a quote that closes a JSON string ends the address instead. */
const URL_CREDENTIALS = /(\/\/)(?:[^\s/@:"']*:(?:[^\s/@"']|["'](?![,}\]\s]))+|[^\s/@:"'?#]+)@/g;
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

/** A count or a flag under a secret-sounding name, such as `max_tokens: 4096`, is not a secret. */
function keyed(all: string, name: string, separator: string, value: string): string {
  // Already hidden by an earlier rule; what follows the marker is not part of a secret.
  if (value.startsWith('[redacted]')) return all;
  const plain = value.replace(/\W+$/, '');
  if (/^(null|true|false)$/.test(plain) || (/tokens$/i.test(name) && /^\d+$/.test(plain))) return all;
  return `${name}${separator}[redacted]`;
}

/**
 * Text with credentials removed and everything else kept, for errors that belong to the
 * conversation, such as a failed tool call.
 */
export function redactSecrets(value: string): string {
  // Searched a little past the cut, so a secret straddling it is still recognised whole.
  const clean = value
    .slice(0, MAX_REDACTED + 500)
    // Headers go first: a command rule could otherwise take a header's name as part of a password.
    .replace(AUTH_HEADER, '$1[redacted]')
    .replace(COOKIE, '$1[redacted]')
    .replace(BEARER, 'Bearer [redacted]')
    .replace(BASIC, 'Basic [redacted]')
    .replace(URL_CREDENTIALS, '$1[redacted]@')
    .replace(QUERY_SECRET, '$1[redacted]')
    .replace(USER_FLAG, '$1[redacted]')
    .replace(SIGN_IN_PASSWORD, '$1[redacted]')
    .replace(FLAG_SECRET, '$1$2[redacted]')
    .replace(KEY_PROVIDED, '$1[redacted]')
    .replace(JSON_SECRET, keyed)
    .replace(ASSIGNED_SECRET, keyed)
    .replace(BARE_KEY, '$1[redacted]')
    .replace(QUOTED_SECRET, '$1$2[redacted]')
    .replace(SPACED_SECRET, '$1$2[redacted]')
    .replace(KNOWN_KEYS, '[redacted]');
  return value.length > MAX_REDACTED ? `${clean.slice(0, MAX_REDACTED)}...` : clean;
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
