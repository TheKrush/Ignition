// How finished turns read in a chat. Pure functions over the transcript; the webview renders the result.
import type { Item } from './transcript';

/** An error that only says the step was cut short, not that something went wrong. */
const CUT_SHORT = /^step (interrupted|aborted)\.?$/i;
const DECLINED = /\buser declined\b/i;

/**
 * Says each ending once: a failure the reply already shows is not repeated under it, and a turn the
 * user stopped shows a plain notice instead of an error.
 */
export function presentTurns<T extends Item>(items: readonly T[]): T[] {
  const shown: (T | undefined)[] = [...items];
  let turn: number[] = [];
  items.forEach((item, index) => {
    if (item.kind === 'user') turn = [];
    else if (item.kind === 'assistant') turn.push(index);
    else if (item.outcome === 'failed') {
      const repeated = turn.some((at) => {
        const reply = items[at];
        return reply.kind === 'assistant' && reply.error === item.text;
      });
      if (repeated) shown[index] = undefined;
      // The turn is over, even if the next one starts without a message of the user's.
      turn = [];
    } else if (item.outcome === 'interrupted' && turn.length) {
      const at = turn[turn.length - 1];
      const reply = items[at];
      turn = [];
      if (reply.kind !== 'assistant') return;
      if (reply.error && CUT_SHORT.test(reply.error)) shown[at] = { ...reply, error: undefined };
      if (reply.parts.some((part) => part.type === 'tool' && part.error && DECLINED.test(part.error))) {
        shown[index] = { ...item, text: 'Tool declined · turn stopped.' };
      }
    }
  });
  return shown.filter((item): item is T => !!item);
}

/** Whether the response containing the item at `index` has any text to copy. */
export function hasReplyText(items: readonly Item[], index: number): boolean {
  let start = index;
  while (start > 0 && items[start - 1].kind !== 'user') start--;
  return items
    .slice(start, index + 1)
    .some((item) => item.kind === 'assistant' && item.parts.some((part) => part.type === 'text' && !!part.text.trim()));
}
