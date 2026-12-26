// "Allow for this session". OpenCode has no such reply, and its session-level rules would outrank an
// agent's own denies, so Ignition remembers the choice and answers "once" when OpenCode asks again. An
// action OpenCode denies never asks, so this can never widen what an agent may do. A choice counts only in
// the folder it was made in: an agent can move its own chat, and must not take the permission along.

export interface SessionRule {
  /** The workspace folder the choice was made in. */
  directory: string;
  sessionID: string;
  action: string;
  resource: string;
}

/**
 * OpenCode's wildcard: `*` is any run, `?` one character, and a trailing ` *` makes the arguments
 * optional. Case and slashes are compared as written, which can only mean asking again.
 */
function matches(value: string, pattern: string): boolean {
  let source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  if (source.endsWith(' .*')) source = `${source.slice(0, -3)}( .*)?`;
  return new RegExp(`^${source}$`, 's').test(value);
}

/** True when every resource asked for was allowed for this chat. */
export function covered(rules: readonly SessionRule[], sessionID: string, action: string, resources: readonly string[]): boolean {
  const own = rules.filter((rule) => rule.sessionID === sessionID && rule.action === action);
  return resources.length > 0 && resources.every((resource) => own.some((rule) => matches(resource, rule.resource)));
}

export function readRules(raw: unknown): SessionRule[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (rule): rule is SessionRule =>
      typeof rule?.directory === 'string' && typeof rule.sessionID === 'string' && typeof rule.action === 'string' && typeof rule.resource === 'string',
  );
}

export function addRules(
  rules: readonly SessionRule[],
  directory: string,
  sessionID: string,
  action: string,
  resources: readonly string[],
): SessionRule[] {
  const added = resources
    .filter((resource) => !rules.some((rule) => rule.directory === directory && rule.sessionID === sessionID && rule.action === action && rule.resource === resource))
    .map((resource) => ({ directory, sessionID, action, resource }));
  // Bounded, so stored choices cannot grow without end; the oldest go first.
  return [...rules, ...added].slice(-500);
}
