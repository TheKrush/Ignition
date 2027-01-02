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
  /** Its execution has been seen to start. */
  started?: boolean;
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
  /**
   * An execution that recovery must leave alone, as it was stopped or is a continuation nobody wants any
   * more: the one running now, or the next to start. Without this, its failure would begin a new wait.
   */
  ignored?: 'current' | 'next';
  /** The user has been told that this episode goes on without an open tab. */
  announced?: boolean;
}

interface CancelledDelivery {
  sessionID: string;
  /** The stopped-state generation it left behind. */
  generation: number;
  /** False when new input took over, which an interrupt would end as well. */
  interrupt: boolean;
}

export class CongestionRecovery {
  private readonly sessions = new Map<string, SessionRecovery>();
  private readonly runs = new Map<string, Execution>();
  /** In-flight synthetic submissions cancelled explicitly. */
  private readonly cancelledDeliveries = new Map<string, CancelledDelivery>();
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
    this.hub.sessionsChanged();
  }

  /**
   * Known to be nobody's subagent. Whatever a subagent does after its job has reported is reported to
   * its parent again, so one is never continued without the user watching it.
   */
  private standalone(sessionID: string): boolean {
    return this.hub.parents.has(sessionID) && !this.hub.parents.get(sessionID);
  }

  /** Whether recovery may follow this conversation: it is open here, or it was turned on and stands alone. */
  private follows(sessionID: string, state: SessionRecovery | undefined): boolean {
    return !!this.hub.chatFor(sessionID) || (!!state?.enabled && this.standalone(sessionID));
  }

  /** Why the conversation cannot be continued, as far as this window can tell without asking OpenCode. */
  private unavailable(sessionID: string): string | undefined {
    const chat = this.hub.chatFor(sessionID);
    // A view that is still reading the chat knows nothing of it yet, so it is judged as without one.
    if (!chat?.has(sessionID) && this.standalone(sessionID)) return undefined;
    if (!chat) return this.standalone(sessionID) ? undefined : 'Recovery stopped: the conversation is no longer open here.';
    const { busy, blocked } = chat.state();
    return chat.inFlight || chat.hasQueuedInput || busy || blocked ? 'Recovery stopped: the conversation is not idle and available.' : undefined;
  }

  /** Says once per episode that recovery goes on without an open tab. */
  private announce(sessionID: string): void {
    const state = this.sessions.get(sessionID);
    if (this.disposed || !state || state.announced || !this.isBusy(sessionID) || this.hub.chatFor(sessionID)) return;
    state.announced = true;
    this.hub.onUnwatchedRecovery?.(sessionID);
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

  /** Conversations waiting to be continued. One that is being continued counts as running. */
  pending(): number {
    return [...this.sessions.values()].filter((state) => state.waiting).length;
  }

  private clearEpisode(state: SessionRecovery): void {
    if (state.waiting) this.cancelTimer(state.waiting.timer);
    state.waiting = undefined;
    state.continuing = undefined;
    state.snapshot = undefined;
    state.attempts = 0;
    state.total = 0;
    state.lastProgressAt = undefined;
    state.announced = undefined;
    state.generation++;
  }

  /** Only an explicit cancel, disable, stop or new input marks an in-flight synthetic submission for withdrawal. */
  private markCancelledDelivery(sessionID: string, state: SessionRecovery, interrupt = true): void {
    const continuing = state.continuing;
    if (!continuing?.submitting || continuing.accepted) return;
    this.cancelledDeliveries.set(continuing.messageID, { sessionID, generation: state.generation + 1, interrupt });
  }

  /** What recovery itself started, or the user stopped, does not count as a new failure to recover from. */
  private ignoreExecution(sessionID: string, state: SessionRecovery): void {
    const { continuing } = state;
    if (this.runs.has(sessionID) || this.hub.active.has(sessionID)) state.ignored = 'current';
    else if (continuing && !continuing.started && (continuing.submitting || continuing.accepted)) state.ignored = 'next';
  }

  /**
   * Ends an episode with a reason the user sees. The conversation stays opted in for later failures,
   * unless it is no longer certain what OpenCode did or which conversation this is: then `disable`.
   */
  private stopEpisode(sessionID: string, reason: string, disable = false): void {
    const state = this.sessions.get(sessionID);
    if (!state) return;
    const unwatched = this.isBusy(sessionID) && !this.hub.chatFor(sessionID);
    if (state.continuing) this.ignoreExecution(sessionID, state);
    this.clearEpisode(state);
    state.stopped = reason;
    if (disable) state.enabled = false;
    this.refresh();
    if (unwatched) this.hub.onUnwatchedRecovery?.(sessionID, reason);
  }

  private finishEpisode(state: SessionRecovery): void {
    this.clearEpisode(state);
    state.stopped = undefined;
    this.refresh();
  }

  private exhaust(sessionID: string, state: SessionRecovery, reason: string): void {
    this.stopEpisode(sessionID, `Recovery stopped: ${reason} (${state.total} continuations total). A new execution gets a fresh budget.`);
  }

  /** Explicit conversation-level choice, kept until it is turned off or the connection ends. In memory only. */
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
        state.ignored = undefined;
      }
      this.refresh();
      return;
    }
    if (!state) return;
    const active = !!state.waiting || !!state.continuing;
    void this.withdraw(sessionID, state);
    this.ignoreExecution(sessionID, state);
    this.markCancelledDelivery(sessionID, state);
    this.clearEpisode(state);
    state.enabled = false;
    if (active) state.stopped = 'Recovery stopped: turned off.';
    this.refresh();
  }

  /**
   * The user stopped the response or cancelled the wait. The episode ends without a notice, as they know,
   * and what still runs is not recovered when it fails. The opt-in is a separate choice and stays.
   */
  cancel(sessionID: string): void {
    const state = this.sessions.get(sessionID);
    if (!state) return;
    this.ignoreExecution(sessionID, state);
    if (!this.isBusy(sessionID)) return;
    void this.withdraw(sessionID, state);
    this.markCancelledDelivery(sessionID, state);
    this.finishEpisode(state);
  }

  /** An accepted continuation that has not started is taken out of the queue, where an interrupt does not reach it. */
  private async withdraw(sessionID: string, { continuing }: SessionRecovery): Promise<void> {
    const client = this.hub.client;
    if (client && continuing?.accepted && !continuing.started) await this.stopDeliveredContinuation(client, sessionID, continuing.messageID);
  }

  /** `cancel` for a conversation with no open tab, whose continuation is interrupted from here. */
  async stopUnwatched(sessionID: string): Promise<void> {
    const client = this.hub.client;
    const running = !!this.sessions.get(sessionID)?.continuing?.accepted;
    this.cancel(sessionID);
    if (running && client) await client.session.interrupt({ sessionID }, within(READ_TIMEOUT_MS));
  }

  dismissNotice(sessionID: string): void {
    const state = this.sessions.get(sessionID);
    if (!state || !state.stopped) return;
    state.stopped = undefined;
    if (!state.enabled && !state.waiting && !state.continuing) this.sessions.delete(sessionID);
    this.refresh();
  }

  /** New input takes the place of a pending continuation. What it starts can be recovered in its turn. */
  onUserInput(sessionID: string | undefined): void {
    // What runs from here on is the user's, so a continuation cancelled before is no longer interrupted.
    for (const delivery of this.cancelledDeliveries.values()) if (delivery.sessionID === sessionID) delivery.interrupt = false;
    const state = sessionID === undefined ? undefined : this.sessions.get(sessionID);
    if (!state) return;
    if (state.waiting || state.continuing) {
      void this.withdraw(sessionID!, state);
      this.markCancelledDelivery(sessionID!, state, false);
      this.finishEpisode(state);
    }
    state.ignored = undefined;
  }

  onRouteChange(sessionID: string | undefined, reason: string): void {
    const state = sessionID === undefined ? undefined : this.sessions.get(sessionID);
    if (!sessionID || !state || !this.isBusy(sessionID)) return;
    this.markCancelledDelivery(sessionID, state);
    this.stopEpisode(sessionID, reason);
  }

  /** Stops and forgets recovery for a conversation that moved, was deleted, or left this window. */
  forget(sessionID: string | undefined): void {
    if (!sessionID) return;
    const state = this.sessions.get(sessionID);
    if (state) this.clearEpisode(state);
    this.sessions.delete(sessionID);
    this.runs.delete(sessionID);
  }

  /** A tab closing ends nothing for a conversation that stands alone. Any other is recovered only while open. */
  releaseIfUnwatched(sessionID: string | undefined): void {
    if (!sessionID || this.hub.chatFor(sessionID)) return;
    if (!this.sessions.get(sessionID)?.enabled || !this.standalone(sessionID)) return this.forget(sessionID);
    // Afterwards, as the same event may yet end the episode, or another tab may be about to show it.
    setTimeout(() => this.announce(sessionID), 0);
  }

  /** Connection loss/restart disarms everything; recovery is never resumed automatically. */
  disconnect(): void {
    for (const [sessionID, state] of this.sessions) {
      state.lastSeq = undefined;
      state.ignored = undefined;
      if (!state.enabled && !state.waiting && !state.continuing) continue;
      const unwatched = this.isBusy(sessionID) && !this.hub.chatFor(sessionID);
      this.clearEpisode(state);
      state.enabled = false;
      state.stopped = 'Recovery stopped: OpenCode disconnected.';
      if (unwatched) this.hub.onUnwatchedRecovery?.(sessionID, state.stopped);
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

  /**
   * One best-effort stop for a continuation that arrived, or may have, after the user had cancelled it.
   * Resolves to whether an interrupt was tried.
   */
  private async stopDeliveredContinuation(client: Client, sessionID: string, messageID: string, cancelled?: CancelledDelivery): Promise<boolean> {
    try {
      await client.session.inbox.cancel({ sessionID, inboxID: messageID }, within(READ_TIMEOUT_MS));
    } catch {
      // The item was already delivered or the inbox is unavailable; interrupt below is still attempted.
    }
    // Input can have come while that was asked, so only now is it settled whose response would be interrupted.
    this.cancelledDeliveries.delete(messageID);
    if (!cancelled?.interrupt || this.disposed || this.hub.client !== client) return false;
    try {
      await client.session.interrupt({ sessionID }, within(READ_TIMEOUT_MS));
    } catch {
      // The connection may have gone away; the caller shows a check-the-conversation notice.
    }
    return true;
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
        if (state) state.ignored = state.ignored === 'next' ? 'current' : undefined;
        if (state?.continuing) state.continuing.started = true;
        if (state?.waiting) this.stopEpisode(sessionID, 'Recovery stopped: another execution started.');
        if (this.follows(sessionID, state)) this.runs.set(sessionID, {});
        return;
      }
      case 'session.step.started': {
        if (!this.follows(sessionID, state)) return;
        if (state?.waiting) this.stopEpisode(sessionID, 'Recovery stopped: another execution started.');
        const run = this.runs.get(sessionID) ?? {};
        run.assistantMessageID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : undefined;
        run.model = this.copyModel(data.model);
        run.agent = typeof data.agent === 'string' ? data.agent : undefined;
        this.runs.set(sessionID, run);
        if (state?.continuing) state.continuing.started = true;
        if (state?.continuing && state.snapshot) {
          if (
            !run.model ||
            !sameRef(run.model, state.snapshot.model) ||
            (run.agent ?? undefined) !== state.snapshot.agent
          ) {
            this.stopEpisode(sessionID, 'Recovery stopped: model, effort or agent changed.');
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
            this.stopEpisode(sessionID, 'Recovery stopped: model or reasoning effort changed.');
          }
        }
        return;
      }
      case 'session.agent.selected': {
        if (activeEpisode && state?.snapshot) {
          if ((typeof data.agent === 'string' ? data.agent : undefined) !== state.snapshot.agent) {
            this.stopEpisode(sessionID, 'Recovery stopped: agent changed.');
          }
        }
        return;
      }
      case 'session.revert.staged':
      case 'session.revert.committed': {
        if (activeEpisode) this.stopEpisode(sessionID, 'Recovery stopped: the conversation has a staged revert.');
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
        if (data.item?.type === 'user') this.onUserInput(sessionID);
        return;
      }
      case 'session.execution.interrupted': {
        const hadRun = this.runs.delete(sessionID);
        if (activeEpisode && (hadRun || state?.continuing)) {
          this.stopEpisode(sessionID, 'Recovery stopped: the execution was interrupted.');
        }
        if (state) state.ignored = undefined;
        return;
      }
      case 'session.execution.succeeded': {
        this.runs.delete(sessionID);
        if (!state) return;
        if (state.ignored === 'current') state.ignored = undefined;
        if (state.waiting || state.continuing || state.stopped) this.finishEpisode(state);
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
    const ignored = state?.ignored === 'current';
    if (state && ignored) state.ignored = undefined;
    if (!state || !state.enabled || ignored || !this.follows(sessionID, state)) return;
    // Only a failure belonging to a tracked execution can start or advance recovery. A duplicate or late
    // failure without a started execution is ignored even while a synthetic continuation is being tracked.
    if (!run) return;

    const model = run.model;
    const agent = run.agent;
    const activeEpisode = !!(state.waiting || state.continuing);
    const classified = classifyProviderCongestion(error);
    const eligible = !!classified && !!model && model.providerID === CONGESTION_PROVIDER_ID;

    if (state.snapshot && model && (!sameRef(model, state.snapshot.model) || (agent ?? undefined) !== state.snapshot.agent)) {
      this.stopEpisode(sessionID, 'Recovery stopped: model, effort or agent changed.');
      return;
    }

    if (!eligible) {
      if (activeEpisode) {
        this.stopEpisode(sessionID, 'Recovery stopped: the provider error was not eligible for congestion recovery.');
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
    if (this.hub.chatFor(sessionID)?.hasQueuedInput) {
      this.stopEpisode(sessionID, 'Recovery stopped: a queued user message is waiting.');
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
    if (!this.hub.chatFor(sessionID)) void this.checkUnwatched(sessionID, generation);
  }

  /**
   * Without an open tab nothing here knows what is queued, so OpenCode is asked. When it cannot say,
   * the wait goes on: nothing is sent before the same question has been answered again.
   */
  private async checkUnwatched(sessionID: string, generation: number): Promise<void> {
    const client = this.hub.client;
    const inbox = await client?.session.inbox.list({ sessionID }, within(READ_TIMEOUT_MS)).catch(() => undefined);
    if (this.disposed || this.sessions.get(sessionID)?.waiting?.generation !== generation) return;
    if (Array.isArray(inbox) && inbox.length) {
      return this.stopEpisode(sessionID, 'Recovery stopped: waiting work is already queued in the conversation.');
    }
    this.announce(sessionID);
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
    const stop = (reason: string, disable = false) => {
      if (current()) this.stopEpisode(sessionID, reason, disable);
    };

    if (snapshot.directory !== this.hub.directory) return stop('Recovery stopped: the conversation moved to another folder.', true);
    const problem = this.unavailable(sessionID);
    if (problem) return stop(problem);
    const client = this.hub.client;
    if (!client || this.hub.connection.status !== 'ready') return stop('Recovery stopped: OpenCode is not connected.');

    try {
      const info = await client.session.get({ sessionID }, within(READ_TIMEOUT_MS));
      if (!current()) return;
      if (info.id !== sessionID) return stop('Recovery stopped: the conversation identity changed.', true);
      if (!this.hub.owns(info.location?.directory)) return stop('Recovery stopped: the conversation moved to another folder.', true);
      // What this window remembers about its parent is not enough to go by while nobody is watching.
      const delegated = () => !!info.parentID && !this.hub.chatFor(sessionID);
      if (delegated()) return stop('Recovery stopped: the conversation belongs to another one.', true);
      if (info.revert) return stop('Recovery stopped: the conversation has a staged revert.');
      if (!info.model || !sameRef(info.model, snapshot.model)) return stop('Recovery stopped: model or reasoning effort changed.');
      if ((info.agent ?? undefined) !== snapshot.agent) return stop('Recovery stopped: agent changed.');

      const active = await client.session.active(within(READ_TIMEOUT_MS));
      if (!current()) return;
      if (!active || sessionID in active) return stop('Recovery stopped: the conversation is already running or could not be verified idle.');
      if (this.hub.active.has(sessionID) || this.runs.has(sessionID)) {
        return stop('Recovery stopped: the conversation is already running.');
      }

      const inbox = await client.session.inbox.list({ sessionID }, within(READ_TIMEOUT_MS));
      if (!current()) return;
      if (!Array.isArray(inbox) || inbox.length > 0) return stop('Recovery stopped: waiting work is already queued in the conversation.');
      if (this.hub.client !== client || this.hub.connection.status !== 'ready') return stop('Recovery stopped: OpenCode is not connected.');
      const changed = this.unavailable(sessionID);
      if (changed) return stop(changed);
      if (delegated()) return stop('Recovery stopped: the conversation belongs to another one.', true);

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
        const uncertain = 'Recovery stopped: it is not known whether the continuation was delivered. Check the conversation before continuing.';
        const refused = isRejection(error);
        const cancelled = this.cancelledDeliveries.get(messageID);
        const live = current();
        if (!live) {
          if (!cancelled || refused || this.disposed || this.hub.client !== client) {
            this.cancelledDeliveries.delete(messageID);
            return;
          }
          // It may still run, though it was cancelled, and its failure must not start recovery again.
          if (cancelled.interrupt && this.sessions.get(sessionID)?.generation === cancelled.generation) {
            const unwatched = !this.hub.chatFor(sessionID);
            this.stopEpisode(sessionID, uncertain, true);
            if (unwatched) this.hub.onUnwatchedRecovery?.(sessionID, uncertain);
          }
          await this.stopDeliveredContinuation(client, sessionID, messageID, cancelled);
          return;
        }
        this.cancelledDeliveries.delete(messageID);
        if (live.continuing) live.continuing.submitting = false;
        return refused ? stop('Recovery stopped: OpenCode refused the recovery continuation.') : stop(uncertain, true);
      }
      const acceptedMatches =
        !!accepted && (!accepted.sessionID || accepted.sessionID === sessionID) && (!accepted.id || accepted.id === messageID);
      if (!current()) {
        const cancelled = this.cancelledDeliveries.get(messageID);
        if (!cancelled || !acceptedMatches || this.disposed || this.hub.client !== client) this.cancelledDeliveries.delete(messageID);
        else {
          const interrupted = await this.stopDeliveredContinuation(client, sessionID, messageID, cancelled);
          const stopped = this.sessions.get(sessionID);
          if (interrupted && stopped?.generation === cancelled.generation) {
            stopped.stopped = 'Recovery stopped: cancelled while submitting; the continuation was interrupted or may need checking.';
            this.refresh();
          }
        }
        return;
      }
      this.cancelledDeliveries.delete(messageID);
      if (tracked.continuing) tracked.continuing.submitting = false;
      if (accepted?.sessionID && accepted.sessionID !== sessionID) {
        return stop('Recovery stopped: OpenCode returned an unexpected continuation record.', true);
      }
      if (accepted?.id && accepted.id !== messageID) {
        return stop('Recovery stopped: OpenCode returned an unexpected continuation record.', true);
      }
      if (tracked.continuing) tracked.continuing.accepted = true;
      this.refresh();
    } catch {
      if (!current()) return;
      stop('Recovery stopped: the conversation could not be verified before continuing.');
    }
  }
}
