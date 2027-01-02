// The one line that says what the running response is doing, or what it is waiting for.
import { useEffect, useRef, useState } from 'preact/hooks';
import { RECOVERY_CONTINUATION_DESCRIPTION, recoveryStatusParts } from '../core/congestion';
import { recovering } from '../core/presentation';
import type { ItemView, ViewState } from '../core/protocol';
import { post } from './vscode';

/** Nothing heard from OpenCode for this long is worth saying. */
const QUIET_MS = 30_000;

const clock = (seconds: number) =>
  seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;

function BoltIcon() {
  return (
    <svg class="bolt" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path fill="currentColor" d="M9.6.8 2.9 9.1h3.9L5.9 15.2l7.2-8.9H8.9L9.6.8Z" />
    </svg>
  );
}

/** Whether the turn has produced anything since recovery last continued it. */
function gotGoing(items: readonly ItemView[]): boolean {
  const at = items.map((item) => item.kind === 'notice' && item.text === RECOVERY_CONTINUATION_DESCRIPTION).lastIndexOf(true);
  return at >= 0 && items.slice(at + 1).some((item) => item.kind === 'assistant' && item.parts.length > 0);
}

interface Line {
  tone: 'active' | 'waiting' | 'retrying';
  /** Announced when it changes, so it holds no counting clock. */
  phase: string;
  countdown?: string;
  /** May be cut off at the end of the line. */
  note?: string;
  title?: string;
  /** A tool can work for a long time without a word, which is not OpenCode standing still. */
  tool?: boolean;
}

function describe(state: ViewState, items: readonly ItemView[], now: number, reason?: string): Line {
  if (state.compacting) return { tone: 'active', phase: 'Compacting the conversation' };
  if (state.permissions.length) return { tone: 'waiting', phase: 'Waiting for your approval' };
  if (state.forms.length) return { tone: 'waiting', phase: 'Waiting for your answer' };
  const { waiting, continuing } = state.recovery ?? {};
  if (waiting) {
    const { phase, countdown } = recoveryStatusParts(waiting, now);
    return { tone: 'retrying', phase, countdown, note: reason, title: reason };
  }
  const { retry } = state;
  if (retry) {
    return {
      tone: 'retrying',
      phase: [continuing ? `Provider congested · Recovery ${continuing.attempt}` : 'Retrying', retry.attempt !== undefined && `attempt ${retry.attempt}`].filter(Boolean).join(' · '),
      countdown: retry.at !== undefined && retry.at > now ? `Next try in ${Math.max(1, Math.ceil((retry.at - now) / 1000))}s` : undefined,
      note: retry.reason,
      title: retry.reason,
    };
  }
  if (continuing && (!state.busy || !gotGoing(items))) {
    return { tone: 'retrying', phase: `Provider congested · Recovery ${continuing.attempt} · Continuing`, note: reason, title: reason };
  }
  if (state.continuingAfterRestart) return { tone: 'active', phase: 'Resuming active turn' };
  const last = items[items.length - 1];
  const parts = last?.kind === 'assistant' && !last.done ? last.parts : [];
  const tool = [...parts].reverse().find((part) => part.type === 'tool' && (part.status === 'running' || part.status === 'pending'));
  if (tool?.type === 'tool') {
    const { description } = tool.input;
    return { tone: 'active', tool: true, phase: `Running ${tool.name}`, ...(typeof description === 'string' ? { note: description, title: description } : {}) };
  }
  const writing = parts[parts.length - 1]?.type;
  return { tone: 'active', phase: writing === 'text' ? 'Writing the response' : writing === 'reasoning' ? 'Thinking' : 'Working' };
}

export function Working({
  state,
  items,
  heard,
  reason,
}: {
  state: ViewState;
  items: ItemView[];
  /** When OpenCode last did something in this chat. */
  heard: { readonly current: number };
  /** The failure recovery is working on. */
  reason?: string;
}) {
  // Counted from the message being answered, so reopening the tab does not start the clock again.
  const sent = [...items].reverse().find((item) => item.kind === 'user');
  const mounted = useRef(Date.now());
  const started = sent?.kind === 'user' && sent.at ? sent.at : mounted.current;
  const [now, setNow] = useState(Date.now());
  const { tone, phase, countdown, note, title, tool } = describe(state, items, now, reason);
  const waiting = tone === 'waiting';
  useEffect(() => {
    if (waiting) {
      // The time the user took to answer is not OpenCode being quiet.
      return () => {
        mounted.current = Date.now();
      };
    }
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
    // Also read afresh when a countdown begins, so that it does not start a second too high.
  }, [waiting, state.recovery?.waiting?.at, state.retry?.at]);
  const silent = now - Math.max(heard.current, mounted.current);
  const quiet = tone === 'active' && !state.compacting && !state.agentsRunning && silent >= QUIET_MS;
  const holding = recovering(state.recovery) && !state.busy;
  return (
    <div class={`working ${tone}${quiet && !tool ? ' quiet' : ''}`} title={title}>
      <BoltIcon />
      <span class="phase" role="status">
        {phase}
        {tone === 'active' && '...'}
      </span>
      {countdown && <span aria-hidden="true">{countdown}</span>}
      {note && <span class="note">{note}</span>}
      {!waiting && !holding && !state.compacting && (
        <span class="elapsed" aria-hidden="true" title="Since your last message">
          {clock(Math.max(0, Math.round((now - started) / 1000)))}
        </span>
      )}
      {quiet && <span class="silence">{tool ? 'No output' : 'No activity'} for {clock(Math.round(silent / 1000))}</span>}
      {holding ? (
        <button
          type="button"
          class="link stop-hint"
          aria-label="Cancel congestion recovery"
          title="End this recovery. It stays on for later failures."
          onClick={() => post({ type: 'cancelCongestionRecovery' })}
        >
          Cancel recovery
        </button>
      ) : (
        !waiting &&
        state.busy && (
          <button
            type="button"
            class="link stop-hint"
            aria-label="Stop the response"
            title="Stop (click here, or press Escape in the message box)"
            onClick={() => post({ type: 'stop' })}
          >
            <kbd>Esc</kbd> to stop
          </button>
        )
      )}
    </div>
  );
}
