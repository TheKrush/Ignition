// State shared by every chat tab: the connection, model catalog, pending requests,
// running sessions and the session list.
import { readBookmarkStore, removeBookmarkEntry, toggleBookmarkEntry, type BookmarkEntry } from '../core/bookmarks';
import { slashEntries, type SlashEntry } from '../core/slash';
import { classifyProviderError, safeErrorText, type ProviderErrorCategory } from '../core/errors';
import { addRules, covered, readRules, type SessionRule } from '../core/session-allow';
import { unlinked, visible } from '../core/plain';
import { modelLabel, type Catalog, type ModelRef } from '../core/models';
import { isActive } from '../core/schedule';
import type { FormView, PermissionView, SubagentStatus, SubagentView, ViewState } from '../core/protocol';
import { Chat, type Post } from './chat';
import { CongestionRecovery, type RecoveryOptions } from './congestion-recovery';
import type { Client, ServerEvent } from './connection';
import type { Scheduler } from './scheduler';
import { mayHaveArrived, within } from './deadline';
import type { Ui } from './ui';
import { WorkerTroubles } from './workers';
import type { ApprovalDiagnostics, ApprovalReason } from './approval-diagnostics';
import type { StepDiagnostics } from './step-diagnostics';

export interface SessionSummary {
  id: string;
  title: string;
  updated: number;
  busy: boolean;
  waiting: boolean;
  archived?: boolean;
  /** What congestion recovery is set to do for it in this window. */
  recovery?: 'on' | 'active';
}

const PAGE = 100;
/** A bound on paging through history, far beyond any real one. */
const MAX_PAGES = 100;

export interface ArchiveResult {
  done: string[];
  failed: string[];
  /** Left alone because they were in use. */
  skipped: string[];
  stopped?: 'cancelled' | 'disconnected';
}

export const KEY = {
  favorites: 'favorites',
  recent: 'recentModels',
  sessionAllows: 'sessionAllows',
  variants: 'variants',
  lastModel: 'lastModel',
  lastAgent: 'lastAgent',
  bookmarks: 'bookmarks',
};

// A folder OpenCode is still loading answers with nothing, then with only the built-in
// agents and no pinned models. Its plugin list stays empty until loading has finished.
const LOAD_ATTEMPTS = 120;
const LOAD_WAIT_MS = 250;

function folderKey(path: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return path.replace(/\/+$/, '');
  const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '');
  // Both ways: a Kelvin sign and a k have the same lower case, and Windows takes them for two names.
  return `${slashed.toLowerCase()}|${slashed.toUpperCase()}`;
}

/** The same path however it is written. Links and `..` are not followed, which can only answer no. */
export function sameFolder(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return !!a && !!b && folderKey(a, platform) === folderKey(b, platform);
}

export const errorText = safeErrorText;

const RELOADS_AT_ONCE = 4;
const CATALOG_RETRY_MS = 5000;
const UNSETTLED_RETRY_MS = 30_000;
const UNSETTLED_RETRIES = 3;
const DELETE_PENDING_MS = 60_000;

/** Runs `task` over `items`, `size` at a time. */
async function inBatches<T>(items: T[], size: number, task: (item: T) => Promise<void>): Promise<void> {
  for (let start = 0; start < items.length; start += size) {
    await Promise.all(items.slice(start, start + size).map(task));
  }
}

/** What is known of a chat that has moved to another folder. */
export interface ElsewhereActivity {
  running: boolean;
  agents: number;
  /** What it is waiting for an answer to, in words. */
  asking: string[];
}

export type TabActivityState = 'waiting' | 'running' | 'idle';

export function tabActivityState(waiting: boolean, running: boolean): TabActivityState {
  if (waiting) return 'waiting';
  if (running) return 'running';
  return 'idle';
}

export class Hub {
  approvalDiagnostics?: ApprovalDiagnostics;
  stepDiagnostics?: StepDiagnostics;
  /** Diagnostics are strictly observational: even a broken implementation cannot affect replies. */
  diagnostic<T>(observe: () => T): T | undefined {
    try { return observe(); } catch { return undefined; }
  }
  client?: Client;
  catalog?: Catalog;
  /** Set by the scheduler when it is created. */
  scheduler?: Scheduler;
  /** Opt-in single-conversation recovery after confirmed congestion exhausts native retries. */
  readonly recovery: CongestionRecovery;
  private readonly workers = new WorkerTroubles();
  /** Counts what `workers` learned, so that an open list of subagents knows to ask again. */
  workerNews = 0;
  /** Recovery goes on in a chat with no open tab, or has ended there for the reason given. */
  onUnwatchedRecovery?: (sessionID: string, stopped?: string) => void;
  connection: ViewState['connection'];
  permissions: PermissionView[] = [];
  forms: FormView[] = [];
  readonly active = new Set<string>();
  /** Sessions being deleted from here, so their tabs do not report it as a surprise. */
  readonly deleting = new Set<string>();
  readonly parents = new Map<string, string | undefined>();
  /** Chats reported as moved out of this folder on this connection. Only ever a reason not to send. */
  readonly elsewhere = new Set<string>();
  /** Titles of the chats this folder's list has shown, to say which one has left it. */
  private readonly titles = new Map<string, string>();
  private readonly chats = new Set<Chat>();
  private readonly listeners = new Set<() => void>();
  private readonly announced = new Set<string>();
  private requestTimer?: ReturnType<typeof setTimeout>;
  private catalogTimer?: ReturnType<typeof setTimeout>;
  private listTimer?: ReturnType<typeof setTimeout>;
  private catalogLoad = 0;
  /** How many pages of older chats the list has been asked to show. */
  private pages = 1;
  /** Cached pages 2..N so refreshes after Load All only re-fetch page 1. */
  private cachedOlder: any[] = [];
  /** The first page as last read. What a newer chat pushes off it is on no page that is read again. */
  private newest: any[] = [];
  private cachedOlderPages = 1;
  private cachedOlderCursor?: string;
  /** Set when the last load failed, so tabs stop saying "loading". */
  catalogFailed = false;
  /** False from a lost connection until the catalog has been read again, so nothing old is sent on. */
  catalogFresh = false;
  /** OpenCode never reported the folder as loaded, so the list may be incomplete. */
  catalogUnsettled = false;
  private unsettledReads = 0;
  private unsettledTimer?: ReturnType<typeof setTimeout>;
  /** Runs that started or ended while the running set was being read, which the answer may predate. */
  private activity?: Map<string, boolean>;
  private disposed = false;
  connectionGeneration = 0;
  private requestsLoad = 0;
  private readonly placingRequests = new Set<number>();
  private lastPending: PermissionView[] = [];
  /** Bounded ring buffer of sanitized failure diagnostics (never stores prompts, raw bodies, or secrets). */
  private readonly failureLog: {
    at: number;
    category: ProviderErrorCategory;
    status?: number;
    message: string;
    route?: string;
    operation: string;
    connection: Hub['connection']['status'];
  }[] = [];
  /** Permission replies on their way or accepted, so none is sent twice. */
  private readonly answered = new Set<string>();
  /** Those that failed: the user is asked instead of trying again unseen. */
  private readonly unanswerable = new Map<string, 'manual' | 'automatic'>();
  /** The running OpenCode's version, once connected. */
  version: string | undefined;
  /** What typing `/` offers in this folder. */
  slash: SlashEntry[] = slashEntries([], []);

  constructor(
    readonly ui: Ui,
    readonly directory: string | undefined,
    /** Called when a request is waiting in a chat that has no open tab. */
    private readonly onUnattended: (sessionID: string) => void = () => {},
    recoveryOptions: RecoveryOptions = {},
  ) {
    this.connection = { status: directory ? 'connecting' : 'noWorkspace' };
    this.recovery = new CongestionRecovery(this, recoveryOptions);
  }

  createChat(post: Post): Chat {
    const chat = new Chat(this, post);
    this.chats.add(chat);
    return chat;
  }

  /** Whether a view has this scheduled prompt open for editing. A closed view is no longer asked. */
  isEditing(scheduledID: string): boolean {
    return [...this.chats].some((chat) => chat.editingScheduled === scheduledID);
  }

  removeChat(chat: Chat): void {
    const sessionID = chat.sessionID;
    chat.dispose();
    this.chats.delete(chat);
    this.recovery.releaseIfUnwatched(sessionID);
  }

  titleOf(sessionID: string): string | undefined {
    return this.titles.get(sessionID);
  }

  /** Ends what congestion recovery is doing in a chat, whether or not it has an open tab. */
  async cancelRecovery(sessionID: string, turnOff = false): Promise<void> {
    const chat = [...this.chats].find((open) => open.has(sessionID));
    try {
      if (chat && turnOff) await chat.handle({ type: 'setCongestionRecovery', enabled: false });
      else if (chat) await chat.handle({ type: 'cancelCongestionRecovery' });
      else {
        const stopping = this.recovery.stopUnwatched(sessionID);
        if (turnOff) this.recovery.setEnabled(sessionID, false);
        await stopping;
      }
    } catch (error) {
      this.ui.log(`could not stop a recovery continuation: ${errorText(error)}`);
      this.ui.notify('Recovery was stopped, but OpenCode did not confirm that the response stopped. Open the chat to check.');
    }
  }

  /** Fires when the session list needs to be read again. */
  onDidChangeSessions(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  sessionsChanged(): void {
    clearTimeout(this.listTimer);
    this.listTimer = setTimeout(() => this.listeners.forEach((listener) => listener()), 250);
  }

  postAll(): void {
    this.chats.forEach((chat) => chat.postState());
  }

  /** The open tab or side bar showing that chat, if there is one. */
  chatFor(sessionID: string): Chat | undefined {
    return [...this.chats].find((chat) => chat.shows(sessionID));
  }

  location() {
    return { location: { directory: this.directory! } };
  }

  /** True when `directory` is this window's workspace folder. An unknown directory is never owned. */
  owns(directory: unknown): boolean {
    if (typeof directory !== 'string' || !this.directory) return false;
    return sameFolder(directory, this.directory);
  }

  onStatus(status: 'connecting' | 'ready' | 'error', message?: string): void {
    if (status === 'ready') this.ui.log(`connected to OpenCode ${message ?? ''}`);
    else if (message) this.ui.log(`connection ${status}: ${message}`);
    if (status !== 'ready') {
      this.diagnostic(() => this.approvalDiagnostics?.disconnect());
      this.recovery.disconnect();
      this.client = undefined;
      this.connectionGeneration++;
      this.requestsLoad++;
      clearTimeout(this.requestTimer);
      this.catalogFresh = false;
    }
    this.connection = { status, message: status === 'ready' ? undefined : message };
    if (status === 'ready') this.version = message;
    this.postAll();
    this.sessionsChanged();
  }

  async onReady(client: Client): Promise<void> {
    this.client = client;
    this.connectionGeneration++;
    this.parents.clear();
    // What was missed while disconnected may have ended any of it.
    this.workers.clear();
    this.lastPending = [];
    this.requestsLoad++;
    clearTimeout(this.requestTimer);
    this.catalogFresh = false;
    // A chat may have come back while no events were heard, so each one is asked about again.
    this.elsewhere.clear();
    // What failed on the last connection says nothing about this one.
    this.catalogFailed = false;
    this.unsettledReads = 0;
    // Open chats come back without waiting for the folder to finish loading.
    const restore = async () => {
      const activity = (this.activity = new Map<string, boolean>());
      // Chats and pending requests are restored even when what is running cannot be read.
      const active = await client.session.active(within()).catch((error) => {
        this.ui.log(`could not read running chats: ${errorText(error)}`);
        return undefined;
      });
      // A newer connection has taken over; this one's answers are out of date.
      if (client !== this.client) return;
      // Without an answer, only what has been reported since this connection is known.
      this.active.clear();
      this.forgetPages();
      Object.keys(active ?? {}).forEach((id) => this.active.add(id));
      activity.forEach((running, id) => (running ? this.active.add(id) : this.active.delete(id)));
      this.activity = undefined;
      // One `active` answer serves every tab, and only a few tabs load at a time.
      await inBatches([...this.chats], RELOADS_AT_ONCE, async (chat) => {
        if (client !== this.client) return;
        // Events since the read have kept `this.active` current; an old snapshot could undo them.
        await chat.reload(active && Object.fromEntries([...this.active].map((id) => [id, {}])));
      });
      // A subagent that was already running is reported by its own id only, so its chat has to be looked up.
      for (const id of this.active) await this.placeActive(client, id);
      await this.refreshRequests();
    };
    try {
      await Promise.all([restore(), this.loadCatalog()]);
    } catch (error) {
      this.ui.log(`could not load OpenCode data: ${errorText(error)}`);
      this.ui.notify(`Could not load OpenCode data: ${errorText(error)}`);
    }
    this.postAll();
    this.sessionsChanged();
  }

  async loadCatalog(): Promise<void> {
    const load = this.catalogLoad + 1;
    try {
      await this.fetchCatalog();
    } catch (error) {
      // A load that a newer one has replaced says nothing about the present.
      if (load !== this.catalogLoad) return;
      this.catalogFailed = true;
      // What is on screen may no longer be true, so it stops authorising sends until a read succeeds.
      this.catalogFresh = false;
      this.postAll();
      if (this.client) this.reloadCatalogSoon(CATALOG_RETRY_MS);
      throw error;
    }
  }

  /** Commands and skills are extras: failing to list them does not hold up the models. */
  private async fetchSlash(client: Client): Promise<SlashEntry[]> {
    const list = async (read: () => Promise<{ data: unknown[] }>) => {
      try {
        return (await read()).data as { id?: unknown; name?: unknown; description?: unknown }[];
      } catch (error) {
        this.ui.log(`could not list commands or skills: ${errorText(error)}`);
        return [];
      }
    };
    const [commands, skills] = await Promise.all([
      list(() => client.command.list(this.location(), within())),
      list(() => client.skill.list(this.location(), within())),
    ]);
    return slashEntries(commands, skills);
  }

  private async fetchCatalog(): Promise<void> {
    const client = this.client;
    if (!client) return;
    const load = ++this.catalogLoad;
    const fetch = () =>
      Promise.all([
        client.model.list(this.location(), within()),
        client.provider.list(this.location(), within()),
        client.agent.list(this.location(), within()),
        client.model.default(this.location(), within()),
      ]);
    let unsettled = false;
    for (let attempt = 1; attempt <= LOAD_ATTEMPTS; attempt++) {
      // Asked before the catalog, so a "loaded" answer is never older than what is read next.
      const plugins = await client.plugin.list(this.location(), within());
      // A newer load has started, or the connection dropped; either way this one is done.
      if (load !== this.catalogLoad || client !== this.client) return;
      if (plugins.data.length) break;
      if (attempt === LOAD_ATTEMPTS) {
        unsettled = true;
        this.ui.log('OpenCode did not report this folder as loaded; using what it has.');
      } else await new Promise((resolve) => setTimeout(resolve, LOAD_WAIT_MS));
    }
    const response = await fetch();
    const slash = await this.fetchSlash(client);
    if (load !== this.catalogLoad) return;
    this.slash = slash;
    const [models, providers, agents, fallback] = response;
    const providerNames = new Map(providers.data.map((provider: any) => [provider.id, provider.name]));
    this.catalog = {
      models: models.data
        .filter((model: any) => model.enabled)
        .map((model: any) => ({
          providerID: model.providerID,
          providerName: providerNames.get(model.providerID) ?? model.providerID,
          id: model.id,
          modelID: model.modelID,
          name: model.name,
          variants: model.variants.map((variant: any) => variant.id),
        })),
      agents: agents.data.map((agent: any) => ({
        id: agent.id,
        name: agent.name ?? agent.id,
        description: agent.description,
        model: agent.model,
        mode: agent.mode,
        hidden: agent.hidden,
      })),
      serverDefault: fallback.data
        ? ({ providerID: fallback.data.providerID, id: fallback.data.id } as ModelRef)
        : undefined,
    };
    this.catalogFresh = client === this.client;
    this.catalogFailed = false;
    this.catalogUnsettled = unsettled;
    this.unsettledReads = unsettled ? this.unsettledReads + 1 : 0;
    // A folder with no plugins at all never reports as loaded, so this is not tried for ever.
    // On its own timer, so it never pushes back a sooner reload asked for by an event.
    clearTimeout(this.unsettledTimer);
    if (unsettled && this.unsettledReads <= UNSETTLED_RETRIES && !this.disposed) {
      this.unsettledTimer = setTimeout(() => this.reloadCatalogSoon(0), UNSETTLED_RETRY_MS);
    }
    // Replies already on screen are labelled from the catalog.
    this.chats.forEach((chat) => chat.postTranscript());
  }

  // --- sessions ---------------------------------------------------------------------

  /** A chat of this folder, never a subagent's and never another folder's. */
  private listed(session: any): boolean {
    return !session.parentID && this.owns(session.location?.directory);
  }

  private summaries(sessions: any[]): SessionSummary[] {
    for (const session of sessions) this.titles.set(session.id, session.title || 'Untitled chat');
    const waiting = [...this.permissions, ...this.forms].map((request) => request.sessionID);
    return sessions.map((session) => ({
      id: session.id,
      title: session.title || 'Untitled chat',
      updated: session.time.updated,
      busy: this.active.has(session.id) || this.runningAgents(session.id) > 0,
      waiting: waiting.some((id) => this.belongsTo(id, session.id)),
      archived: !!session.time.archived,
      ...(this.recovery.isBusy(session.id)
        ? { recovery: 'active' as const }
        : this.recovery.view(session.id).enabled
          ? { recovery: 'on' as const }
          : {}),
    }));
  }

  /** The loaded pages of chats, plus any of `keep` (pinned or filed) that lie further back. */
  async sessions(keep: readonly string[] = []): Promise<{ rows: SessionSummary[]; more: boolean; gone: string[] }> {
    const client = this.client;
    if (!client) return { rows: [], more: false, gone: [] };
    const { found, cursor } = await this.pageSessions(client, this.pages);
    const have = new Set(found.map((session) => session.id));
    const gone: string[] = [];
    const older = await Promise.all(
      [...new Set(keep)]
        .filter((id) => !have.has(id))
        .slice(0, 5 * PAGE)
        .map((id) =>
          client.session.get({ sessionID: id }, within()).catch((error) => {
            // Any other failure says nothing about whether it still exists.
            if ((error as { _tag?: string })?._tag === 'SessionNotFoundError') gone.push(id);
            return undefined;
          }),
        ),
    );
    const seen = new Set<string>();
    const sessions = [...found, ...older.filter((session) => !!session)]
      .filter((session) => {
        if (!session?.id || seen.has(session.id)) return false;
        seen.add(session.id);
        return this.listed(session);
      });
    return { rows: this.summaries(sessions), more: !!cursor, gone };
  }

  loadOlderSessions(): void {
    this.pages++;
    this.sessionsChanged();
  }

  loadAllSessions(): void {
    this.pages = MAX_PAGES;
    this.sessionsChanged();
  }

  private async pageSessions(client: Client, pages: number): Promise<{ found: any[]; cursor?: string }> {
    const first: any = await client.session.list(
      { directory: this.directory, parentID: null, order: 'desc' as const, limit: PAGE },
      within(),
    );
    const page1: any[] = first.data ?? [];
    const page1Cursor: string | undefined = page1.length === PAGE ? first.cursor?.next : undefined;
    if (pages <= 1 || !page1Cursor) {
      this.forgetPages();
      return { found: page1, cursor: page1Cursor };
    }
    if (this.cachedOlderPages > 1) this.cachedOlder.unshift(...this.newest);
    this.newest = page1;
    // Fetch only pages beyond what is already cached for this connection.
    if (this.cachedOlderPages < pages) {
      let cursor: string | undefined = this.cachedOlderPages > 1 ? this.cachedOlderCursor : page1Cursor;
      const startPage = Math.max(1, this.cachedOlderPages);
      for (let page = startPage; page < pages && cursor; page++) {
        const response: any = await client.session.list(
          { directory: this.directory, parentID: null, order: 'desc' as const, limit: PAGE, cursor },
          within(),
        );
        const batch: any[] = response.data ?? [];
        this.cachedOlder.push(...batch);
        cursor = batch.length === PAGE ? response.cursor?.next : undefined;
        this.cachedOlderPages = page + 1;
        this.cachedOlderCursor = cursor;
        if (!cursor) break;
      }
    }
    const seen = new Set<string>(page1.map((s) => s.id));
    this.cachedOlder = this.cachedOlder.filter((s) => s?.id && !seen.has(s.id) && (seen.add(s.id), true));
    return { found: [...page1, ...this.cachedOlder], cursor: this.cachedOlderCursor };
  }

  private forgetPages(): void {
    this.newest = [];
    this.cachedOlder = [];
    this.cachedOlderPages = 1;
    this.cachedOlderCursor = undefined;
  }

  /** Keeps the pages that are not read again in step with an event. Without a change the chat is dropped. */
  private patchPages(sessionID: string, change?: (session: any) => any): void {
    const patch = (sessions: any[]) =>
      sessions.flatMap((session) => (session?.id !== sessionID ? [session] : change ? [change(session)] : []));
    this.newest = patch(this.newest);
    this.cachedOlder = patch(this.cachedOlder);
  }

  private async pageThrough(client: Client, pages: number): Promise<{ found: any[]; cursor?: string }> {
    const found: any[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < pages; page++) {
      const query = { directory: this.directory, parentID: null, order: 'desc' as const, limit: PAGE };
      const response: any = await client.session.list(cursor ? { ...query, cursor } : query, within());
      found.push(...response.data);
      cursor = response.data.length === PAGE ? response.cursor?.next : undefined;
      if (!cursor) break;
    }
    return { found, cursor };
  }

  /** Every chat of this folder, however far back. Throws rather than returning part of the list. */
  async allSessions(): Promise<SessionSummary[]> {
    const client = this.client;
    if (!client) throw new Error('OpenCode is not connected.');
    const { found } = await this.pageThrough(client, MAX_PAGES);
    // A chat whose subagent runs in the background is in use, though it is idle itself.
    const running = new Set([...this.active, ...Object.keys((await client.session.active(within())) ?? {})]);
    for (const id of running) await this.learnParents(client, id);
    return this.summaries(found.filter((session) => this.listed(session))).map((row) => ({
      ...row,
      busy: row.busy || [...running].some((id) => this.belongsTo(id, row.id)),
    }));
  }

  /** Finds the chat a running session belongs to. Not knowing only leaves that chat's activity incomplete. */
  private async placeActive(client: Client, sessionID: string): Promise<void> {
    if (client !== this.client) return;
    await this.learnParents(client, sessionID).catch((error) => this.ui.log(`could not place a running chat: ${errorText(error)}`));
    if (!this.disposed && client === this.client && (this.permissions.length || this.forms.length)) this.refreshRequestsSoon();
  }

  /** Fills in what a session is a subagent of, up to its chat. */
  private async learnParents(client: Client, sessionID: string): Promise<void> {
    let id: string | undefined = sessionID;
    const connection = this.connectionGeneration;
    for (let depth = 0; id && depth < 10; depth++) {
      if (!this.parents.has(id)) {
        try {
          const info: { id: string; parentID?: string } = await client.session.get({ sessionID: id }, within());
          if (this.disposed || client !== this.client || connection !== this.connectionGeneration) return;
          if (info?.id !== id) { this.ui.log('could not read a chat: session identity mismatch'); return; }
          if (!this.parents.has(id)) this.parents.set(id, info.parentID);
        } catch (error) {
          if ((error as { _tag?: string })?._tag === 'SessionNotFoundError') {
            this.ui.log('could not read a chat: session not found');
            return;
          }
          throw error;
        }
      }
      id = this.parents.get(id);
    }
  }

  private inUse(sessionID: string): boolean {
    const asking = [...this.permissions, ...this.forms];
    return this.active.has(sessionID) || this.recovery.isBusy(sessionID) || this.runningAgents(sessionID) > 0 || asking.some((request) => this.belongsTo(request.sessionID, sessionID));
  }

  /** Archives or restores one at a time, and says which did not go through and why it stopped. */
  async archiveMany(
    ids: readonly string[],
    archived: boolean,
    step: (done: number) => boolean = () => true,
  ): Promise<ArchiveResult> {
    const result: ArchiveResult = { done: [], failed: [], skipped: [] };
    for (const id of ids) {
      if (!this.client) {
        result.stopped = 'disconnected';
        break;
      }
      // `step` answers false once the user cancels; what was done stays done.
      if (!step(result.done.length + result.failed.length + result.skipped.length)) {
        result.stopped = 'cancelled';
        break;
      }
      if (this.elsewhere.has(id) || (archived && this.inUse(id))) {
        result.skipped.push(id);
        continue;
      }
      try {
        await this.client.session.update({ sessionID: id, archived }, within());
        result.done.push(id);
      } catch (error) {
        this.ui.log(`could not ${archived ? 'archive' : 'restore'} a chat: ${errorText(error)}`);
        result.failed.push(id);
      }
    }
    this.sessionsChanged();
    return result;
  }

  /**
   * What a chat that lives in another folder is doing. Only its own requests are read, by session, and
   * they are described rather than kept: answering them is for a window on that folder. What exactly they
   * are about is left out unless this view was showing the chat.
   */
  async activityElsewhere(client: Client, root: string, shown: boolean): Promise<ElsewhereActivity> {
    const active = Object.keys((await client.session.active(within())) ?? {});
    for (const id of active) await this.learnParents(client, id);
    const working = active.filter((id) => this.belongsTo(id, root));
    const found = await Promise.all(
      working.map((sessionID) =>
        Promise.all([client.permission.list({ sessionID }, within()), client.session.form.list({ sessionID }, within())]),
      ),
    );
    // One asked by a subagent that is still in this folder has a card here.
    const here = new Set([...this.permissions, ...this.forms].map((request) => request.id));
    const asking = found.flatMap(([permissions, forms]) => [
      ...permissions
        .filter((request) => !here.has(request.id))
        .map((request) => {
          const about = shown && request.resources?.length ? `: "${visible(request.resources.join(', ').slice(0, 200))}"` : '';
          return `permission for "${visible(String(request.action).slice(0, 60))}"${about}`;
        }),
      ...forms.filter((form) => !here.has(form.id)).map(() => 'a question'),
    ]);
    return { running: active.includes(root), agents: working.filter((id) => id !== root).length, asking };
  }

  /** How many subagents below this chat are running. */
  runningAgents(sessionID: string): number {
    return [...this.active].filter((id) => id !== sessionID && this.belongsTo(id, sessionID)).length;
  }

  /** How many subagents below this chat wait for OpenCode to try their request again. */
  retryingAgents(sessionID: string): number {
    return [...this.active].filter((id) => id !== sessionID && this.workers.get(id)?.retry && this.belongsTo(id, sessionID)).length;
  }

  /** How many distinct subagents below this chat are waiting on a permission or question. */
  waitingAgents(sessionID: string): number {
    const ids = new Set<string>();
    for (const request of [...this.permissions, ...this.forms]) {
      if (request.sessionID !== sessionID && this.belongsTo(request.sessionID, sessionID)) {
        ids.add(request.sessionID);
      }
    }
    return ids.size;
  }

  /** Associated subagent sessions of `sessionID` from OpenCode, ordered by attention > running > recency. */
  async subagents(sessionID: string): Promise<SubagentView[]> {
    if (!this.client) throw new Error('OpenCode is not connected.');
    const client = this.client;
    const connection = this.connectionGeneration;
    const response: any = await client.session.list(
      { directory: this.directory, parentID: sessionID, order: 'desc' as const, limit: 50 },
      within(),
    );
    const listed: any[] = Array.isArray(response?.data) ? response.data : [];
    const byId = new Map<string, any>();
    for (const child of listed) {
      // Who a session works for decides whose allowances answer for it, so it is never assumed.
      if (!child?.id || child.parentID !== sessionID) continue;
      this.cacheParent(client, connection, child.id, sessionID);
      byId.set(child.id, child);
    }

    // Include any active or waiting descendant (e.g. nested subagent) not already in the direct list.
    const extraIds = new Set<string>();
    for (const id of this.active) {
      if (id !== sessionID && !byId.has(id) && this.belongsTo(id, sessionID)) extraIds.add(id);
    }
    for (const req of [...this.permissions, ...this.forms]) {
      if (req.sessionID !== sessionID && !byId.has(req.sessionID) && this.belongsTo(req.sessionID, sessionID)) {
        extraIds.add(req.sessionID);
      }
    }
    for (const id of extraIds) {
      const info = await client.session.get({ sessionID: id }, within()).catch(() => undefined);
      if (info?.id) {
        byId.set(info.id, info);
      } else {
        byId.set(id, { id, parentID: this.parents.get(id) ?? sessionID, title: '' });
      }
    }

    const toNum = (v: unknown): number | undefined => {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string') {
        const parsed = Date.parse(v);
        if (Number.isFinite(parsed)) return parsed;
      }
      return undefined;
    };

    const items: SubagentView[] = [];
    for (const child of byId.values()) {
      const id = String(child.id);
      const hasPerm = this.permissions.some((p) => this.belongsTo(p.sessionID, id));
      const hasForm = this.forms.some((f) => this.belongsTo(f.sessionID, id));
      const waiting: SubagentView['waiting'] =
        hasPerm && hasForm ? 'both' : hasPerm ? 'permission' : hasForm ? 'question' : undefined;
      const running = this.active.has(id) || this.runningAgents(id) > 0;
      const startedAt = toNum(child.time?.busy) ?? toNum(child.time?.created);
      const endedAt = !waiting && !running ? toNum(child.time?.idle) : undefined;
      let status: SubagentStatus = 'unknown';
      if (waiting) status = 'waiting';
      else if (running) status = 'running';
      else if (child.outcome === 'succeeded') status = 'completed';
      else if (child.outcome === 'failed') status = 'failed';
      else if (child.outcome === 'interrupted') status = 'interrupted';
      else if (endedAt !== undefined) status = 'completed';

      const trouble = this.workers.get(id);
      const modelRef =
        child.model?.providerID && child.model?.id
          ? { providerID: String(child.model.providerID), id: String(child.model.id), ...(child.model.variant ? { variant: String(child.model.variant) } : {}) }
          : undefined;
      const model = modelRef ? (this.catalog ? modelLabel(this.catalog, modelRef) : `${modelRef.providerID}/${modelRef.id}`) : undefined;

      items.push({
        id,
        title: typeof child.title === 'string' && child.title.trim() ? child.title.trim() : `Subagent ${id.slice(0, 8)}`,
        ...(typeof child.agent === 'string' && child.agent ? { agent: child.agent } : {}),
        ...(model ? { model } : {}),
        status,
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(waiting ? { waiting } : {}),
        ...(status === 'running' && trouble?.retry ? { retry: trouble.retry } : {}),
        ...(status === 'failed' && trouble?.failure ? { failure: trouble.failure } : {}),
        ...(((status === 'running' && trouble?.retry) || status === 'failed') && trouble?.congested ? { congested: true } : {}),
        parentID: typeof child.parentID === 'string' ? child.parentID : sessionID,
      });
    }

    const rank = (s: SubagentStatus): number => (s === 'waiting' ? 0 : s === 'running' ? 1 : 2);
    items.sort((a, b) => rank(a.status) - rank(b.status) || (b.startedAt ?? 0) - (a.startedAt ?? 0));
    return items;
  }

  /** True when a permission approval or question is waiting on this chat or any of its subagents. */
  waitingFor(sessionID: string): boolean {
    return [...this.permissions, ...this.forms].some((request) => this.belongsTo(request.sessionID, sessionID));
  }

  /** True when this chat or any of its subagents is actively executing. */
  runningFor(sessionID: string): boolean {
    return this.active.has(sessionID) || this.runningAgents(sessionID) > 0;
  }

  async searchSessions(query: string): Promise<SessionSummary[]> {
    if (!this.client) throw new Error('OpenCode is not connected.');
    const search = query.trim();
    const response: any = await this.client.session.list(
      { directory: this.directory, parentID: null, order: 'desc', limit: PAGE, ...(search ? { search } : {}) },
      within(),
    );
    return this.summaries(response.data.filter((session: any) => this.listed(session)));
  }

  async setArchived(id: string, archived: boolean): Promise<void> {
    if (!this.client) {
      this.ui.notify(`Could not ${archived ? 'archive' : 'restore'} the chat: OpenCode is not connected.`);
      return;
    }
    if (!this.stillHere(id)) return;
    try {
      await this.client.session.update({ sessionID: id, archived }, within());
    } catch (error) {
      this.ui.log(`could not ${archived ? 'archive' : 'restore'} a chat: ${errorText(error)}`);
      this.ui.notify(`Could not ${archived ? 'archive' : 'restore'} the chat: ${errorText(error)}`);
    }
    this.sessionsChanged();
  }

  /** The "always allow" rules OpenCode has saved for this folder's project, and no other. */
  async savedPermissions(): Promise<{ id: string; action: string; resource: string }[]> {
    const client = this.client;
    if (!client) throw new Error('OpenCode is not connected.');
    // Without a project id OpenCode would answer for the folder its service was started in.
    const location: any = await client.location.get(this.location(), within());
    const projectID = location?.project?.id;
    if (!projectID) throw new Error('OpenCode did not say which project this folder belongs to.');
    const saved: any[] = await client.permission.saved.list({ projectID }, within());
    return saved
      .filter((rule) => rule.projectID === projectID)
      .map((rule) => ({ id: rule.id, action: String(rule.action), resource: String(rule.resource) }));
  }

  async removeSavedPermission(id: string): Promise<void> {
    if (!this.client) throw new Error('OpenCode is not connected.');
    await this.client.permission.saved.remove({ id }, within());
  }

  sessionRules(): SessionRule[] {
    return readRules(this.ui.get(KEY.sessionAllows));
  }

  /** Allows what `resources` cover for this chat and its subagents, until removed. */
  allowForSession(root: string, action: string, resources: readonly string[]): void {
    if (!this.directory) return;
    this.ui.set(KEY.sessionAllows, addRules(this.sessionRules(), this.directory, root, action, resources));
  }

  async verifiedRoot(client: Client, sessionID: string): Promise<string | undefined> {
    const connection = this.connectionGeneration;
    await this.learnParents(client, sessionID).catch((error) => this.ui.log(`could not read a chat with a pending request: ${errorText(error)}`));
    if (this.disposed || client !== this.client || connection !== this.connectionGeneration) return undefined;
    return this.knownRoot(sessionID);
  }

  canReply(client: Client, connection: number, requestID: string, sessionID: string): boolean {
    return !this.disposed && client === this.client && connection === this.connectionGeneration && !this.elsewhere.has(sessionID) && !this.answered.has(requestID);
  }

  canSaveRoot(client: Client, connection: number, sessionID: string, root: string): boolean {
    return !this.disposed && client === this.client && connection === this.connectionGeneration && !this.elsewhere.has(sessionID) && this.knownRoot(sessionID) === root;
  }

  cacheParent(client: Client, connection: number, id: string, parent: string | undefined): void {
    if (this.disposed || client !== this.client || connection !== this.connectionGeneration || this.parents.has(id)) return;
    this.parents.set(id, parent);
    if (this.permissions.length || this.forms.length) this.refreshRequestsSoon();
  }

  /** A tab is sending its own answer to this request. */
  replying(requestID: string): void {
    this.answered.add(requestID);
  }

  /** The answer did not get through, so the card has to come back. */
  replyFailed({ id: requestID, sessionID }: PermissionView, automatic = false): void {
    if (this.disposed) return;
    this.answered.delete(requestID);
    if (automatic || !this.unanswerable.has(requestID)) this.unanswerable.set(requestID, automatic ? 'automatic' : 'manual');
    // A newer list may have removed the request while its reply was in flight.
    const pending = this.lastPending.find((other) => other.id === requestID && other.sessionID === sessionID);
    if (pending && !this.elsewhere.has(sessionID) && !this.permissions.some((other) => other.id === requestID)) {
      this.permissions.push(pending);
      this.postAll();
      this.sessionsChanged();
    }
    // Chat.answer already refreshes after an operator reply.
    if (automatic) void this.refreshRequests();
  }

  removeSessionRule(remove: SessionRule): void {
    this.ui.set(
      KEY.sessionAllows,
      this.sessionRules().filter(
        (rule) => rule.directory !== remove.directory || rule.sessionID !== remove.sessionID || rule.action !== remove.action || rule.resource !== remove.resource,
      ),
    );
  }

  /** Answers "once" to what a session allowance already covers, and takes it off the list. */
  private answerAllowed(client: Client, reasons?: Map<string, ApprovalReason | undefined>): void {
    const rules = this.sessionRules().filter((rule) => this.owns(rule.directory));
    this.permissions = this.permissions.filter((request, index) => {
      const note = (reason?: ApprovalReason) => {
        if (index < 25 && reasons) this.diagnostic(() => reasons.set(JSON.stringify([request.sessionID, request.id]), reason));
      };
      if (this.answered.has(request.id)) return false;
      if (request.required || !request.save?.length || request.message || this.unanswerable.has(request.id)) {
        if (request.required) note('operator-required');
        else if (!request.save?.length) note('no-saveable-pattern');
        else if (request.message) note('message-present');
        else if (this.unanswerable.get(request.id) === 'automatic') note('auto-reply-failed');
        return true;
      }
      if (!rules.length) {
        if (reasons) this.diagnostic(() => note(this.knownRoot(request.sessionID) ? 'no-matching-allowance' : 'ancestry-unresolved'));
        return true;
      }
      const root = this.knownRoot(request.sessionID);
      if (!root) { note('ancestry-unresolved'); return true; }
      if (!covered(rules, root, request.action, request.resources)) {
        if (reasons) this.diagnostic(() => note(rules.some((rule) => rule.sessionID === root && rule.action === request.action) ? 'resource-uncovered' : 'no-matching-allowance'));
        return true;
      }
      this.answered.add(request.id);
      this.ui.log(`allowed for this session: ${request.action}`);
      const observed = this.diagnostic(() => this.approvalDiagnostics?.attempt(request.sessionID, request.id, 'automatic'));
      client.permission
        .reply({ sessionID: request.sessionID, requestID: request.id, decision: 'once' }, within())
        .then(() => { this.diagnostic(() => observed?.('acknowledged')); })
        .catch((error: unknown) => {
          this.diagnostic(() => observed?.('failed'));
          this.ui.log(`could not answer a permission request: ${errorText(error)}`);
          this.replyFailed(request, true);
        });
      return false;
    });
  }

  async renameSession(id: string, current: string): Promise<void> {
    const title = (await this.ui.input('Rename chat', current))?.trim();
    if (!title || !this.client || !this.stillHere(id)) return;
    await this.client.session.update({ sessionID: id, title }, within());
    this.sessionsChanged();
  }

  async deleteSession(id: string, title: string): Promise<boolean> {
    if (!this.client) return false;
    if (!(await this.ui.confirm(`Delete "${title}"? This cannot be undone.`, 'Delete'))) return false;
    const client = this.client;
    if (!client) {
      this.ui.notify('The chat was not deleted: OpenCode is not connected.');
      return false;
    }
    // This cannot be undone, so where the chat is now is asked and not remembered.
    try {
      const { location } = await client.session.get({ sessionID: id }, within());
      // It may have been reported as moved while that was read.
      if (!this.owns(location?.directory) || this.elsewhere.has(id)) {
        this.ui.notify('This chat is in another folder now, so it was not deleted.');
        this.sessionsChanged();
        return false;
      }
    } catch (error) {
      this.ui.log(`could not check a chat before deleting it: ${errorText(error)}`);
      this.ui.notify(`The chat was not deleted: ${errorText(error)}`);
      this.sessionsChanged();
      return false;
    }
    this.deleting.add(id);
    try {
      await client.session.remove({ sessionID: id }, within());
    } catch (error) {
      this.ui.log(`could not delete a chat: ${errorText(error)}`);
      if (mayHaveArrived(error)) {
        // It may still happen, and would still be this window's doing, for a while.
        setTimeout(() => this.deleting.delete(id), DELETE_PENDING_MS).unref?.();
        this.ui.notify('OpenCode did not answer, so the chat may or may not have been deleted.');
      } else {
        this.deleting.delete(id);
        this.ui.notify(`Could not delete the chat: ${errorText(error)}`);
      }
      this.sessionsChanged();
      return false;
    }
    this.deleting.delete(id);
    this.ui.set(KEY.sessionAllows, this.sessionRules().filter((rule) => rule.sessionID !== id));
    this.dropBookmarks(id);
    this.chats.forEach((chat) => chat.sessionID === id && chat.reset());
    this.sessionsChanged();
    return true;
  }

  /** Local bookmarks for `sessionID` (workspace-scoped; does not sync across profiles or CLI clients). */
  sessionBookmarks(sessionID: string): BookmarkEntry[] {
    return readBookmarkStore(this.ui.get(KEY.bookmarks))[sessionID] ?? [];
  }

  toggleSessionBookmark(sessionID: string, entry: BookmarkEntry): void {
    const store = readBookmarkStore(this.ui.get(KEY.bookmarks));
    const current = store[sessionID] ?? [];
    const { items } = toggleBookmarkEntry(current, entry);
    if (items.length) store[sessionID] = items;
    else delete store[sessionID];
    this.ui.set(KEY.bookmarks, store);
    this.chats.forEach((chat) => chat.sessionID === sessionID && chat.postState());
  }

  removeSessionBookmark(sessionID: string, key: string): void {
    const store = readBookmarkStore(this.ui.get(KEY.bookmarks));
    const current = store[sessionID] ?? [];
    const items = removeBookmarkEntry(current, key);
    if (items.length) store[sessionID] = items;
    else delete store[sessionID];
    this.ui.set(KEY.bookmarks, store);
    this.chats.forEach((chat) => chat.sessionID === sessionID && chat.postState());
  }

  /** A deleted chat keeps no bookmarks, which hold the start of what was said in it. */
  private dropBookmarks(sessionID: string): void {
    const store = readBookmarkStore(this.ui.get(KEY.bookmarks));
    if (!store[sessionID]) return;
    delete store[sessionID];
    this.ui.set(KEY.bookmarks, store);
  }

  // --- permissions and questions ----------------------------------------------------

  /** True when `id` is `root` or a subagent session below it. */
  belongsTo(id: string, root: string): boolean {
    let current: string | undefined = id;
    for (let depth = 0; current && depth < 10; depth++) {
      if (current === root) return true;
      current = this.parents.get(current);
    }
    return false;
  }

  private rootOf(id: string): string {
    let current = id;
    for (let depth = 0; depth < 10 && this.parents.get(current); depth++) current = this.parents.get(current)!;
    return current;
  }

  private knownRoot(id: string): string | undefined {
    const seen = new Set<string>();
    for (let depth = 0; depth < 10; depth++) {
      if (seen.has(id) || !this.parents.has(id)) return undefined;
      seen.add(id);
      const parent = this.parents.get(id);
      if (parent === undefined) return id;
      if (typeof parent !== 'string' || !parent) return undefined;
      id = parent;
    }
    return undefined;
  }

  private refreshRequestsSoon(): void {
    clearTimeout(this.requestTimer);
    this.requestTimer = setTimeout(() => void this.refreshRequests(), 100);
  }

  async refreshRequests(retry = false): Promise<void> {
    const client = this.client;
    if (!client || this.disposed) return;
    clearTimeout(this.requestTimer);
    const load = ++this.requestsLoad;
    const observationStarted = Date.now();
    let listed = false;
    try {
      const [permissions, forms] = await Promise.all([
        client.permission.request.list(this.location(), within()),
        client.form.list(this.location(), within()),
      ]);
      listed = true;
      // A later read or a new connection has the newer answer.
      if (load !== this.requestsLoad || client !== this.client) return;
      const seen = Date.now();
      const previous = new Map(this.lastPending.map((request) => [request.id, request]));
      const nextPermissions: PermissionView[] = permissions.data.map((request: any) => ({
        id: request.id,
        sessionID: request.sessionID,
        firstSeen: previous.get(request.id)?.sessionID === request.sessionID
          ? previous.get(request.id)?.firstSeen ?? seen
          : seen,
        action: request.action,
        resources: request.resources,
        message: request.message,
        save: request.save,
        toolSource: request.source?.type === 'tool',
        // A request a managed policy insists on is always put to the user.
        required: request.metadata?.required === true,
      }));
      const nextForms: FormView[] = forms.data.map((form: any) => ({
        id: form.id,
        sessionID: form.sessionID,
        title: form.title,
        fields: form.fields,
      }));
      this.placingRequests.add(load);
      for (const { sessionID } of [...nextPermissions, ...nextForms]) {
        if (!sessionID?.startsWith('ses')) continue;
        // One chat that cannot be read must not hide every other request.
        await this.learnParents(client, sessionID).catch((error) => this.ui.log(`could not read a chat with a pending request: ${errorText(error)}`));
      }
      if (this.disposed || load !== this.requestsLoad || client !== this.client) return;
      this.lastPending = nextPermissions;
      this.permissions = nextPermissions;
      this.forms = nextForms;
      this.dropMoved();
      const reasons = this.diagnostic(() => this.approvalDiagnostics?.enabled ? new Map<string, ApprovalReason | undefined>() : undefined);
      // First, so that nobody is called over for a request that is about to be answered for them.
      this.answerAllowed(client, reasons);
      for (const request of [...this.permissions, ...this.forms]) {
        if (this.announced.has(request.id)) continue;
        this.announced.add(request.id);
        const root = this.rootOf(request.sessionID);
        if (![...this.chats].some((chat) => chat.shows(root))) this.onUnattended(root);
      }
      this.chats.forEach((chat) => chat.refreshElsewhere());
      this.postAll();
      this.sessionsChanged();
      this.diagnostic(() => this.approvalDiagnostics?.queueList(permissions.data, observationStarted, (sessionID) => !!this.parents.get(sessionID), (request) => reasons?.get(JSON.stringify([request.sessionID, request.id]))));
    } catch (error) {
      this.ui.log(`could not read pending requests: ${errorText(error)}`);
      if (!listed && !retry && !this.disposed && load === this.requestsLoad && client === this.client) {
        clearTimeout(this.requestTimer);
        this.requestTimer = setTimeout(() => {
          if (!this.disposed && load === this.requestsLoad && client === this.client) void this.refreshRequests(true);
        }, 100);
      }
    } finally {
      this.placingRequests.delete(load);
    }
  }

  // --- events -----------------------------------------------------------------------

  onEvent(event: ServerEvent): void {
    const { type } = event;
    const data = event.data ?? {};
    // OpenCode unloaded a folder. Ours is read again, which also waits for it to load.
    if (type === 'location.shutdown') {
      if (!event.location || this.owns(event.location.directory)) this.reloadCatalogSoon();
      return;
    }
    if (type.startsWith('permission.') || type.startsWith('form.')) {
      this.requestsLoad++;
      if (type === 'permission.asked' && this.owns(event.location?.directory)) {
        this.diagnostic(() => this.approvalDiagnostics?.observe(data, 'event', !!this.parents.get(data.sessionID)));
      } else if (type === 'permission.replied' && (this.owns(event.location?.directory) || this.diagnostic(() => this.approvalDiagnostics?.has(data.sessionID, data.requestID)))) {
        this.diagnostic(() => this.approvalDiagnostics?.reply(data.sessionID, data.requestID, data.reply));
      }
      this.refreshRequestsSoon();
      return;
    }
    if (/^(model|agent|provider|catalog|config|integration|credential|command|skill)\./.test(type)) {
      this.reloadCatalogSoon();
      return;
    }
    if (type === 'session.archived' || type === 'session.unarchived') {
      const archivedAt = type === 'session.archived' ? Date.now() : undefined;
      this.patchPages(data.sessionID, (s) => ({ ...s, time: { ...s.time, archived: archivedAt } }));
      this.sessionsChanged();
    }
    if (type === 'session.renamed') {
      this.patchPages(data.sessionID, (s) => ({ ...s, title: data.title }));
    }
    if (type === 'session.deleted') {
      this.patchPages(data.sessionID);
      this.dropBookmarks(data.sessionID);
    }
    // Where it lives now is only known by asking.
    if (type === 'session.moved') {
      this.requestsLoad++;
      this.forgetPages();
      this.noteMove(data);
      // What it is waiting for is listed by folder, so it leaves or joins this one's list with it.
      this.refreshRequestsSoon();
    }
    if (type === 'session.created') {
      this.parents.set(data.sessionID, data.parentID);
      if (this.permissions.length || this.forms.length || this.placingRequests.size) {
        this.requestsLoad++;
        this.refreshRequestsSoon();
      }
      this.sessionsChanged();
    } else if (type === 'session.execution.started') {
      this.active.add(data.sessionID);
      this.activity?.set(data.sessionID, true);
      this.sessionsChanged();
      // One created before this connection and started again now.
      if (this.client && !this.parents.has(data.sessionID)) {
        void this.placeActive(this.client, data.sessionID).then(() => {
          if (this.disposed || !this.parents.get(data.sessionID)) return;
          this.postAll();
          this.sessionsChanged();
        });
      }
    } else if (/^session\.(execution\.(succeeded|failed|interrupted)|deleted)$/.test(type)) {
      this.active.delete(data.sessionID);
      this.activity?.set(data.sessionID, false);
      this.sessionsChanged();
      // Stopping a run drops what it was asking without any permission or form event.
      if (this.permissions.length || this.forms.length) this.refreshRequestsSoon();
    } else if (type === 'session.renamed' || type === 'session.moved') {
      // A chat that moved to another folder no longer belongs in this list.
      this.sessionsChanged();
    }
    this.chats.forEach((chat) => chat.sessionID === data.sessionID && chat.onEvent(type, data));
    this.recovery.observe(type, data, event.durable?.seq);
    this.diagnostic(() => this.stepDiagnostics?.observe(type, data));
    if (type === 'session.execution.succeeded') this.scheduler?.completedTurn(data.sessionID);
    const news = this.workers.observe(type, data);
    if (news) this.workerNews++;
    // A subagent starting, waiting to try again or finishing changes what its chat shows.
    if ((news || type.startsWith('session.execution.')) && this.parents.get(data.sessionID)) {
      this.chats.forEach((chat) => {
        if (!chat.sessionID || !this.belongsTo(data.sessionID, chat.sessionID)) return;
        chat.postState();
        chat.refreshElsewhere();
      });
    }
  }

  /** What a chat asks for once it has moved is not for this folder to answer, even while an old list still has it. */
  private dropMoved(): void {
    const here = (request: { sessionID: string }) => !this.elsewhere.has(request.sessionID);
    this.permissions = this.permissions.filter(here);
    this.forms = this.forms.filter(here);
  }

  /** False, with a word to the user, for a chat that moved after the list or the question about it was shown. */
  private stillHere(id: string): boolean {
    if (!this.elsewhere.has(id)) return true;
    this.ui.notify('This chat has moved to another folder, so nothing was changed.');
    this.sessionsChanged();
    return false;
  }

  /** A chat of this folder's list that leaves it says where it went. One open in a tab says so there. */
  private noteMove(data: { sessionID: string; location?: { directory?: unknown } }): void {
    const { sessionID } = data;
    const directory = data.location?.directory;
    if (typeof directory !== 'string') return;
    if (this.owns(directory)) return void this.elsewhere.delete(sessionID);
    const again = this.elsewhere.has(sessionID);
    this.elsewhere.add(sessionID);
    this.dropMoved();
    const title = this.titles.get(sessionID);
    this.titles.delete(sessionID);
    if ([...this.chats].some((chat) => chat.sessionID === sessionID)) return;
    // Said once: a chat can go on moving from folder to folder.
    if (again) return;
    const root = this.rootOf(sessionID);
    if (root !== sessionID && [...this.chats].some((chat) => chat.shows(root))) {
      this.ui.log(`subagent ${sessionID} moved out of this folder`);
      this.ui.notify(`A subagent of this chat was moved to ${unlinked(directory)}. If the chat seems stuck, open that folder: what the subagent asks for can only be answered there.`);
      return;
    }
    const scheduled = this.scheduler?.forSession(sessionID).filter(isActive).length ?? 0;
    if (title === undefined && !scheduled) return;
    this.ui.log(`chat ${sessionID} moved out of this folder (not open here; scheduled: ${scheduled})`);
    this.ui.notify(
      `"${unlinked(title ?? 'A chat')}" was moved to ${unlinked(directory)}. Nothing was deleted: open that folder to continue it.${
        scheduled ? ' Its scheduled prompts are kept here and will not be sent while it is there.' : ''
      }`,
    );
  }

  private reloadCatalogSoon(delay = 500): void {
    clearTimeout(this.catalogTimer);
    if (this.disposed) return;
    this.catalogTimer = setTimeout(() => {
      void this.loadCatalog()
        .then(() => this.postAll())
        .catch((error) => this.ui.log(`could not reload models: ${errorText(error)}`));
    }, delay);
  }

  serverActivitySummary(now = Date.now()): {
    connectionStatus: Hub['connection']['status'];
    activeSessions: number;
    pendingRequests: number;
    queuedMessages: number;
    imminentSchedules: number;
    recovering: number;
  } {
    // The same chat can be open in more than one place.
    const queued = new Map<string | undefined, number>();
    for (const chat of this.chats) if (chat.sessionID) queued.set(chat.sessionID, chat.state().queued.length);
    const queuedMessages = [...queued.values()].reduce((sum, count) => sum + count, 0);
    const imminentSchedules =
      this.scheduler
        ?.list()
        .filter((entry) => (entry.status === 'pending' || entry.status === 'waiting' || entry.status === 'sending') && entry.at - now <= 5 * 60_000)
        .length ?? 0;
    return {
      connectionStatus: this.connection.status,
      activeSessions: this.active.size,
      pendingRequests: this.permissions.length + this.forms.length,
      queuedMessages,
      imminentSchedules,
      recovering: this.recovery.pending(),
    };
  }

  recordFailure(operation: string, error: unknown, route?: string): void {
    const info = classifyProviderError(error);
    const now = Date.now();
    const prev = this.failureLog[this.failureLog.length - 1];
    if (prev && now - prev.at < 2000 && prev.operation === operation && prev.category === info.category && prev.message === info.message) {
      return;
    }
    const entry = {
      at: now,
      category: info.category,
      ...(info.status !== undefined ? { status: info.status } : {}),
      message: info.message,
      ...(route ? { route } : {}),
      operation,
      connection: this.connection.status,
    };
    this.failureLog.push(entry);
    if (this.failureLog.length > 10) this.failureLog.shift();
    const statusText = entry.status !== undefined ? ` (HTTP ${entry.status})` : '';
    const routeText = entry.route ? ` | route: ${entry.route}` : '';
    this.ui.log(`[${new Date(now).toISOString()}] [${operation}] ${info.label}${statusText}${routeText} | ${info.message}`);
  }

  /** Safe to share: no prompts, replies, paths, addresses or credentials. What a provider said can hold any of those, so it stays in the log. */
  diagnostics(): string {
    const base = [
      `connection: ${this.connection.status}`,
      `models: ${this.catalog?.models.length ?? 0}, agents: ${this.catalog?.agents.length ?? 0}`,
      `open chats: ${this.chats.size}, running sessions: ${this.active.size}`,
      `pending permissions: ${this.permissions.length}, questions: ${this.forms.length}`,
      `moves to another folder seen: ${this.elsewhere.size}`,
    ];
    if (this.failureLog.length) {
      base.push('recent failures (what was said is in the Ignition log):');
      for (const f of this.failureLog.slice(-5)) {
        const statusPart = f.status !== undefined ? ` HTTP ${f.status}` : '';
        const routePart = f.route ? ` route=${f.route}` : '';
        base.push(`  - ${new Date(f.at).toISOString()} [${f.operation}] ${f.category}${statusPart}${routePart}`);
      }
    }
    return base.join('\n');
  }

  dispose(): void {
    this.disposed = true;
    this.recovery.dispose();
    clearTimeout(this.unsettledTimer);
    clearTimeout(this.requestTimer);
    clearTimeout(this.catalogTimer);
    clearTimeout(this.listTimer);
    this.chats.forEach((chat) => chat.dispose());
    this.listeners.clear();
  }
}
