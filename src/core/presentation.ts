// How finished turns read in a chat. Pure functions over the transcript; the webview renders the result.
import { RECOVERY_CONTINUATION_DESCRIPTION, type CongestionRecoveryView } from './congestion';
import { DECLINED, type Item } from './transcript';

/** An error that only says the step was cut short, not that something went wrong. */
const CUT_SHORT = /^step (interrupted|aborted)\.?$/i;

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
  return foldRecovered(shown.filter((item): item is T => !!item));
}

const continues = (item: Item | undefined) => item?.kind === 'notice' && item.text === RECOVERY_CONTINUATION_DESCRIPTION;
const wrote = (item: Item) => item.kind === 'assistant' && item.parts.some((part) => part.type === 'tool' || part.text);

/** Whether what follows a continuation replaces the failure before it: output, a newer failure, or another attempt. */
const gotPast = (next: Item | undefined) =>
  !!next && (continues(next) || wrote(next) || (next.kind === 'assistant' ? !!next.error : next.kind === 'notice' && next.outcome === 'failed'));

/**
 * A failure that congestion recovery got past is folded into the line saying the turn was continued, and
 * attempts that produced nothing in between share one line. The latest failure always stays in full, also
 * when the continuation was stopped before it produced anything.
 */
function foldRecovered<T extends Item>(items: readonly T[]): T[] {
  const shown: T[] = [];
  for (const [index, item] of items.entries()) {
    if (item.kind !== 'notice' || !continues(item) || !gotPast(items[index + 1])) {
      shown.push(item);
      continue;
    }
    const errors: string[] = [];
    let last = shown[shown.length - 1];
    if (last?.kind === 'notice' && last.outcome === 'failed') {
      errors.unshift(last.text);
      shown.pop();
      last = shown[shown.length - 1];
    }
    if (last?.kind === 'assistant' && last.error) {
      errors.unshift(last.error);
      shown.pop();
      const rerouted = !!(last as { route?: { requested?: string } }).route?.requested;
      if (rerouted || wrote(last)) shown.push({ ...last, error: undefined });
    }
    const previous = shown[shown.length - 1];
    if (previous?.kind === 'notice' && previous.recovered) {
      const { times, errors: earlier } = previous.recovered;
      shown[shown.length - 1] = { ...previous, recovered: { times: times + 1, errors: [...earlier, ...errors] } };
    } else shown.push({ ...item, recovered: { times: 1, errors } });
  }
  return shown;
}

/**
 * Whether recovery is at work on a failure. The same answer hides the failure and shows the line that
 * stands in for it, so that one is never gone without the other.
 */
export function recovering(recovery: CongestionRecoveryView | undefined): boolean {
  return !!(recovery?.waiting || recovery?.continuing);
}

/**
 * While recovery is still trying, the failure it is working on is not a result yet: it is left out, and
 * returned as `reason` for the line that says so. It is shown again if recovery gives up.
 */
export function withoutPendingFailure<T extends Item>(items: readonly T[]): { items: T[]; reason?: string } {
  const shown = [...items];
  const last = () => shown[shown.length - 1] as T | undefined;
  // A step that has only just begun, and the line saying the turn goes on.
  let tail = last();
  if (tail?.kind === 'assistant' && !tail.error && !wrote(tail)) shown.pop();
  tail = last();
  if (tail?.kind === 'notice' && continues(tail) && !tail.recovered) shown.pop();
  let reason: string | undefined;
  tail = last();
  if (tail?.kind === 'notice' && tail.outcome === 'failed') {
    reason = tail.text;
    shown.pop();
    tail = last();
  }
  if (tail?.kind === 'assistant' && tail.error) {
    reason = tail.error;
    shown.pop();
    if (wrote(tail)) shown.push({ ...tail, error: undefined });
  }
  return reason === undefined ? { items: [...items] } : { items: shown, reason };
}
