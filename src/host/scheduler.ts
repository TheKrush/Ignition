// Keeps scheduled prompts and sends each one through the ordinary prompt call when it is due. It
// runs in the extension host, so nothing is sent while VS Code is closed or the computer is asleep.
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { formatRef, resolveSelection, sameRef } from '../core/models';
import {
  GRACE_MS,
  isActive,
  MAX_ACTIVE,
  prune,
  readSchedules,
  scheduleError,
  type ScheduledPrompt,
} from '../core/schedule';
import { parseSlash } from '../core/slash';
import { isMessageNotFound, isRejection, newMessageID } from '../core/submission';
import type { Client } from './connection';
import { PROMPT_TIMEOUT_MS, within } from './deadline';
import { errorText, type Hub } from './hub';

const STORE = 'scheduledPrompts';
/** Checked against the clock rather than timed, so a computer waking from sleep is noticed. */
const HEARTBEAT_MS = 5000;
const CLAIM_KEEP_MS = 30 * 86_400_000;

const MISSED = 'VS Code was closed, asleep or disconnected for more than 5 minutes past the scheduled time.';
const UNKNOWN = 'It is not known whether OpenCode received it, so it was not sent again. Check the conversation.';
const DISCONNECTED_NOTE =
  'Waiting for OpenCode to reconnect. Will send automatically if it reconnects within 5 minutes of the scheduled time.';
const UNCONFIRMED_WAIT_NOTE = 'Waiting behind an unconfirmed message in this tab.';

export interface Memory {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

/**
 * Takes the one right to make a send. Answers undefined when it was taken now, or the message id
 * of whoever took it first: another window, or this one before a reload.
 */
export type Claim = ((key: string, messageID: string) => Promise<string | undefined>) & {
  /** Gives back a right that was taken and then not used: nothing was sent under it. */
  release(key: string): Promise<void>;
};

/** A claim is a file that can only be created once, which holds across windows. */
export function fileClaims(directory: string): Claim {
  const fileFor = (key: string) => join(directory, key.replace(/[^\w.-]/g, '_'));
  const take = async (key: string, messageID: string) => {
    await mkdir(directory, { recursive: true });
    const file = fileFor(key);
    try {
      await writeFile(file, messageID, { flag: 'wx' });
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error;
      return await readFile(file, 'utf8');
    }
    void forgetOld(directory).catch(() => {});
    return undefined;
  };
  return Object.assign(take, { release: (key: string) => rm(fileFor(key), { force: true }) });
}

async function forgetOld(directory: string): Promise<void> {
  for (const name of await readdir(directory)) {
    const file = join(directory, name);
    if (Date.now() - (await stat(file)).mtimeMs > CLAIM_KEEP_MS) await rm(file, { force: true });
  }
}

const gone = (error: unknown) => (error as { _tag?: string } | undefined)?._tag === 'SessionNotFoundError';

export class Scheduler {
  private entries: ScheduledPrompt[];
  private readonly listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setInterval>;
  /** When OpenCode was last reachable. Zero until it has been, so a reload counts as time away. */
  private alive = 0;
  private running?: Promise<void>;
  private again = false;
  private disposed = false;
  /** The connection on which unknown outcomes have already been looked into. */
  private looked?: Client;

  constructor(
    private readonly hub: Hub,
    private readonly memory: Memory,
    private readonly claim: Claim,
    private readonly options: { now?: () => number; attention?: (entry: ScheduledPrompt) => void } = {},
  ) {
    // A send that was under way when the window closed is never repeated on its own.
    this.entries = readSchedules(memory.get(STORE)).map((entry) =>
      entry.status === 'sending' ? { ...entry, status: 'failed', uncertain: true, note: UNKNOWN } : entry,
    );
    hub.scheduler = this;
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
      (entry) => (entry.status === 'pending' || entry.status === 'waiting') && this.now() - entry.at <= GRACE_MS,
    );
  }

  /** This folder's prompts, soonest first. Another folder's are kept but neither shown nor sent. */
  list(): ScheduledPrompt[] {
    return this.entries.filter((entry) => this.hub.owns(entry.directory)).sort((a, b) => a.at - b.at);
  }

  forSession(sessionID: string): ScheduledPrompt[] {
    return this.list().filter((entry) => entry.sessionID === sessionID);
  }

  private find(id: string): ScheduledPrompt | undefined {
    return this.entries.find((entry) => entry.id === id);
  }

  private async save(entries: ScheduledPrompt[]): Promise<void> {
    this.entries = prune(entries, this.now());
    const written = this.memory.update(STORE, this.entries);
    this.listeners.forEach((listener) => listener());
    this.hub.postAll();
    await written;
  }

  /** Entries are replaced, never changed, so an older reference shows that something happened. */
  private async change(entry: ScheduledPrompt, patch: Partial<ScheduledPrompt>): Promise<ScheduledPrompt> {
    const next: ScheduledPrompt = { ...entry, note: undefined, ...patch, updatedAt: this.now() };
    // Until it is known whether it arrived, the warning stays whatever else happens to it.
    if (next.uncertain && !next.note?.includes(UNKNOWN)) next.note = next.note ? `${next.note} ${UNKNOWN}` : UNKNOWN;
    await this.save(this.entries.map((other) => (other.id === entry.id ? next : other)));
    return next;
  }

  private async settle(entry: ScheduledPrompt, status: 'failed' | 'missed', note: string, uncertain = false): Promise<void> {
    const next = await this.change(entry, { status, note, ...(uncertain ? { uncertain } : {}) });
    this.options.attention?.(next);
  }

  private async sent(entry: ScheduledPrompt): Promise<void> {
    await this.change(entry, { status: 'submitted', submittedAt: this.now(), uncertain: undefined });
  }

  // --- what the user does -----------------------------------------------------------
  // Each answers with what is wrong, or undefined when it was done.

  async create(sessionID: string, text: string, at: number): Promise<string | undefined> {
    const client = this.hub.client;
    const problem = this.textError(text, at);
    if (problem) return problem;
    if (this.list().filter(isActive).length >= MAX_ACTIVE) return `At most ${MAX_ACTIVE} prompts can be scheduled at once.`;
    if (!client) return 'OpenCode is not connected.';
    try {
      const info = await client.session.get({ sessionID }, within());
      if (!this.hub.owns(info.location?.directory)) return 'This chat belongs to a different workspace folder.';
      await this.save([
        ...this.entries,
        {
          id: randomUUID(),
          sessionID,
          title: info.title || 'Untitled chat',
          directory: info.location!.directory,
          text,
          at,
          status: 'pending',
          updatedAt: this.now(),
        },
      ]);
    } catch (error) {
      return `Could not schedule the prompt: ${errorText(error)}`;
    }
    return undefined;
  }

  private textError(text: string, at: number): string | undefined {
    const slash = parseSlash(text.trim(), this.hub.slash);
    return slash ? `Commands cannot be scheduled: /${slash.entry.name}` : scheduleError(text, at, this.now());
  }

  /** The entry, when it may still be changed. */
  private changeable(id: string): ScheduledPrompt | string {
    const entry = this.find(id);
    if (!entry || !this.hub.owns(entry.directory)) return 'That scheduled prompt no longer exists.';
    if (entry.status === 'sending') return 'That prompt is being sent now.';
    if (entry.status === 'submitted') return 'That prompt has already been sent.';
    return entry;
  }

  async edit(id: string, text: string, at: number): Promise<string | undefined> {
    const entry = this.changeable(id);
    if (typeof entry === 'string') return entry;
    if (entry.uncertain) return 'This prompt may already have arrived. Check the conversation, then dismiss it or retry.';
    const problem = this.textError(text, at);
    if (problem) return problem;
    await this.change(entry, { text, at, status: 'pending', messageID: undefined });
    return undefined;
  }

  /** Also what "Retry now" does. A busy chat is still waited for. */
  async sendNow(id: string): Promise<string | undefined> {
    const entry = this.changeable(id);
    if (typeof entry === 'string') return entry;
    if (this.hub.isEditing(id)) return 'That scheduled prompt is currently being edited in another view.';
    if (!this.hub.client || !this.hub.catalogFresh) return 'OpenCode is not ready, so nothing was sent.';
    await this.change(entry, { at: this.now(), status: 'pending' });
    await this.tick();
    return undefined;
  }

  async cancel(id: string): Promise<string | undefined> {
    const entry = this.changeable(id);
    if (typeof entry === 'string') return entry;
    await this.change(entry, { status: 'cancelled' });
    return undefined;
  }

  async restore(id: string): Promise<string | undefined> {
    const entry = this.changeable(id);
    if (typeof entry === 'string') return entry;
    if (entry.status !== 'cancelled') return undefined;
    if (entry.uncertain) await this.change(entry, { status: 'failed', note: UNKNOWN });
    else if (entry.at > this.now()) await this.change(entry, { status: 'pending' });
    else await this.change(entry, { status: 'missed', note: 'Its time had passed when it was restored.' });
    return undefined;
  }

  async dismiss(id: string): Promise<string | undefined> {
    const entry = this.find(id);
    if (!entry || !this.hub.owns(entry.directory)) return undefined;
    if (entry.status !== 'submitted' && entry.status !== 'cancelled' && entry.status !== 'missed' && entry.status !== 'failed') {
      return 'Cancel it first.';
    }
    await this.save(this.entries.filter((other) => other !== entry));
    return undefined;
  }

  // --- delivery ---------------------------------------------------------------------

  /** Sends what is due. One pass runs at a time; a call during it asks for another. */
  tick(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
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
    })();
    return this.running;
  }

  private async pass(): Promise<void> {
    if (this.disposed) return;
    const now = this.now();
    const client = this.hub.catalogFresh ? this.hub.client : undefined;
    const away = now - this.alive > GRACE_MS;
    if (client) this.alive = now;
    for (const { id } of this.list()) {
      const entry = this.find(id);
      if (!entry) continue;
      const late = now - entry.at > GRACE_MS;
      // Time away shows on this pass only, so a waiting prompt that lapsed during it is settled even while being edited.
      if (entry.status === 'waiting' && late && away) {
        await this.settle(entry, 'missed', MISSED);
        continue;
      }
      // One being edited is left alone, so its old text cannot go out from under the dialog.
      if (this.hub.isEditing(id)) continue;
      if (entry.status === 'pending' && late) {
        await this.settle(entry, 'missed', MISSED);
      } else if ((entry.status === 'pending' || entry.status === 'waiting') && entry.at <= now && client) {
        await this.deliver(client, entry, now, away);
      } else if (entry.status === 'pending' && entry.at <= now && !client && entry.note !== DISCONNECTED_NOTE) {
        await this.change(entry, { note: DISCONNECTED_NOTE });
      } else if (entry.uncertain && (entry.status === 'failed' || entry.status === 'missed') && client && this.looked !== client) {
        if (await this.arrived(client, entry.sessionID, entry.messageID!).catch(() => false)) {
          if (this.find(id) === entry) await this.sent(entry);
        }
      }
    }
    if (client) this.looked = client;
  }

  /** True when OpenCode has the message. Nothing is sent. */
  private async arrived(client: Client, sessionID: string, messageID: string): Promise<boolean> {
    // The inbox first: an item only ever moves from the inbox to the messages, never back.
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

  private busy(sessionID: string, active: object): boolean {
    const hub = this.hub;
    return (
      sessionID in active ||
      hub.active.has(sessionID) ||
      hub.runningAgents(sessionID) > 0 ||
      [...hub.permissions, ...hub.forms].some((request) => hub.belongsTo(request.sessionID, sessionID))
    );
  }

  private async deliver(client: Client, entry: ScheduledPrompt, started: number, away: boolean): Promise<void> {
    const { sessionID } = entry;
    let current = entry;
    /** The user cancelled or changed it while OpenCode was being asked. */
    const changed = () => this.disposed || this.find(entry.id) !== current;
    /** The computer may have slept during this pass, so lateness is read from the clock again. */
    const tooLate = () => {
      const now = this.now();
      return now - entry.at > GRACE_MS && (entry.status === 'pending' || away || now - started > GRACE_MS);
    };
    const elsewhere = 'The conversation was moved to a different workspace folder, so this was not sent. Retry if it comes back, or send it from there.';
    // Where OpenCode said it was, unless a move has been reported since.
    const here = (info: { location?: { directory?: string } }) =>
      this.hub.owns(info.location?.directory) && !this.hub.elsewhere.has(sessionID);
    const reverting = 'A revert is staged for this conversation. Resolve it in OpenCode, then retry.';
    const wait = async (holdNote?: string) => {
      if (tooLate()) return this.settle(entry, 'missed', MISSED);
      if (entry.status !== 'waiting' || entry.note !== holdNote) {
        await this.change(entry, { status: 'waiting', note: holdNote });
      }
    };
    try {
      const info = await client.session.get({ sessionID }, within());
      if (changed()) return;
      if (!here(info)) {
        return this.settle(entry, 'failed', elsewhere);
      }
      if (info.revert) {
        return this.settle(entry, 'failed', reverting);
      }
      const active = (await client.session.active(within())) ?? {};
      if (changed()) return;
      const chat = this.hub.chatFor(sessionID);
      const isBusy = this.busy(sessionID, active);
      if (isBusy || chat?.holdsSends) {
        return wait(!isBusy && chat?.holdsSends ? UNCONFIRMED_WAIT_NOTE : undefined);
      }
      if (entry.messageID && (await this.arrived(client, sessionID, entry.messageID))) {
        return changed() ? undefined : this.sent(entry);
      }

      // What an open tab shows, including a pick not yet used; otherwise what the chat itself carries.
      const selection =
        chat?.selectionFor(sessionID) ??
        resolveSelection({ catalog: this.hub.catalog!, session: { agent: info.agent, model: info.model } });
      const model = selection.model;
      if (!model || selection.unavailableAgent) {
        return this.settle(entry, 'failed', "The conversation's model or agent is not available. Pick another, then retry.");
      }
      const agent = selection.agent?.id;
      if (changed()) return;
      if (!here(info)) return this.settle(entry, 'failed', elsewhere);
      if (agent && agent !== info.agent) await client.session.switchAgent({ sessionID, agent }, within());
      if (!sameRef(model, info.model)) await client.session.switchModel({ sessionID, model }, within());
      if (changed()) return;

      const messageID = entry.messageID ?? newMessageID();
      const key = `${entry.id}.${entry.at}`;
      const holder = await this.claim(key, messageID);
      if (changed()) {
        if (holder === undefined) await this.claim.release(key).catch((error) => this.hub.ui.log(`scheduled claim: ${errorText(error)}`));
        return;
      }
      if (holder !== undefined) {
        // Someone else has this send. It is only ever reported, never repeated.
        const taken = { ...entry, messageID: holder || messageID };
        const found = await this.arrived(client, sessionID, taken.messageID).catch(() => false);
        if (changed()) return;
        if (found) return this.sent(entry);
        const next = await this.change(entry, { status: 'failed', note: UNKNOWN, uncertain: true, messageID: taken.messageID });
        return this.options.attention?.(next);
      }
      const sending = await this.change(entry, { status: 'sending', messageID });
      current = sending;

      // All of that took time, so what allows the send is read again, with nothing awaited between
      // the answer and the send. Giving up releases the claim and keeps the message id for later.
      const release = () =>
        this.claim.release(key).catch((error) => this.hub.ui.log(`scheduled claim: ${errorText(error)}`));
      let latest, running;
      try {
        [latest, running] = await Promise.all([
          client.session.get({ sessionID }, within()),
          client.session.active(within()),
        ]);
      } catch (error) {
        await release();
        current = await this.change(sending, { status: entry.status });
        throw error;
      }
      const refused = !here(latest) ? elsewhere : latest.revert ? reverting : undefined;
      const paused = this.disposed || this.hub.isEditing(entry.id);
      const occupied = this.busy(sessionID, running ?? {}) || !!this.hub.chatFor(sessionID)?.holdsSends;
      if (refused || paused || occupied || tooLate()) {
        await release();
        if (refused) return this.settle(sending, 'failed', refused);
        if (tooLate()) return this.settle(sending, 'missed', MISSED);
        await this.change(sending, { status: paused ? entry.status : 'waiting' });
        return;
      }

      try {
        await client.session.prompt(
          {
            id: messageID,
            sessionID,
            text: sending.text.trim(),
            // Never a steer: should a response have just started, this waits for it to finish.
            delivery: 'queue',
            metadata: { ignition: { requested: formatRef(model), scheduledAt: sending.at } },
          },
          within(PROMPT_TIMEOUT_MS),
        );
      } catch (error) {
        this.hub.ui.log(`scheduled send: ${errorText(error)}`);
        if (isRejection(error)) {
          return this.settle(sending, 'failed', `OpenCode did not accept it: ${errorText(error)}`);
        }
        const found = await this.arrived(client, sessionID, messageID).catch(() => false);
        return found ? this.sent(sending) : this.settle(sending, 'failed', UNKNOWN, true);
      }
      chat?.usedPick(sessionID);
      await this.sent(sending);
    } catch (error) {
      // Nothing was sent. A refusal or a missing chat is final; anything else is tried again.
      this.hub.ui.log(`scheduled prompt not sent yet: ${errorText(error)}`);
      if (isRejection(error) && !changed()) {
        const why = gone(error) ? 'The conversation no longer exists.' : `OpenCode refused it: ${errorText(error)}`;
        await this.settle(current, 'failed', why);
      }
    }
  }
}
