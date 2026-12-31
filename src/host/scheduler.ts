import { randomUUID } from 'node:crypto';
import { validStop, stopInstruction, type StopCondition } from '../core/schedule';
import { findModel, formatRef, sameRef, selectableAgents } from '../core/models';
import { GRACE_MS, MAX_ACTIVE, firstOccurrence, isActive, nextOccurrence, prune, scheduleError, validRepeat, type RepeatMinutes, type RepeatStart, type ScheduledPrompt, type ScheduledRoute, type ScheduleRevision } from '../core/schedule';
import { parseSlash } from '../core/slash';
import { isMessageNotFound, isRejection, newMessageID } from '../core/submission';
import type { Client } from './connection';
import { PROMPT_TIMEOUT_MS, within } from './deadline';
import { errorText, type Hub } from './hub';
import type { ScheduleStore, StoredSchedule } from './schedule-store';

const HEARTBEAT_MS = 5000;
const MISSED = 'VS Code was closed, asleep or disconnected for more than 5 minutes past the scheduled time.';
const UNKNOWN = 'It is not known whether OpenCode received it, so it was not sent again. Check the conversation.';
const DISCONNECTED_NOTE =
  'Waiting for OpenCode to reconnect. Will send automatically if it reconnects within 5 minutes of the scheduled time.';
const UNCONFIRMED_WAIT_NOTE = 'Waiting behind an unconfirmed message in this tab.';
const LEGACY = 'This schedule has no verified delivery route. Check the conversation and schedule it again if it has not arrived.';
const ROUTE_UNAVAILABLE = 'The conversation’s current agent, model or reasoning variant could not be verified. Check the route in OpenCode.';
const ROUTE_CHANGED = 'The agent, provider, model or reasoning variant changed. Retry on the original route, or use a fresh conversation for a new recipient.';
const PICK_CHANGED = 'The tab’s selected route differs from the conversation’s route. Check the selection in OpenCode before using Scheduled Prompts.';
const IN_FLIGHT = 'Delivery may still be in progress. Check the conversation before sending again.';
const CHANGED = 'That scheduled prompt changed. Open it again and try again.';
const ELSEWHERE = 'The conversation was moved to a different workspace folder, so this was not sent. Retry if it comes back, or send it from there.';
const REVERTING = 'A revert is staged for this conversation. Resolve it in OpenCode, then retry.';

type SessionInfo = Awaited<ReturnType<Client['session']['get']>>;
const gone = (error: unknown) => (error as { _tag?: string } | undefined)?._tag === 'SessionNotFoundError';
const pending = (entry: ScheduledPrompt) => entry.status === 'pending' || entry.status === 'waiting';

export class Scheduler {
  private entries: StoredSchedule[] = [];
  private readonly listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setInterval>;
  /** When OpenCode was last reachable. Zero until it has been, so a reload counts as time away. */
  private alive = 0;
  private running?: Promise<void>;
  private again = false;
  private disposed = false;
  private dispatching?: string;
  /** An explicit retry may wait in this host, but an uncertain send never re-arms on restart. */
  private readonly retries = new Map<string, string>();
  private looked?: Client;
  private readonly checked = new Set<string>();
  private readonly unconfirmedCreates = new Map<string, string>();
  storageProblem?: string;

  constructor(
    private readonly hub: Hub,
    private readonly store: ScheduleStore,
    private readonly options: { now?: () => number; attention?: (entry: ScheduledPrompt) => void } = {},
  ) {
    hub.scheduler = this;
    this.refresh();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), HEARTBEAT_MS);
    this.timer.unref?.();
    void this.tick();
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.timer);
    this.listeners.clear();
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Whether something may still be sent, which is what justifies connecting before anyone asks. */
  needsConnection(): boolean {
    return this.list().some(
      (entry) => !!entry.route && pending(entry) && (!!entry.repeat || this.now() - entry.at <= GRACE_MS),
    );
  }

  /** This folder's prompts, soonest first. Another folder's are kept but neither shown nor sent. */
  list(): StoredSchedule[] {
    return this.entries
      .filter((entry) => this.hub.owns(entry.directory))
      .map((entry) => {
        if (entry.status === 'sending' && entry.revision !== this.dispatching) return { ...entry, uncertain: true, note: UNKNOWN };
        return this.heldRetry(entry) ? { ...entry, status: 'failed' as const, uncertain: true, note: UNKNOWN } : entry;
      })
      .sort((a, b) => a.at - b.at);
  }

  forSession(sessionID: string): StoredSchedule[] {
    return this.list().filter((entry) => entry.sessionID === sessionID);
  }

  reload(): void {
    this.refresh();
  }

  private heldRetry(entry: ScheduledPrompt): boolean {
    return pending(entry) && !!entry.uncertain && this.retries.get(entry.id) !== entry.revision;
  }

  private refresh(): boolean {
    let entries: StoredSchedule[];
    try {
      entries = this.store.read();
    } catch (error) {
      const message = 'Could not read scheduled prompts: ' + errorText(error);
      if (message !== this.storageProblem) this.hub.ui.log(message);
      this.storageProblem = message;
      return false;
    }
    this.storageProblem = undefined;
    if (this.entries !== entries) {
      this.entries = entries;
      for (const [id, revision] of this.retries) {
        if (!entries.some((entry) => entry.id === id && entry.revision === revision)) this.retries.delete(id);
      }
      this.listeners.forEach((listener) => listener());
      this.hub.postAll();
    }
    return true;
  }

  /** Compare against disk, including for changes that only update status. */
  private change(entry: StoredSchedule, patch: Partial<ScheduledPrompt>, publish = true): StoredSchedule | undefined {
    const updated = this.store.update((entries) => {
      if (!entries.some((current) => current.id === entry.id && current.revision === entry.revision)) {
        return { result: undefined };
      }
      const next = { ...entry, note: undefined, ...patch, revision: randomUUID(), updatedAt: this.now() };
      if (next.uncertain && !next.note?.includes(UNKNOWN)) next.note = next.note ? next.note + ' ' + UNKNOWN : UNKNOWN;
      return {
        entries: prune(entries.map((other) => other.id === entry.id ? next : other), this.now()),
        result: next,
      };
    });
    if (updated && this.retries.get(entry.id) === entry.revision) {
      if (updated.uncertain && pending(updated)) this.retries.set(entry.id, updated.revision);
      else this.retries.delete(entry.id);
    }
    if (publish) this.refresh();
    return updated;
  }

  private settle(entry: StoredSchedule, status: 'failed' | 'missed', note: string, uncertain = entry.uncertain): void {
    if (entry.repeat && status === 'missed' && uncertain) status = 'failed';
    if (entry.repeat && status === 'missed') {
      this.change(entry, { status: 'pending', at: nextOccurrence(entry.at, entry.repeat, this.now()), messageID: undefined });
      return;
    }
    const next = this.change(entry, { status, note, uncertain });
    if (next) this.options.attention?.(next);
  }

  private sent(entry: StoredSchedule): void {
    if (entry.repeat) {
      this.change(entry, {
        status: 'pending', at: nextOccurrence(entry.at, entry.repeat, this.now()),
        previousID: entry.messageID, messageID: undefined, uncertain: undefined,
      });
      return;
    }
    this.change(entry, { status: 'submitted', submittedAt: this.now(), uncertain: undefined });
  }

  private textError(text: string, at: number, allowDue = false): string | undefined {
    const slash = parseSlash(text.trim(), this.hub.slash);
    return slash ? `Commands cannot be scheduled: /${slash.entry.name}` : scheduleError(text, at, this.now(), allowDue);
  }

  private here(sessionID: string, info: SessionInfo): boolean {
    return this.hub.owns(info.location?.directory) && !this.hub.elsewhere.has(sessionID);
  }

  private route(info: SessionInfo): ScheduledRoute | undefined {
    const { catalog, catalogFresh } = this.hub;
    const { agent, model } = info;
    if (!catalogFresh || !catalog || !agent || !model) return undefined;
    const offered = findModel(catalog, model);
    if (!offered || !selectableAgents(catalog).some((choice) => choice.id === agent)) return undefined;
    if (model.variant !== undefined && model.variant !== 'default' && !offered.variants.includes(model.variant)) return undefined;
    return { agent, model: { providerID: model.providerID, id: model.id, variant: model.variant } };
  }

  private matchesTab(sessionID: string, route: ScheduledRoute): boolean {
    const selection = this.hub.chatFor(sessionID)?.selectionFor(sessionID);
    return !selection || (!selection.unavailableAgent && selection.agent?.id === route.agent && sameRef(selection.model, route.model));
  }

  validate(text: string, at: number, repeat?: RepeatMinutes, start?: RepeatStart): string | undefined {
    if (start && (!repeat || start === 'keep')) return 'Choose a starting time.';
    if (repeat !== undefined && !validRepeat(repeat)) return 'Choose a supported interval.';
    return this.textError(text, firstOccurrence(at, repeat, start, this.now()), start === 'available');
  }

  async create(sessionID: string, text: string, at: number, repeat?: RepeatMinutes, start?: RepeatStart, stillCurrent?: () => boolean, stop?: StopCondition): Promise<string | undefined> {
    if (stop !== undefined && (!repeat || !validStop(stop))) return 'Choose a valid stop marker.';
    const previous = this.unconfirmedCreates.get(sessionID);
    if (previous) {
      if (!this.refresh()) return 'The previous schedule could not be confirmed. Check Scheduled Prompts before retrying.';
      this.unconfirmedCreates.delete(sessionID);
      if (this.entries.some(entry => entry.id === previous)) return 'The previous schedule was saved. Check Scheduled Prompts before adding another.';
    }
    const client = this.hub.client;
    const problem = this.validate(text, at, repeat, start);
    if (problem) return problem;
    if (!client) return 'OpenCode is not connected.';
    let attemptedID: string | undefined;
    try {
      const info = await client.session.get({ sessionID }, within());
      if (stillCurrent && !stillCurrent()) return 'The chat changed, so nothing was scheduled.';
      if (stillCurrent && info.revert) return REVERTING;
      if (!this.here(sessionID, info)) return 'This chat belongs to a different workspace folder.';
      const route = this.route(info);
      if (this.disposed || this.hub.client !== client || info.id !== sessionID || !route) return ROUTE_UNAVAILABLE;
      if (!this.matchesTab(sessionID, route)) return PICK_CHANGED;
      const result = this.store.update((entries) => {
        if (entries.filter((entry) => this.hub.owns(entry.directory) && isActive(entry)).length >= MAX_ACTIVE) {
          return { result: `At most ${MAX_ACTIVE} prompts can be scheduled at once.` };
        }
        const due = firstOccurrence(at, repeat, start, this.now());
        const problem = this.textError(text, due, start === 'available');
        if (problem) return { result: problem };
        const entry: StoredSchedule = {
          id: randomUUID(),
          revision: randomUUID(),
          sessionID,
          title: info.title || 'Untitled chat',
          directory: info.location!.directory,
          route,
          text,
          at: due,
          repeat,
          stop,
          status: 'pending',
          updatedAt: this.now(),
        };
        attemptedID = entry.id;
        return { entries: prune([...entries, entry], this.now()), result: undefined };
      });
      this.refresh();
      return result;
    } catch (error) {
      // A cleanup failure can follow a successful atomic replacement. Confirm
      // this exact write before offering a retry that could create a duplicate.
      if (attemptedID) {
        if (!this.refresh()) {
          this.unconfirmedCreates.set(sessionID, attemptedID);
          return 'The schedule may have been saved. Check Scheduled Prompts before retrying.';
        }
        if (this.entries.some(entry => entry.id === attemptedID)) return undefined;
      }
      return `Could not schedule the prompt: ${errorText(error)}`;
    }
  }

  private async action(ref: ScheduleRevision, run: (entry: StoredSchedule) => string | undefined | Promise<string | undefined>): Promise<string | undefined> {
    try {
      if (!this.refresh()) return this.storageProblem;
      const entry = this.entries.find((entry) => entry.id === ref.id && this.hub.owns(entry.directory));
      if (!entry) return 'That scheduled prompt no longer exists.';
      if (entry.revision !== ref.revision) return CHANGED;
      return await run(entry);
    } catch (error) {
      return `Could not update the scheduled prompt: ${errorText(error)}`;
    }
  }

  private changeProblem(entry: ScheduledPrompt): string | undefined {
    if (entry.status === 'sending') return IN_FLIGHT;
    if (entry.status === 'submitted') return 'That prompt has already been sent.';
    return undefined;
  }

  edit(ref: ScheduleRevision, text: string, at: number, repeat?: RepeatMinutes, start?: RepeatStart, stop?: StopCondition): Promise<string | undefined> {
    if (stop !== undefined && (!repeat || !validStop(stop))) return Promise.resolve('Choose a valid stop marker.');
    return this.action(ref, async (entry) => {
      if (repeat !== undefined && !validRepeat(repeat)) return 'Choose a supported interval.';
      if (start && (!repeat || (start === 'keep' && !entry.repeat))) return 'Choose a starting time.';
      if (start === 'keep') at = entry.at;
      const problem = this.changeProblem(entry) ?? this.textError(text, firstOccurrence(at, repeat, start, this.now()), start === 'available' || start === 'keep');
      if (problem) return problem;
      if (entry.status === 'cancelled') return 'Restore this prompt before editing it.';
      if (entry.uncertain) return 'This prompt may already have arrived. Check the conversation, then dismiss it or retry.';
      if (!entry.route) return LEGACY;
      const stopped = await this.stopPrevious(entry);
      if (typeof stopped === 'string') return stopped;
      const status = entry.status === 'paused' && repeat ? 'paused'
        : start === 'keep' && (entry.status === 'waiting' || entry.status === 'failed') ? entry.status : 'pending';
      const due = firstOccurrence(at, repeat, start, this.now());
      return this.change(stopped, { text, at: due, repeat, stop, status, note: status === 'failed' ? entry.note : undefined, messageID: undefined, previousID: undefined }) ? undefined : CHANGED;
    });
  }

  /** Also what "Retry now" does. A busy chat is still waited for. */
  sendNow(ref: ScheduleRevision): Promise<string | undefined> {
    return this.action(ref, async (entry) => {
      const { id } = entry;
      const client = this.hub.catalogFresh ? this.hub.client : undefined;
      if (entry.status === 'sending' || (entry.repeat && entry.uncertain)) {
        if (client && await this.reconcile(client, entry)) return undefined;
        return IN_FLIGHT;
      }
      const problem = this.changeProblem(entry);
      if (problem) return problem;
      if (entry.status === 'cancelled') return 'Restore this prompt before sending it.';
      if (entry.status === 'paused' || entry.repeat) return 'Use the recurring schedule controls.';
      if (this.hub.isEditing(id)) return 'That scheduled prompt is currently being edited in another view.';
      if (!client) return 'OpenCode is not ready, so nothing was sent.';
      if (!entry.route) return LEGACY;
      const next = this.change(entry, { at: this.now(), status: 'pending', messageID: entry.uncertain ? entry.messageID : undefined }, false);
      if (!next) return CHANGED;
      if (entry.uncertain) this.retries.set(id, next.revision);
      this.refresh();
      await this.tick();
      return undefined;
    });
  }

  cancel(ref: ScheduleRevision): Promise<string | undefined> {
    return this.action(ref, async (entry) => {
      const problem = this.changeProblem(entry);
      if (problem) return problem;
      if (!entry.repeat) return this.change(entry, { status: 'cancelled' }) ? undefined : CHANGED;
      const stopped = await this.stopPrevious(entry);
      if (typeof stopped === 'string') return stopped;
      return this.dismiss(stopped);
    });
  }

  /** Persist the hold before any inbox call. Only remove this occurrence, never stop a run. */
  private async stopPrevious(entry: StoredSchedule): Promise<StoredSchedule | string> {
    if (!entry.repeat) return entry;
    if (entry.uncertain) return IN_FLIGHT;
    const paused = this.change(entry, { status: 'paused', messageID: undefined });
    if (!paused) return CHANGED;
    if (!paused.previousID) return paused;
    const client = this.hub.client;
    const { sessionID, previousID } = paused;
    if (!client) return 'Paused. Reconnect to check the previous queued occurrence.';
    const info = await client.session.get({ sessionID }, within());
    if (info.id !== sessionID || !this.here(sessionID, info)) return ELSEWHERE;
    const inbox = await client.session.inbox.list({ sessionID }, within());
    if (inbox.some(item => item.id === previousID)) {
      if (this.hub.client !== client || !this.store.read().some(item => item.revision === paused.revision && item.id === paused.id)) return CHANGED;
      await client.session.inbox.cancel({ sessionID, inboxID: previousID }, within());
    }
    return this.change(paused, { previousID: undefined }) ?? CHANGED;
  }

  pause(ref: ScheduleRevision): Promise<string | undefined> {
    return this.action(ref, async entry => {
      if (!entry.repeat || entry.status === 'sending') return IN_FLIGHT;
      const result = await this.stopPrevious(entry);
      return typeof result === 'string' ? result : undefined;
    });
  }

  resume(ref: ScheduleRevision): Promise<string | undefined> {
    return this.action(ref, async entry => {
      if (!entry.repeat || entry.status !== 'paused') return 'Pause this schedule before resuming.';
      const stopped = entry.previousID ? await this.stopPrevious(entry) : entry;
      if (typeof stopped === 'string') return stopped;
      return this.change(stopped, { status: 'pending', at: nextOccurrence(entry.at, entry.repeat, this.now()) }) ? undefined : CHANGED;
    });
  }

  restore(ref: ScheduleRevision): Promise<string | undefined> {
    return this.action(ref, (entry) => {
      const problem = this.changeProblem(entry);
      if (problem) return problem;
      if (entry.status !== 'cancelled') return undefined;
      const patch: Partial<ScheduledPrompt> = entry.uncertain ? { status: 'failed', note: UNKNOWN }
        : entry.at > this.now() ? { status: 'pending', messageID: undefined }
        : { status: 'missed', note: 'Its time had passed when it was restored.' };
      return this.change(entry, patch) ? undefined : CHANGED;
    });
  }

  dismiss(ref: ScheduleRevision): Promise<string | undefined> {
    return this.action(ref, (entry) => {
      const { id } = entry;
      if (pending(entry) && !this.heldRetry(entry)) return 'Cancel it first.';
      if (entry.repeat && entry.previousID) return 'Check the queued occurrence first.';
      if (entry.status === 'sending') return IN_FLIGHT;
      const removed = this.store.update((entries) => {
        if (!entries.some((current) => current.id === id && current.revision === entry.revision)) return { result: false };
        return { entries: entries.filter((other) => other.id !== id), result: true };
      });
      this.refresh();
      return removed ? undefined : CHANGED;
    });
  }

  /** Check the latest completed answer against the exact preceding scheduled input. */
  private async checkStop(client: Client, entry: StoredSchedule): Promise<boolean> {
    const { stop, previousID, sessionID } = entry;
    if (!stop || !previousID || entry.uncertain || !pending(entry)) return false;
    const info = await client.session.get({ sessionID }, within());
    if (this.disposed || this.hub.client !== client) return true;
    if (info.id !== sessionID || !this.here(sessionID, info) || info.revert) {
      if (entry.at <= this.now()) this.settle(entry, 'failed', info.id !== sessionID ? ROUTE_UNAVAILABLE : info.revert ? REVERTING : ELSEWHERE);
      return true;
    }
    if (entry.at <= this.now() && this.busy(sessionID, {})) {
      if (entry.status !== 'waiting') this.change(entry, { status: 'waiting' });
      return true;
    }
    const page = await client.message.list({ sessionID, limit: 100, order: 'desc' }, within());
    if (this.disposed || this.hub.client !== client) return true;
    const [answer, ...prior] = page.data;
    const input = prior.find(message => message.type !== 'assistant' || message.finish !== 'tool-calls');
    if (answer?.type !== 'assistant' || answer.finish !== 'stop' || answer.error || input?.type !== 'user' || input.id !== previousID) {
      // A later input or an incomplete page can hide a marked answer. Hold only when a send is due and the chat is idle.
      if (entry.at > this.now()) return true;
      const active = await client.session.active(within());
      if (this.disposed || this.hub.client !== client) return true;
      if (this.busy(sessionID, active)) {
        if (entry.status !== 'waiting') this.change(entry, { status: 'waiting' });
        return true;
      }
      const inbox = await client.session.inbox.list({ sessionID }, within());
      if (this.disposed || this.hub.client !== client) return true;
      if (inbox.some(item => item.id === previousID)) {
        if (entry.status !== 'waiting') this.change(entry, { status: 'waiting', note: 'Previous occurrence is still queued in OpenCode.' });
        return true;
      }
      this.change(entry, { status: 'paused', note: 'Could not associate a final answer with the last occurrence. Check the conversation before resuming.' });
      return true;
    }
    const text = answer.content.filter(part => part.type === 'text').map(part => part.text).join('');
    if (!text.split(/\r?\n/).includes(stop.marker)) return false;
    this.change(entry, { status: 'paused', previousID: undefined, note: `Stopped on marker ${stop.marker}. Resume to restart.` });
    return true;
  }

  private readonly completed = new Set<string>();

  completedTurn(sessionID: string): void {
    if (!this.entries.some(entry => entry.sessionID === sessionID && entry.stop && pending(entry))) return;
    this.completed.add(sessionID);
    void this.tick();
  }

  /** Sends what is due. One pass runs at a time; a call during it asks for another. */
  tick(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = Promise.resolve().then(async () => {
      try {
        do {
          this.again = false;
          await this.pass();
        } while (this.again && !this.disposed);
      } catch (error) {
        this.hub.ui.log(`scheduled prompts: ${errorText(error)}`);
      } finally {
        this.running = undefined;
      }
    });
    return this.running;
  }

  private async pass(): Promise<void> {
    if (this.disposed || !this.refresh()) return;
    const now = this.now();
    const client = this.hub.catalogFresh ? this.hub.client : undefined;
    const away = now - this.alive > GRACE_MS;
    if (client) this.alive = now;
    if (client !== this.looked) {
      this.looked = client;
      this.checked.clear();
    }
    const entries = this.entries.filter((entry) => this.hub.owns(entry.directory)).sort((a, b) => a.at - b.at);
    const completed = new Set(this.completed);
    this.completed.clear();
    for (const entry of entries) {
      if (this.disposed) break;
      const late = now - entry.at > GRACE_MS;
      if (client && entry.stop && entry.previousID && pending(entry) && !this.hub.isEditing(entry.id) &&
          (completed.has(entry.sessionID) || entry.at <= now) && !(late && (entry.status === 'pending' || away))) {
        try {
          if (await this.checkStop(client, entry)) continue;
        } catch {
          // Never send a new occurrence when the previous response could not be checked.
          if (entry.at <= now) this.change(entry, { status: 'paused', note: 'Could not verify the stop marker. Check the conversation before resuming.' });
          continue;
        }
      }
      const held = this.heldRetry(entry);
      if (held) {
        if (client) await this.checkReceipt(client, entry);
      } else if (entry.status === 'waiting' && late && away) {
        this.settle(entry, 'missed', MISSED);
      } else if (this.hub.isEditing(entry.id)) {
        continue;
      } else if (pending(entry) && !entry.route) {
        this.settle(entry, 'failed', LEGACY);
      } else if (entry.status === 'pending' && late) {
        this.settle(entry, 'missed', MISSED);
      } else if (pending(entry) && entry.at <= now && client) {
        await this.deliver(client, entry, now, away);
      } else if (entry.status === 'pending' && entry.at <= now && !client && entry.note !== DISCONNECTED_NOTE) {
        this.change(entry, { note: DISCONNECTED_NOTE });
      } else if (client && (entry.status === 'sending' || (entry.uncertain && (entry.status === 'failed' || entry.status === 'missed')))) {
        await this.checkReceipt(client, entry);
      }
    }
  }

  private async checkReceipt(client: Client, entry: StoredSchedule): Promise<void> {
    if (!entry.messageID || this.checked.has(entry.messageID)) return;
    this.checked.add(entry.messageID);
    await this.reconcile(client, entry);
  }

  /** True when OpenCode has the message. Nothing is sent. */
  private async arrived(client: Client, sessionID: string, messageID: string): Promise<boolean> {
    // An item moves from the inbox to messages, never back.
    const inbox = (await client.session.inbox.list({ sessionID }, within())) as { id: string }[];
    if (inbox.some((item) => item.id === messageID)) return true;
    try {
      await client.session.message.get({ sessionID, messageID }, within());
      return true;
    } catch (error) {
      if (isMessageNotFound(error)) return false;
      throw error;
    }
  }

  private async reconcile(client: Client, entry: StoredSchedule): Promise<boolean> {
    if (!entry.messageID) return false;
    try {
      const info = await client.session.get({ sessionID: entry.sessionID }, within());
      if (info.id !== entry.sessionID || !this.here(entry.sessionID, info)) return false;
      if (!(await this.arrived(client, entry.sessionID, entry.messageID))) return false;
      this.sent(entry);
      return true;
    } catch {
      return false;
    }
  }

  private busy(sessionID: string, active: object): boolean {
    const hub = this.hub;
    return (
      sessionID in active ||
      hub.active.has(sessionID) ||
      !!hub.chatFor(sessionID)?.retrying ||
      hub.recovery.isBusy(sessionID) ||
      hub.runningAgents(sessionID) > 0 ||
      [...hub.permissions, ...hub.forms].some((request) => hub.belongsTo(request.sessionID, sessionID))
    );
  }

  private async deliver(client: Client, entry: StoredSchedule, started: number, away: boolean): Promise<void> {
    const { sessionID, route } = entry;
    if (!route) return;
    const paused = () => this.disposed || this.hub.isEditing(entry.id) || this.hub.client !== client || !this.hub.catalogFresh;
    const tooLate = () => {
      const now = this.now();
      return now - entry.at > GRACE_MS && (entry.status === 'pending' || away || now - started > GRACE_MS);
    };
    const locationProblem = (info: SessionInfo) => !this.here(sessionID, info) ? ELSEWHERE
      : info.id !== sessionID ? ROUTE_UNAVAILABLE
      : info.revert ? REVERTING
      : undefined;
    const routeProblem = (info: SessionInfo) => {
      const effective = this.route(info);
      if (!effective) return ROUTE_UNAVAILABLE;
      if (effective.agent !== route.agent || !sameRef(effective.model, route.model)) return ROUTE_CHANGED;
      if (!this.matchesTab(sessionID, route)) return PICK_CHANGED;
      return undefined;
    };
    const wait = (holdNote?: string) => {
      if (tooLate()) return this.settle(entry, 'missed', MISSED);
      if (entry.status !== 'waiting' || entry.note !== holdNote) this.change(entry, { status: 'waiting', note: holdNote });
    };
    const occupied = (active: object) => {
      const busy = this.busy(sessionID, active);
      const holds = this.hub.chatFor(sessionID)?.holdsSends;
      if (!busy && !holds) return false;
      wait(!busy && holds ? UNCONFIRMED_WAIT_NOTE : undefined);
      return true;
    };

    let sending: StoredSchedule | undefined;
    try {
      const info = await client.session.get({ sessionID }, within());
      if (paused()) return;
      const problem = locationProblem(info);
      if (problem) return this.settle(entry, 'failed', problem);
      if (entry.messageID && await this.arrived(client, sessionID, entry.messageID)) return this.sent(entry);
      const active = await client.session.active(within());
      if (paused() || occupied(active ?? {})) return;
      if (entry.repeat && entry.previousID) {
        const inbox = await client.session.inbox.list({ sessionID }, within());
        if (paused()) return;
        if (inbox.some(item => item.id === entry.previousID)) return wait('Previous occurrence is still queued in OpenCode.');
      }
      const unapproved = routeProblem(info);
      if (unapproved) return this.settle(entry, 'failed', unapproved);

      // Fetch the effective route last. The prompt API has no route or location precondition.
      const running = await client.session.active(within());
      const latest = await client.session.get({ sessionID }, within());
      if (paused()) return;
      const refused = locationProblem(latest) ?? routeProblem(latest);
      if (refused) return this.settle(entry, 'failed', refused);
      if (tooLate()) return this.settle(entry, 'missed', MISSED);
      if (occupied(running ?? {})) return;

      const messageID = entry.messageID ?? newMessageID();
      // No await between recording current ownership and initiating the one prompt request.
      sending = this.change(entry, { status: 'sending', messageID, previousID: undefined }, false);
      if (!sending) return;
      if (tooLate()) return this.settle(sending, 'missed', MISSED);
      this.dispatching = sending.revision;
      try {
        const request = client.session.prompt(
          {
            id: messageID,
            sessionID,
            text: sending.text.trim() + (sending.stop?.append ? '\n\n' + stopInstruction(sending.stop.marker) : ''),
            delivery: 'queue',
            metadata: { ignition: { requested: formatRef(route.model), scheduledAt: sending.at } },
          },
          within(PROMPT_TIMEOUT_MS),
        );
        this.refresh();
        await request;
      } catch (error) {
        this.hub.ui.log(`scheduled send: ${errorText(error)}`);
        if (isRejection(error)) return this.settle(sending, 'failed', `OpenCode did not accept it: ${errorText(error)}`);
        if (!await this.reconcile(client, sending)) this.settle(sending, 'failed', UNKNOWN, true);
        return;
      }
      this.sent(sending);
    } catch (error) {
      // If the ownership write succeeded but result recording failed, leave it unresolved.
      this.hub.ui.log(`scheduled prompt: ${errorText(error)}`);
      if (!sending && !paused() && isRejection(error)) {
        this.settle(entry, 'failed', gone(error) ? 'The conversation no longer exists.' : `OpenCode refused it: ${errorText(error)}`);
      }
    } finally {
      if (sending) {
        this.dispatching = undefined;
        this.refresh();
      }
    }
  }
}
