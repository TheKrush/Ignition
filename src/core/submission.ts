// Identity and outcome rules for sending a message.
import { randomBytes } from 'node:crypto';

/**
 * OpenCode accepts a caller's ids and treats a repeat as the same operation, so a create or a
 * prompt whose answer was lost can be repeated without doing it twice.
 */
export const newSessionID = (): string => `ses_${randomBytes(16).toString('hex')}`;
export const newMessageID = (): string => `msg_${randomBytes(16).toString('hex')}`;

function tagOf(error: unknown): string {
  const value = error as { _tag?: unknown; name?: unknown } | undefined;
  return String(value?._tag ?? value?.name ?? '');
}

/**
 * True when OpenCode answered that it did not accept the message. Anything else (a dropped
 * connection, an unexpected status, an unreadable answer) leaves the outcome unknown. A
 * conflict is one of those: it says the id is already taken, so the chat has to be looked at.
 */
export function isRejection(error: unknown): boolean {
  return /^(InvalidRequest|Unauthorized|SessionNotFound|SkillLoad)(Error)?$/.test(tagOf(error));
}

export function isMessageNotFound(error: unknown): boolean {
  return /^MessageNotFound(Error)?$/.test(tagOf(error));
}
