// Opt-in, single-conversation recovery after OpenCode exhausts its native retry budget on confirmed
// OpenRouter upstream shared-pool congestion. This starts a new synthetic execution, never a new native retry.
import {
  CONGESTION_PROVIDER_ID,
  MAX_CONGESTION_WAIT_MS,
  RECOVERY_CONTINUATION_DESCRIPTION,
  RECOVERY_CONTINUATION_TEXT,
  RECOVERY_MAX_ATTEMPTS,
  RECOVERY_MAX_TOTAL,
  RECOVERY_MAX_WINDOW_MS,
  classifyProviderCongestion,
  recoveryDelayMs,
  type CongestionRecoveryView,
} from '../core/congestion';
import { sameRef, type ModelRef } from '../core/models';
import { isRejection, newMessageID } from '../core/submission';
import type { Client } from './connection';
import { PROMPT_TIMEOUT_MS, READ_TIMEOUT_MS, within } from './deadline';
import type { Hub } from './hub';

export interface RecoveryOptions {
  now?: () => number;
  random?: () => number;
  schedule?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (handle: ReturnType<typeof setTimeout>) => void;
}

interface Snapshot {
  sessionID: string;
  directory: string | undefined;
  model: ModelRef;
  agent?: string;
}

interface Execution {
  assistantMessageID?: string;
  model?: ModelRef;
  agent?: string;
}

interface Waiting {
  attempt: number;
  at: number;
  timer: ReturnType<typeof setTimeout>;
  generation: number;
}

interface Continuing {
  attempt: number;
  messageID: string;
  generation: number;
  submitting: boolean;
  accepted: boolean;
}

interface SessionRecovery {
  enabled: boolean;
  attempts: number;
  total: number;
  lastProgressAt?: number;
  lastSeq?: number;
  snapshot?: Snapshot;
  waiting?: Waiting;
  continuing?: Continuing;
  stopped?: string;
  generation: number;
}

export class CongestionRecovery {
  private readonly sessions = new Map<string, SessionRecovery>();
  private readonly runs = new Map<string, Execution>();
  /** In-flight synthetic submissions cancelled explicitly, mapped to the resulting stopped-state generation. */
  private readonly cancelledDeliveries = new Map<string, number>();
  private disposed = false;

  constructor(
    private readonly hub: Hub,
    private readonly options: RecoveryOptions = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private random(): number {
    return this.options.random?.() ?? Math.random();
  }

  private scheduleTimer(callback: () => void, ms: number): ReturnType<typeof setTimeout> {
    const handle = this.options.schedule
      ? this.options.schedule(callback, ms)
      : setTimeout(callback, ms);
    (handle as { unref?: () => void } | undefined)?.unref?.();
    return handle;
  }

  private cancelTimer(handle: ReturnType<typeof setTimeout>): void {
    if (this.options.cancel) this.options.cancel(handle);
    else clearTimeout(handle);
  }

  private refresh(): void {
    this.hub.postAll();
  }

  private isModel(value: unknown): value is ModelRef {
    if (!value || typeof value !== 'object') return false;
    const model = value as { providerID?: unknown; id?: unknown; variant?: unknown };
    return (
      typeof model.providerID === 'string' &&
      typeof model.id === 'string' &&
      (model.variant === undefined || typeof model.variant === 'string')
    );
  }

  private copyModel(value: unknown): ModelRef | undefined {
    if (!this.isModel(value)) return undefined;
    return {
      providerID: value.providerID,
      id: value.id,
      ...(value.variant !== undefined ? { variant: value.variant } : {}),
    };
  }

  view(sessionID: string): CongestionRecoveryView {
    const state = this.sessions.get(sessionID);
    if (!state) return { enabled: false };
    return {
      enabled: state.enabled,
      ...(state.waiting ? { waiting: { attempt: state.waiting.attempt, at: state.waiting.at } } : {}),
      ...(state.continuing ? { continuing: { attempt: state.continuing.attempt } } : {}),
      ...(state.stopped ? { stopped: state.stopped } : {}),
    };
  }

  /** True while a recovery wait or synthetic continuation owns the conversation. */
  isBusy(sessionID: string): boolean {
    const state = this.sessions.get(sessionID);
    return !!state?.waiting || !!state?.continuing;
  }

  private clearEpisode(state: SessionRecovery): void {
    if (state.waiting) this.cancelTimer(state.waiting.timer);
    state.waiting = undefined;
    state.continuing = undefined;
    state.snapshot = undefined;
    state.attempts = 0;
    state.total = 0;
    state.lastProgressAt = undefined;
    state.generation++;
  }

  /** Only an explicit cancel/disable/stop marks an in-flight synthetic submission for a later interrupt. */
  private markCancelledDelivery(state: SessionRecovery): void {
    const continuing = state.continuing;
    if (!continuing?.submitting || continuing.accepted) return;
    this.cancelledDeliveries.set(continuing.messageID, state.generation + 1);
  }

  private stopEpisode(sessionID: string, reason: string, disable: boolean): void {
    const state = this.sessions.get(sessionID);
    if (!state) return;
    this.clearEpisode(state);
    state.stopped = reason;
    if (disable) state.enabled = false;
    this.refresh();
  }

  private finishEpisode(sessionID: string, state: SessionRecovery): void {
    this.clearEpisode(state);
    state.stopped = undefined;
    this.refresh();
  }

  private exhaust(sessionID: string, state: SessionRecovery, reason: string): void {
    this.stopEpisode(sessionID, `Recovery stopped: ${reason} (${state.total} continuations total). A new execution gets a fresh budget.`, false);
  }

  private stopActive(sessionID: string, reason: string): void {
    const state = this.sessions.get(sessionID);
    if (!state || (!state.waiting && !state.continuing)) return;
    this.markCancelledDelivery(state);
    this.stopEpisode(sessionID, reason, true);
  }

  /** Explicit conversation-level opt-in. It is in memory only and resets on reconnect/restart. */
  setEnabled(sessionID: string, enabled: boolean): void {
    let state = this.sessions.get(sessionID);
    if (enabled) {
      if (state?.enabled) return;
      if (!state) {
        state = { enabled: true, attempts: 0, total: 0, generation: 0 };
        this.sessions.set(sessionID, state);
      } else {
        this.clearEpisode(state);
        state.enabled = true;
        state.stopped = undefined;
      }
      this.refresh();
      return;
    }
    if (!state) return;
    const active = !!state.waiting || !!state.continuing;
    this.markCancelledDelivery(state);
    this.clearEpisode(state);
    state.enabled = false;
    if (active) state.stopped = 'Recovery stopped: turned off.';
    this.refresh();
  }

  /** Explicit cancel control during a recovery wait, or the existing Stop action. */
  cancel(sessionID: string, reason = 'Recovery stopped: cancelled.'): void {
    this.stopActive(sessionID, reason);
  }

  dismissNotice(sessionID: string): void {
    const state = this.sessions.get(sessionID);
    if (!state || !state.stopped) return;
    state.stopped = undefined;
    if (!state.enabled && !state.waiting && !state.continuing) this.sessions.delete(sessionID);
    this.refresh();
  }

  /** User input, route changes, and stops end any active episode and turn recovery off for safety. */
  onUserActivity(sessionID: string | undefined, reason: string): void {
    if (sessionID) this.stopActive(sessionID, reason);
  }

  onRouteChange(sessionID: string | undefined, reason: string): void {
    if (sessionID) this.stopActive(sessionID, reason);
  }

  /** Stops and forgets recovery for a conversation that moved, was deleted, or left this window. */
  forget(sessionID: string | undefined): void {
    if (!sessionID) return;
    const state = this.sessions.get(sessionID);
    if (state) this.clearEpisode(state);
    this.sessions.delete(sessionID);
    this.runs.delete(sessionID);
  }

  /** A conversation that is no longer open in this window cannot be recovered here. */
  releaseIfUnwatched(sessionID: string | undefined): void {
    if (!sessionID || this.hub.chatFor(sessionID)) return;
    this.forget(sessionID);
  }

  /** Connection loss/restart disarms everything; recovery is never resumed automatically. */
  disconnect(): void {
    for (const state of this.sessions.values()) {
      state.lastSeq = undefined;
      if (!state.enabled && !state.waiting && !state.continuing) continue;
      this.clearEpisode(state);
      state.enabled = false;
      state.stopped = 'Recovery stopped: OpenCode disconnected.';
    }
    this.runs.clear();
  }

  dispose(): void {
    this.disposed = true;
    for (const state of this.sessions.values()) this.clearEpisode(state);
    this.sessions.clear();
    this.runs.clear();
    this.cancelledDeliveries.clear();
  }

  /** One best-effort stop for a continuation accepted after the user had already cancelled. */
  private async stopDeliveredContinuation(client: Client, sessionID: string, messageID: string): Promise<void> {
    try {
      await client.session.inbox.cancel({ sessionID, inboxID: messageID }, within(READ_TIMEOUT_MS));
    } catch {
      // The item was already delivered or the inbox is unavailable; interrupt below is still attempted.
    }
    try {
      await client.session.interrupt({ sessionID }, within(READ_TIMEOUT_MS));
    } catch {
      // The connection may have gone away; the caller shows a check-the-conversation notice.
    }
  }

  /** Observes session events once per Hub event, after the chat tabs have applied them. */
  observe(type: string, raw: unknown, seq?: number): void {
    if (this.disposed) return;
    const data = raw && typeof raw === 'object' ? (raw as Record<string, any>) : undefined;
    if (!data) return;
    const sessionID = typeof data.sessionID === 'string' ? data.sessionID : undefined;
    if (!sessionID) return;
    const state = this.sessions.get(sessionID);
    if (state && seq !== undefined && Number.isSafeInteger(seq) && (type.startsWith('session.execution.') || type.startsWith('session.step.'))) {
      if (state.lastSeq !== undefined && seq <= state.lastSeq) return;
      state.lastSeq = seq;
    }
    const activeEpisode = !!(state?.waiting || state?.continuing);
    switch (type) {
      case 'session.execution.started': {
        if (state?.waiting) {
          this.stopEpisode(sessionID, 'Recovery stopped: another execution started.', true);
        }
        if (this.hub.chatFor(sessionID)) {
          this.runs.set(sessionID, {});
        }
        return;
      }
      case 'session.step.started': {
        if (!this.hub.chatFor(sessionID)) return;
        if (state?.waiting) {
          this.stopEpisode(sessionID, 'Recovery stopped: another execution started.', true);
        }
        const run = this.runs.get(sessionID) ?? {};
        run.assistantMessageID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : undefined;
        run.model = this.copyModel(data.model);
        run.agent = typeof data.agent === 'string' ? data.agent : undefined;
        this.runs.set(sessionID, run);
        if (state?.continuing && state.snapshot) {
          if (
            !run.model ||
            !sameRef(run.model, state.snapshot.model) ||
            (run.agent ?? undefined) !== state.snapshot.agent
          ) {
            this.stopEpisode(sessionID, 'Recovery stopped: model, effort or agent changed.', true);
          }
        }
        return;
      }
      case 'session.step.ended': {
        const run = this.runs.get(sessionID);
        if (state?.continuing && run?.assistantMessageID && run.assistantMessageID === data.assistantMessageID &&
            (data.finish === 'stop' || data.finish === 'tool-calls' || data.finish === 'length')) {
          run.assistantMessageID = undefined;
          state.attempts = 0;
          state.lastProgressAt = this.now();
        }
        return;
      }
      case 'session.model.selected': {
        if (activeEpisode && state?.snapshot) {
          const model = this.copyModel(data.model);
          if (!model || !sameRef(model, state.snapshot.model)) {
            this.stopEpisode(sessionID, 'Recovery stopped: model or reasoning effort changed.', true);
          }
        }
        return;
      }
      case 'session.agent.selected': {
        if (activeEpisode && state?.snapshot) {
          if ((typeof data.agent === 'string' ? data.agent : undefined) !== state.snapshot.agent) {
            this.stopEpisode(sessionID, 'Recovery stopped: agent changed.', true);
          }
        }
        return;
      }
      case 'session.revert.staged':
      case 'session.revert.committed': {
        if (activeEpisode) this.stopEpisode(sessionID, 'Recovery stopped: the conversation has a staged revert.', true);
        return;
      }
      case 'session.deleted': {
        this.forget(sessionID);
        return;
      }
      case 'session.moved': {
        if (!this.hub.owns(data.location?.directory) || this.hub.elsewhere.has(sessionID)) {
          this.forget(sessionID);
        }
        return;
      }
      case 'session.inbox.enqueued': {
        if (activeEpisode && data.item?.type === 'user') {
          this.stopEpisode(sessionID, 'Recovery stopped: new or queued user input.', true);
        }
        return;
      }
      case 'session.execution.interrupted': {
        const hadRun = this.runs.delete(sessionID);
        if (activeEpisode && (hadRun || state?.continuing)) {
          this.stopEpisode(sessionID, 'Recovery stopped: the execution was interrupted.', true);
        }
        return;
      }
      case 'session.execution.succeeded': {
        this.runs.delete(sessionID);
        if (!state) return;
        if (state.waiting) {
          this.stopEpisode(sessionID, 'Recovery stopped: the conversation completed.', true);
        } else if (state.continuing || state.stopped) {
          this.finishEpisode(sessionID, state);
        }
        return;
      }
      case 'session.execution.failed': {
        this.handleFailure(sessionID, data.error, state);
        return;
      }
      default:
        return;
    }
  }

  private handleFailure(sessionID: string, error: unknown, state: SessionRecovery | undefined): void {
    const run = this.runs.get(sessionID);
    this.runs.delete(sessionID);
    const chat = this.hub.chatFor(sessionID);
    if (!chat) return;
    if (!state || !state.enabled) return;
    // Only a failure belonging to a tracked execution can start or advance recovery. A duplicate or late
    // failure without a started execution is ignored even while a synthetic continuation is being tracked.
    if (!run) return;

    const model = run.model;
    const agent = run.agent;
    const activeEpisode = !!(state.waiting || state.continuing);
    const classified = classifyProviderCongestion(error);
    const eligible = !!classified && !!model && model.providerID === CONGESTION_PROVIDER_ID;

    if (state.snapshot && model && (!sameRef(model, state.snapshot.model) || (agent ?? undefined) !== state.snapshot.agent)) {
      this.stopEpisode(sessionID, 'Recovery stopped: model, effort or agent changed.', true);
      return;
    }

    if (!eligible) {
      if (activeEpisode) {
        this.stopEpisode(sessionID, 'Recovery stopped: the provider error was not eligible for congestion recovery.', true);
      } else if (model?.providerID === CONGESTION_PROVIDER_ID && (error as { status?: unknown })?.status === 429) {
        const wait = (error as { retryAfterMs?: unknown }).retryAfterMs;
        state.stopped = typeof wait === 'number' && wait > MAX_CONGESTION_WAIT_MS
          ? 'Recovery skipped: the provider wait exceeds 15 minutes.'
          : 'Recovery skipped: this rate limit lacks confirmed shared-pool congestion details or a usable provider wait.';
        this.refresh();
      }
      return;
    }

    if (state.waiting) return; // A duplicate or late failure cannot create a second timer.
    if (chat.hasQueuedInput) {
      this.stopEpisode(sessionID, 'Recovery stopped: a queued user message is waiting.', true);
      return;
    }

    const current = this.now();
    state.lastProgressAt ??= current;
    if (state.continuing) {
      state.continuing = undefined;
      state.generation++;
    }
    if (!state.snapshot) {
      state.snapshot = { sessionID, directory: this.hub.directory, model: model!, agent };
    }
    if (state.total >= RECOVERY_MAX_TOTAL) {
      this.exhaust(sessionID, state, 'overall limit reached');
      return;
    }
    if (state.attempts >= RECOVERY_MAX_ATTEMPTS) {
      this.exhaust(sessionID, state, `consecutive attempt limit reached (${RECOVERY_MAX_ATTEMPTS})`);
      return;
    }
    const remaining = RECOVERY_MAX_WINDOW_MS - (current - state.lastProgressAt);
    if (remaining <= 0) {
      this.exhaust(sessionID, state, 'inactivity time limit reached (30 minutes)');
      return;
    }

    const attempt = state.attempts + 1;
    const delay = recoveryDelayMs(classified!.waitMs, () => this.random());
    if (delay >= remaining) {
      this.exhaust(sessionID, state, 'inactivity time limit reached (30 minutes)');
      return;
    }
    const generation = ++state.generation;
    const at = current + delay;
    const timer = this.scheduleTimer(() => {
      void this.continueSession(sessionID, generation);
    }, delay);
    state.waiting = { attempt, at, timer, generation };
    state.stopped = undefined;
    this.refresh();
  }

  private async continueSession(sessionID: string, generation: number): Promise<void> {
    const state = this.sessions.get(sessionID);
    if (this.disposed || !state || !state.enabled || !state.waiting || state.waiting.generation !== generation) return;
    if (state.lastProgressAt !== undefined && this.now() - state.lastProgressAt >= RECOVERY_MAX_WINDOW_MS) {
      this.exhaust(sessionID, state, 'inactivity time limit reached (30 minutes)');
      return;
    }
    const snapshot = state.snapshot;
    if (!snapshot) return;
    const attempt = state.waiting.attempt;
    state.waiting = undefined;
    const messageID = newMessageID();
    const continueGeneration = ++state.generation;
    state.continuing = { attempt, messageID, generation: continueGeneration, submitting: false, accepted: false };
    this.refresh();
    const current = () => {
      const tracked = this.sessions.get(sessionID);
      return !this.disposed &&
        tracked &&
        tracked.enabled &&
        tracked.continuing?.messageID === messageID &&
        tracked.continuing.generation === continueGeneration
        ? tracked
        : undefined;
    };
    const stop = (reason: string) => {
      const tracked = current();
      if (tracked) this.stopEpisode(sessionID, reason, true);
    };

    if (snapshot.directory !== this.hub.directory) return stop('Recovery stopped: the conversation moved to another folder.');
    const chat = this.hub.chatFor(sessionID);
    if (!chat || chat.sessionID !== sessionID) return stop('Recovery stopped: the conversation is no longer open here.');
    if (chat.inFlight || chat.hasQueuedInput || chat.state().busy || chat.state().blocked) {
      return stop('Recovery stopped: the conversation is not idle and available.');
    }
    const client = this.hub.client;
    if (!client || this.hub.connection.status !== 'ready') return stop('Recovery stopped: OpenCode is not connected.');

    try {
      const info = await client.session.get({ sessionID }, within(READ_TIMEOUT_MS));
      if (!current()) return;
      if (info.id !== sessionID) return stop('Recovery stopped: the conversation identity changed.');
      if (!this.hub.owns(info.location?.directory)) return stop('Recovery stopped: the conversation moved to another folder.');
      if (info.revert) return stop('Recovery stopped: the conversation has a staged revert.');
      if (!info.model || !sameRef(info.model, snapshot.model)) return stop('Recovery stopped: model or reasoning effort changed.');
      if ((info.agent ?? undefined) !== snapshot.agent) return stop('Recovery stopped: agent changed.');

      const active = await client.session.active(within(READ_TIMEOUT_MS));
      if (!current()) return;
      if (!active || sessionID in active) return stop('Recovery stopped: the conversation is already running or could not be verified idle.');
      if (this.hub.active.has(sessionID) || this.runs.has(sessionID) || chat.state().busy) {
        return stop('Recovery stopped: the conversation is already running.');
      }

      const inbox = await client.session.inbox.list({ sessionID }, within(READ_TIMEOUT_MS));
      if (!current()) return;
      if (!Array.isArray(inbox) || inbox.length > 0) return stop('Recovery stopped: waiting work is already queued in the conversation.');
      if (this.hub.client !== client || this.hub.connection.status !== 'ready') return stop('Recovery stopped: OpenCode is not connected.');
      if (chat.inFlight || chat.hasQueuedInput || chat.state().busy || chat.state().blocked) {
        return stop('Recovery stopped: the conversation is not idle and available.');
      }

      const tracked = current();
      if (!tracked) return;
      if (tracked.lastProgressAt !== undefined && this.now() - tracked.lastProgressAt >= RECOVERY_MAX_WINDOW_MS) {
        this.exhaust(sessionID, tracked, 'inactivity time limit reached (30 minutes)');
        return;
      }
      tracked.attempts = attempt;
      tracked.total++;
      tracked.snapshot = snapshot;
      tracked.continuing = { attempt, messageID, generation: continueGeneration, submitting: true, accepted: false };
      tracked.stopped = undefined;

      let accepted: Awaited<ReturnType<Client['session']['synthetic']>>;
      try {
        accepted = await client.session.synthetic(
          {
            sessionID,
            id: messageID,
            text: RECOVERY_CONTINUATION_TEXT,
            description: RECOVERY_CONTINUATION_DESCRIPTION,
            metadata: { ignition: { congestionRecovery: true, attempt, total: tracked.total } },
          },
          within(PROMPT_TIMEOUT_MS),
        );
      } catch (error) {
        this.cancelledDeliveries.delete(messageID);
        const live = current();
        if (!live) return;
        if (live.continuing) live.continuing.submitting = false;
        if (isRejection(error)) return stop('Recovery stopped: OpenCode refused the recovery continuation.');
        return stop('Recovery stopped: it is not known whether the continuation was delivered. Check the conversation before continuing.');
      }
      const acceptedMatches =
        !!accepted && (!accepted.sessionID || accepted.sessionID === sessionID) && (!accepted.id || accepted.id === messageID);
      if (!current()) {
        const cancelledGeneration = this.cancelledDeliveries.get(messageID);
        this.cancelledDeliveries.delete(messageID);
        if (cancelledGeneration !== undefined && acceptedMatches && !this.disposed && this.hub.client === client) {
          await this.stopDeliveredContinuation(client, sessionID, messageID);
          const stopped = this.sessions.get(sessionID);
          if (
            stopped &&
            !stopped.enabled &&
            !stopped.waiting &&
            !stopped.continuing &&
            stopped.generation === cancelledGeneration
          ) {
            stopped.stopped = 'Recovery stopped: cancelled while submitting; the continuation was interrupted or may need checking.';
            this.refresh();
          }
        }
        return;
      }
      this.cancelledDeliveries.delete(messageID);
      if (tracked.continuing) tracked.continuing.submitting = false;
      if (accepted?.sessionID && accepted.sessionID !== sessionID) {
        return stop('Recovery stopped: OpenCode returned an unexpected continuation record.');
      }
      if (accepted?.id && accepted.id !== messageID) {
        return stop('Recovery stopped: OpenCode returned an unexpected continuation record.');
      }
      if (tracked.continuing) tracked.continuing.accepted = true;
      this.refresh();
    } catch {
      if (!current()) return;
      stop('Recovery stopped: the conversation could not be verified before continuing.');
    }
  }
}
