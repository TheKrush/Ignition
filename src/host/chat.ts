// One chat tab: its session, transcript, model selection and sending.
import { makeBookmarkPreview } from '../core/bookmarks';
import { versionNote } from '../core/compatibility';
import { formatOpenCodeFailure } from '../core/errors';
import { isActive } from '../core/schedule';
import { visible } from '../core/plain';
import { parseSlash } from '../core/slash';
import {
  cleanRef,
  pickerSections,
  type PickerSection,
  describeSource,
  findModel,
  formatRef,
  modelDetail,
  modelKey,
  modelLabel,
  resolveSelection,
  sameRef,
  selectableAgents,
  type Catalog,
  type ModelRef,
  type Selection,
} from '../core/models';
import {
  MAX_ATTACHMENT_TOTAL,
  MAX_ATTACHMENTS,
  type BlockedView,
  type SubagentView,
  type HostMessage,
  type ItemView,
  type ViewState,
  type WebviewMessage,
  type Delivery,
} from '../core/protocol';
import { isCommandNotFound, isMessageNotFound, isRejection, newMessageID, newSessionID } from '../core/submission';
import { attachmentView, dataParts, draftView, previewable, previewUrls, readable } from '../core/attachments';
import { appended, Transcript, userItem, type Item } from '../core/transcript';
import { answerError } from '../core/form';
import { PROMPT_TIMEOUT_MS, READ_TIMEOUT_MS, mayHaveArrived, within } from './deadline';
import { errorText, KEY, sameFolder, type ElsewhereActivity, type Hub } from './hub';
import { changesSnapshot, readInsights, summarizeChanges, type DiffRange, type Insights } from './insights';
import type { ChangesSnapshot } from '../core/changes-protocol';
import type { Attachment, PickItem } from './ui';
import { plain } from './ui';
import { parseMessage } from './validate';
import { redelegationDraft } from './workers';

/** Attachments as a prompt carries them: files by address, skills by id. */
function promptParts(attachments: readonly Attachment[]) {
  const skills = attachments.flatMap((entry) => (entry.skill ? [{ id: entry.skill }] : []));
  return {
    files: attachments.filter((entry) => !entry.skill).map(({ name, uri }) => ({ name, uri })),
    ...(skills.length ? { skills } : {}),
  };
}

const PAGE = 100;
/** How far back a copy looks for the start of a response. */
const COPY_PAGES = 20;
/** OpenCode answers a prompt once the message is queued; a first one may wait for the folder to load. */
const FLUSH_MS = 50;
/** Events that change the context reading or the diff arrive in bursts, and each reading asks OpenCode several things. */
const INSIGHTS_WAIT_MS = 500;

export type Post = (message: HostMessage) => void;

/** One message on its way to OpenCode, kept until it is known to have arrived or not. */
interface Submission {
  sessionID: string;
  messageID: string;
  /** Exactly what was typed, to give back if it does not arrive. */
  draft: string;
  text: string;
  attachments: Attachment[];
  requested: string;
  agent?: string;
  queue: boolean;
  /** How a follow-up joins the running response. */
  delivery: Delivery;
  state: 'sending' | 'unknown' | 'checking' | 'absent';
  /** The tab moved on to another chat while this was still being sent. */
  abandoned?: boolean;
}

/** Tools that edit files, and those with which a command could. */
const CHANGES_FILES = /^(edit|write|apply_patch|patch|delete|shell|bash|execute|subagent)$/i;

/** Marks an agent row in the model picker. A model key starts with a provider id, which holds no NUL. */
const AGENT_PICK = '\u0000agent:';

interface SessionState {
  id: string;
  title?: string;
  agent?: string;
  model?: ModelRef;
  /** What the whole chat has cost, as OpenCode totals it. */
  cost?: number;
}

/**
 * A chat of this view that lives in another folder. It is kept apart from `Chat.session`, which everything
 * that sends to or changes a chat goes through, so none of that can reach it.
 */
interface ElsewhereChat {
  session: SessionState;
  directory?: string;
  /** It was open here when it moved, so what is on screen is its conversation up to then. */
  shown: boolean;
  /** Older messages of it were not loaded here. */
  partial: boolean;
  /** Unset while OpenCode cannot say. */
  activity?: ElsewhereActivity;
}

const ELSEWHERE_WAIT_MS = 200;

/** When OpenCode last recorded something happening in a chat. */
function activityAt(info: unknown): number | undefined {
  const time = (info as { time?: { idle?: unknown; updated?: unknown } }).time;
  const at = [time?.idle, time?.updated].find((value) => typeof value === 'number') ?? Date.parse(String(time?.idle ?? time?.updated ?? ''));
  return Number.isFinite(at) ? (at as number) : undefined;
}

export class Chat {
  private session?: SessionState;
  /** A session to open as soon as OpenCode is connected. */
  private pendingID?: string;
  private readonly transcript = new Transcript();
  private busy = false;
  /** Set when OpenCode could not be asked whether a response is running. */
  private runUnknown = false;
  /** Counts run events, so an older answer about what is running is not believed over them. */
  private runEvents = 0;
  private sending = false;
  private compacting = false;

  /** A message is still on its way, so its text could yet have to be given back. */
  get inFlight(): boolean {
    return this.sending;
  }
  private pickedAgent?: string;
  private pickedModel?: ModelRef;
  /** What new-chat choices start from. Fixed per tab, so another tab's picks never move this one. */
  private seedAgent?: string;
  private seedModel?: ModelRef;
  /** What OpenCode reports the running step uses, and what Ignition submitted for it. */
  private running?: { agent?: string; model?: ModelRef };
  private submitted?: { agent?: string; model?: ModelRef };
  /** Set when the chat changed elsewhere while a pick is pending. */
  private changedElsewhere?: string;
  /** A revert staged in another OpenCode client; sending would make it final. */
  private revert?: unknown;
  /** Counts revert events, so an older read cannot clear what an event just reported. */
  private revertEvents = 0;
  /** Counts changes of agent or model, so an older read never overwrites a newer one. */
  private selectionEvents = 0;
  /** The chat this tab belongs to when it could not be opened, so it is never silently replaced. */
  private failedID?: string;
  private problem?: BlockedView;
  private elsewhere?: ElsewhereChat;
  private elsewhereReads = 0;
  private elsewhereTimer?: ReturnType<typeof setTimeout>;
  private queued = new Map<string, { text: string; payload: any; delivery?: 'steer' | 'queue' }>();
  /** A message OpenCode may or may not have received. Nothing else is sent until this is settled. */
  private unconfirmed?: Submission;
  /** Reused if creating the chat has to be tried again, so a lost answer cannot create two. */
  private nextSessionID?: string;
  private attachments: Attachment[] = [];
  private earlier?: string;
  private dirty = new Set<string>();
  /** Items as last sent to the webview, to send only what was added. */
  private readonly sentItems = new Map<string, Item>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private nextAttachment = 0;
  /** Messages whose pictures are being read. One is read at a time, and each only once at a time. */
  private readonly previewing = new Set<string>();
  private previews: Promise<void> = Promise.resolve();
  /** Bumped whenever another session is loaded, so slow loads for the old one are dropped. */
  private generation = 0;
  /** Bumped when this tab stops being bound to its chat (new chat, blocked chat), so a send in flight stops. */
  private epoch = 0;
  private disposed = false;
  /** Bumped by every send and live event, so a slow reload cannot undo something newer. */
  private revision = 0;
  onTitle: (title: string | undefined) => void = () => {};
  /** Told the id of a chat once OpenCode has created it. */
  onCreated?: (sessionID: string) => void;
  /** Called when the user selects another chat from the header picker. */
  onOpenChat?: (sessionID: string) => Promise<void>;
  /** Called when the user requests the dedicated session changes editor. */
  onShowChanges?: (snapshot: ChangesSnapshot, range: DiffRange) => void;
  /** Called when the active session's change summary or title updates. */
  onChangesUpdated?: (snapshot: ChangesSnapshot, range: DiffRange) => void;
  /** Kept with the chat it was read for, so another chat never shows it. */
  private insights?: Insights & { sessionID: string };
  private subagentCount?: { sessionID: string; count: number; failed: number; done: boolean };
  /** Failures before this are old news: when this view was made, or its list of subagents last shown. */
  private readonly agentsSeenAt = new Map<string, number>();
  private readonly madeAt = Date.now();
  private subagentReads = 0;
  private lastAgentsRunning?: { sessionID: string; count: number };
  private lastPulse = 0;
  private insightReads = 0;
  private insightTimer?: ReturnType<typeof setTimeout>;
  /** Readings still on their way, so a slow one is not joined by more of the same. */
  private insightsReading = 0;
  private lastActivityAt?: number;
  private retry?: ViewState['retry'];
  private continuingAfterRestart = false;
  /** Set by `stop()`, so that only this tab's own stop, once confirmed, lets the queue carry on. */
  private continueQueueOf?: string;

  constructor(
    private readonly hub: Hub,
    private readonly post: Post,
  ) {
    this.seed();
  }

  private seed(): void {
    this.seedAgent = this.hub.ui.get<string>(KEY.lastAgent);
    this.seedModel = this.hub.ui.get<ModelRef>(KEY.lastModel);
  }

  get sessionID(): string | undefined {
    return this.session?.id ?? this.pendingID ?? this.elsewhere?.session.id ?? this.failedID;
  }

  /** The chat on screen, whether or not this view may still use it. Only for showing and for what is kept here. */
  private get shownSession(): SessionState | undefined {
    return this.session ?? this.elsewhere?.session;
  }

  /** A chat that moved away is waiting for an answer that has to be given where it is now. */
  get waitingElsewhere(): boolean {
    return !!this.elsewhere?.activity?.asking.length;
  }

  /** True when this tab can show that chat's requests. A blocked tab cannot. */
  shows(id: string): boolean {
    return (this.session?.id ?? this.pendingID) === id;
  }

  /** Like `shows`, once the chat has been read: until then this view can do nothing for it. */
  has(id: string): boolean {
    return this.session?.id === id;
  }

  get title(): string | undefined {
    return this.shownSession?.title;
  }

  private diffRange(): DiffRange {
    const items = this.transcript.list();
    let first: string | undefined;
    let last: string | undefined;
    let ranFileTools = false;
    for (const item of items) {
      if (item.kind === 'user') {
        if (!first) first = item.id;
        last = item.id;
      } else if (item.kind === 'assistant') {
        for (const part of item.parts) {
          if (part.type === 'tool' && part.status === 'completed' && CHANGES_FILES.test(part.name)) {
            ranFileTools = true;
          }
        }
      }
    }
    return {
      ...(first ? { from: first } : {}),
      ...(last ? { to: last } : {}),
      ...(this.earlier ? { partial: true } : {}),
      ...(this.hub.directory ? { directory: this.hub.directory } : {}),
      ...(ranFileTools ? { ranFileTools: true } : {}),
    };
  }

  changesSnapshot(loading = false): ChangesSnapshot {
    const sessionID = this.shownSession?.id ?? this.pendingID ?? '';
    const insights = sessionID && this.insights?.sessionID === sessionID ? this.insights : undefined;
    return changesSnapshot({ id: sessionID, title: this.title }, insights, loading);
  }

  async refreshChanges(): Promise<void> {
    if (!this.hub.client || !this.session) return;
    await this.refreshInsights(this.hub.client, this.session.id);
  }

  // --- state ------------------------------------------------------------------------

  selection(): Selection | undefined {
    if (!this.hub.catalog) return undefined;
    return resolveSelection({
      catalog: this.hub.catalog,
      session: this.shownSession,
      pickedAgent: this.pickedAgent,
      pickedModel: this.pickedModel,
      lastAgent: this.seedAgent,
      lastModel: this.seedModel,
    });
  }

  private blocked(): BlockedView | undefined {
    if (this.problem) return this.problem;
    if (this.elsewhere) return this.elsewhereView(this.elsewhere);
    if (!this.revert) return this.unconfirmedView();
    return {
      kind: 'revert',
      message:
        'A revert is staged for this chat in another OpenCode client. Sending a message from here would make it final and permanently discard the reverted messages. Resolve the revert in OpenCode first, then refresh this chat.',
      actions: ['refresh', 'newChat'],
    };
  }

  private elsewhereView({ session, directory, shown, partial, activity }: ElsewhereChat): BlockedView {
    const known = this.hub.client ? activity : undefined;
    const queued = this.queued.size;
    const scheduled = this.hub.scheduler?.forSession(session.id).filter(isActive).length ?? 0;
    const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
    const details = [
      !known
        ? 'Whether it is running there is not known right now.'
        : known.asking.length
          ? `It is waiting there for an answer: ${known.asking.slice(0, 3).join('; ')}${known.asking.length > 3 ? `; and ${known.asking.length - 3} more` : ''}.`
          : known.running
            ? 'It is still running there.'
            : known.agents
              ? `It is idle, but ${count(known.agents, 'subagent')} of it ${known.agents === 1 ? 'is' : 'are'} still running.`
              : 'It is not running now.',
      ...(queued
        ? [`${count(queued, 'queued message')} went with it. OpenCode can run ${queued === 1 ? 'it' : 'them'} in that folder. To prevent that, take ${queued === 1 ? 'it' : 'them'} back below.`]
        : []),
      ...(scheduled ? [`${count(scheduled, 'scheduled prompt')} will not be sent while the chat is there.`] : []),
    ];
    const where = directory ? visible(directory) : 'another folder';
    return {
      kind: shown ? 'moved' : 'foreign',
      message: shown
        ? `This chat was moved to ${where}. Nothing was deleted. Below is ${partial ? 'the part of the conversation that was loaded here' : 'the conversation'} up to the move; it continues in that folder.`
        : `This chat is in ${where}, not in this window's folder, so its conversation is not shown here. Nothing was deleted.`,
      details,
      actions: [...(directory ? (['openFolder'] as const) : []), ...(shown && known?.running ? (['stop'] as const) : []), 'refresh', 'newChat'],
    };
  }

  private unconfirmedView(): BlockedView | undefined {
    const pending = this.unconfirmed;
    if (!pending || pending.state === 'sending') return undefined;
    const preview = pending.text.length > 80 ? `${pending.text.slice(0, 80)}...` : pending.text;
    const quoted = preview ? ` ("${preview}")` : '';
    if (pending.state === 'checking') {
      return { kind: 'unconfirmed', message: `Checking whether your message${quoted} arrived...`, actions: [] };
    }
    return pending.state === 'absent'
      ? {
          kind: 'unconfirmed',
          message: `OpenCode has no record of your message${quoted}.`,
          actions: ['resend', 'discard'],
        }
      : {
          kind: 'unconfirmed',
          message: `It is not known whether OpenCode received your message${quoted}. Check before sending anything else. Putting it back does not withdraw a message that did arrive.`,
          actions: ['check', 'discard'],
        };
  }

  state(): ViewState {
    const selection = this.selection();
    // While a response runs, the chips show what is running and cannot be changed.
    const ref = this.busy ? (this.running?.model ?? this.session?.model ?? selection?.model) : selection?.model;
    const shown = this.shownSession;
    const warnings: string[] =
      this.hub.catalogFailed && !this.hub.catalog
        ? ['Could not load models. Run "Ignition: Reconnect".']
        : [...(selection?.warnings ?? [])];
    if (this.runUnknown && !this.busy) {
      warnings.push('Could not tell whether a response is running in this chat. It is checked again before sending.');
    }
    if (this.hub.catalogFailed && this.hub.catalog) {
      warnings.push('Could not refresh the model list, so what is shown may be out of date.');
    } else if (this.hub.catalogUnsettled) {
      warnings.push('OpenCode had not finished loading this folder. Check the model before sending.');
    }
    if (this.changedElsewhere) warnings.push(this.changedElsewhere);
    if (this.busy && this.running?.model && this.submitted?.model && !sameRef(this.running.model, this.submitted.model)) {
      warnings.push(
        `Running on ${modelLabel(this.hub.catalog, this.running.model)}, but ${modelLabel(this.hub.catalog, this.submitted.model)} was submitted.`,
      );
    }
    const catalog = this.hub.catalog;
    const id = shown?.id;
    const insights = id && this.insights?.sessionID === id ? this.insights : undefined;
    const usage = insights?.context;
    return {
      ...(usage
        ? {
            context: {
              measured: usage.measured,
              limit: usage.limit,
              ...(usage.trigger ? { trigger: usage.trigger } : {}),
              ...(usage.cost ? { cost: usage.cost } : {}),
              ...(usage.compacted ? { compacted: true } : {}),
              ...(usage.stale ? { stale: true } : {}),
              ...(usage.unavailable ? { unavailable: true } : {}),
              ...(usage.cache ? { cache: usage.cache } : {}),
              ...(catalog && ref && usage.model && (usage.model.id !== ref.id || usage.model.providerID !== ref.providerID)
                ? { measuredWith: modelLabel(catalog, usage.model) }
                : {}),
            },
          }
        : {}),
      ...(insights?.files.length ? { changedFiles: insights.files.length } : {}),
      ...(insights?.filesUnavailable || insights?.attributionNote
        ? {
            changesUnavailable: true,
            ...(insights?.attributionNote ? { changesAttributionNote: insights.attributionNote } : {}),
          }
        : insights
          ? { changes: summarizeChanges(insights.files, insights.diffScope ?? 'turn') }
          : {}),
      connection: this.hub.connection,
      sessionID: this.sessionID,
      ...(id && this.hub.parents.get(id) ? { parentSessionID: this.hub.parents.get(id) } : {}),
      title: shown?.title,
      ...(typeof this.lastActivityAt === 'number' ? { lastActivityAt: this.lastActivityAt } : {}),
      busy: this.busy,
      ...(this.retry ? { retry: this.retry } : {}),
      ...(this.session?.id ? { recovery: this.hub.recovery.view(this.session.id) } : {}),
      ...(this.continuingAfterRestart ? { continuingAfterRestart: true } : {}),
      selection: {
        agent: this.shownAgent(selection),
        model: catalog
          ? ref && modelLabel(catalog, ref)
          : this.hub.connection.status !== 'ready'
            ? undefined
            : this.hub.catalogFailed
              ? 'models unavailable'
              : 'loading...',
        modelName: catalog && ref ? (findModel(catalog, ref)?.name ?? modelKey(ref)) : undefined,
        modelDetail: catalog && ref ? modelDetail(catalog, ref) : undefined,
        source: this.busy ? 'running' : selection ? describeSource(selection) : undefined,
        variant: ref?.variant,
        hasVariants: !!(catalog && ref && findModel(catalog, ref)?.variants.length),
        warnings,
      },
      queued: [...this.queued].map(([queuedID, entry]) => ({
        id: queuedID,
        text: entry.text,
        delivery: entry.delivery,
        files: (entry.payload?.files ?? []).map(attachmentView),
      })),
      attachments: this.attachments.map((entry) => ({ id: entry.id, ...draftView(entry) })),
      permissions: id ? this.asked(this.hub.permissions, id) : [],
      forms: id ? this.asked(this.hub.forms, id) : [],
      hasEarlier: !!this.earlier,
      compacting: this.compacting,
      ...(id ? { bookmarks: this.hub.sessionBookmarks(id) } : {}),
      agentsRunning: id ? this.hub.runningAgents(id) : 0,
      agentsWaiting: id ? this.hub.waitingAgents(id) : 0,
      agentsRetrying: id ? this.hub.retryingAgents(id) : 0,
      agentsNews: this.hub.workerNews,
      ...(id && this.subagentCount?.sessionID === id ? { agentsTotal: this.subagentCount.count, agentsFailed: this.subagentCount.failed, agentsDone: this.subagentCount.done } : {}),
      slash: this.hub.slash,
      versionNote: versionNote(this.hub.version),
      ...this.scheduledState(),
      blocked: this.blocked(),
    };
  }

  private scheduledState(): Pick<ViewState, 'scheduled'> {
    const id = this.shownSession?.id;
    const entries = id ? this.hub.scheduler?.forSession(id) : undefined;
    if (!entries?.length) return {};
    return {
      scheduled: entries.map(({ id, revision, text, at, status, messageID, note, uncertain, submittedAt, repeat, stop }) => ({
        stop,
        repeat,
        id,
        revision,
        text,
        at,
        status,
        ...(messageID ? { messageID } : {}),
        note,
        uncertain,
        submittedAt,
      })),
    };
  }

  /** A message of this tab is on its way or unaccounted for, so nothing else is sent to the chat. */
  get holdsSends(): boolean {
    return this.sending || !!this.unconfirmed || !!this.pendingID;
  }

  /** True while OpenCode's inbox already has a user message queued for this conversation. */
  get hasQueuedInput(): boolean {
    return this.queued.size > 0;
  }

  get retrying(): boolean {
    return !!this.retry;
  }

  /** What this tab would send with, once it has that chat loaded. */
  selectionFor(sessionID: string): Selection | undefined {
    return this.session?.id === sessionID ? this.selection() : undefined;
  }

  /** A scheduled prompt used the tab's pick, so the chat now carries it. */
  usedPick(sessionID: string): void {
    if (this.session?.id !== sessionID) return;
    this.pickedAgent = undefined;
    this.pickedModel = undefined;
    this.changedElsewhere = undefined;
    this.postState();
  }

  /** Set once a view is listening, and until then what it should open when it is. */
  private listening = false;
  private editWanted?: string;
  /** The scheduled prompt this view's dialog is changing, which is not sent meanwhile. */
  editingScheduled?: string;

  editScheduled(id: string): void {
    if (this.listening) this.post({ type: 'editScheduled', id });
    else this.editWanted = id;
  }

  private async schedule(message: Extract<WebviewMessage, { type: 'schedulePrompt' }>): Promise<void> {
    const scheduler = this.hub.scheduler;
    if (this.sending) {
      this.post({ type: 'scheduled', error: 'Another operation is in progress. Try scheduling again when it finishes.' });
      return;
    }
    if (scheduler && message.sessionID === undefined && message.id === undefined) {
      const client = this.hub.client;
      const selection = this.selection();
      const problem = scheduler.validate(message.text, message.at, message.repeat, message.start);
      if (problem || this.disposed || this.sessionID || !client || !this.hub.catalogFresh || !selection?.model || selection.unavailable || selection.unavailableAgent) {
        this.post({ type: 'scheduled', error: problem ?? 'The new chat is not ready to schedule. Check the chat and model, then try again.' });
        return;
      }
      const epoch = this.epoch;
      const connection = this.hub.connectionGeneration;
      const generation = this.generation;
      const current = () => !this.disposed && this.epoch === epoch && this.generation === generation && !this.sessionID;
      this.sending = true;
      try {
        this.nextSessionID ??= newSessionID();
        const created = await client.session.create({ id: this.nextSessionID, ...(selection.agent?.id ? { agent: selection.agent.id } : {}), model: selection.model, ...this.hub.location() }, within());
        if (!current()) {
          this.post({ type: 'scheduled', error: 'The chat changed while the new chat was being created, so nothing was scheduled.' });
          return;
        }
        if (created.id !== this.nextSessionID) {
          this.post({ type: 'scheduled', error: 'OpenCode returned a different chat than requested, so nothing was scheduled. Check the chat list before retrying.' });
          return;
        }
        this.nextSessionID = undefined;
        if (created.location && !this.hub.owns(created.location.directory)) {
          this.goElsewhere(created.id, created, 'send');
          this.post({ type: 'scheduled', error: 'The new chat is in another folder, so nothing was scheduled.' });
          return;
        }
        if (created.revert) this.revert = created.revert;
        this.session = { id: created.id, title: created.title, agent: created.agent ?? selection.agent?.id, model: created.model ?? selection.model };
        this.generation++;
        const boundGeneration = this.generation;
        this.hub.cacheParent(client, connection, created.id, created.parentID);
        this.onTitle(created.title);
        this.onCreated?.(created.id);
        this.onCreated = undefined;
        this.postState();
        const error = await scheduler.create(created.id, message.text, message.at, message.repeat, message.start, () => {
          const currentSelection = this.selection();
          return !this.disposed && !this.revert && this.epoch === epoch && this.generation === boundGeneration && this.session?.id === created.id &&
            currentSelection?.agent?.id === selection.agent?.id && sameRef(currentSelection?.model, selection.model);
        }, message.stop);
        this.post({ type: 'scheduled', createdSessionID: created.id, ...(error ? { error: `The chat was created, but ${error}` } : {}) });
      } catch (error) {
        this.post({ type: 'scheduled', error: `Could not create the chat or schedule the prompt: ${errorText(error)}` });
      } finally {
        this.sending = false;
        this.postState();
      }
      return;
    }
    const error = !scheduler
      ? 'Scheduling is not available.'
      : !message.sessionID || this.session?.id !== message.sessionID
        ? this.elsewhere?.session.id === message.sessionID
          ? 'The chat is in another folder now, so nothing was scheduled or changed.'
          : 'The chat changed, so nothing was scheduled.'
        : message.id !== undefined
          ? scheduler.forSession(message.sessionID).some((entry) => entry.id === message.id)
            ? await scheduler.edit(message, message.text, message.at, message.repeat, message.start, message.stop)
            : 'That scheduled prompt is no longer shown in this chat.'
          : await scheduler.create(message.sessionID, message.text, message.at, message.repeat, message.start, undefined, message.stop);
    this.post({ type: 'scheduled', ...(error ? { error } : {}) });
  }

  private shownAgent(selection: Selection | undefined): string | undefined {
    const running = this.busy ? (this.running?.agent ?? this.session?.agent) : undefined;
    if (!running) return selection?.agent?.name;
    return this.hub.catalog?.agents.find((agent) => agent.id === running)?.name ?? running;
  }

  postState(): void {
    const id = this.session?.id;
    const before = this.lastAgentsRunning;
    const count = id ? this.hub.runningAgents(id) : 0;
    this.lastAgentsRunning = id ? { sessionID: id, count } : undefined;
    const finished = !!id && before?.sessionID === id && count < before.count;
    // How it finished only OpenCode's list says, so until that is read nothing is said to be done.
    if (finished && this.subagentCount) this.subagentCount = { ...this.subagentCount, done: false };
    this.post({ type: 'state', state: this.state() });
    if (finished) void this.refreshSubagentCount(id);
  }

  /** What the agents button says about those that are over. */
  private countSubagents(sessionID: string, items: readonly SubagentView[]): NonNullable<Chat['subagentCount']> {
    return {
      sessionID,
      count: items.length,
      failed: items.filter((item) => item.status === 'failed' && (item.endedAt ?? 0) > (this.agentsSeenAt.get(sessionID) ?? this.madeAt)).length,
      done: items.length > 0 && items.every((item) => item.status === 'completed'),
    };
  }

  private view(item: Item): ItemView {
    if (item.kind !== 'assistant') return item;
    const items = this.transcript.list();
    let index = items.findIndex((candidate) => candidate.id === item.id);
    while (index >= 0 && items[index].kind !== 'user') index--;
    const asked = items[index];
    const requested = asked?.kind === 'user' ? asked.requested : undefined;
    const differs = !!requested && requested !== formatRef(item.model);
    return {
      ...item,
      route: { label: modelLabel(this.hub.catalog, item.model), ...(differs ? { requested } : {}) },
    };
  }

  postTranscript(): void {
    this.dirty.clear();
    this.sentItems.clear();
    for (const item of this.transcript.list()) this.sentItems.set(item.id, item);
    this.post({ type: 'transcript', items: this.transcript.list().map((item) => this.view(item)) });
  }

  private postItem(item: Item): void {
    this.dirty.add(item.id);
    this.flushTimer ??= setTimeout(() => this.flush(), FLUSH_MS);
  }

  /** Sends changed items now; streaming updates are batched through here. */
  flush(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    for (const item of this.transcript.list()) {
      if (!this.dirty.has(item.id)) continue;
      const additions = appended(this.sentItems.get(item.id), item);
      if (additions) {
        for (const { key, text } of additions) this.post({ type: 'append', itemID: item.id, key, text });
      } else this.post({ type: 'item', item: this.view(item) });
      this.sentItems.set(item.id, item);
    }
    this.dirty.clear();
  }

  private error(text: string, requestID?: string): void {
    this.post({ type: 'error', text, ...(requestID ? { requestID } : {}) });
  }

  private fail(what: string, error: unknown): void {
    this.hub.ui.log(`${what}: ${errorText(error)}`);
    this.error(`${what}: ${errorText(error)}`);
  }

  // --- loading ----------------------------------------------------------------------

  /** Empties the tab back to a new chat. */
  reset(): void {
    // A new chat was not started from the folder the last one was.
    const previous = this.session?.id ?? this.pendingID;
    this.onCreated = undefined;
    this.generation++;
    this.epoch++;
    this.session = undefined;
    this.pendingID = undefined;
    this.hub.recovery.releaseIfUnwatched(previous);
    this.pickedAgent = undefined;
    this.pickedModel = undefined;
    // A new chat must not swallow a message that may not have arrived.
    this.abandonSubmission();
    this.nextSessionID = undefined;
    this.clearTransient();
    this.insights = undefined;
    this.lastActivityAt = undefined;
    this.failedID = undefined;
    this.problem = undefined;
    this.elsewhere = undefined;
    this.busy = false;
    this.queued.clear();
    this.earlier = undefined;
    this.transcript.reset();
    // A new chat starts from the latest remembered choice.
    this.seed();
    this.onTitle(undefined);
    this.postTranscript();
    this.postState();
  }

  private clearTransient(): void {
    this.compacting = false;
    this.running = undefined;
    this.submitted = undefined;
    this.changedElsewhere = undefined;
    this.revert = undefined;
    this.runUnknown = false;
    this.continueQueueOf = undefined;
  }

  /** Puts the cursor in the message box. */
  focusInput(): void {
    this.post({ type: 'focus' });
  }

  /** Keeps this tab bound to a chat it must not use, with the reason shown and a way out. */
  private blockSession(kind: 'loadError', id: string, message: string): void {
    this.epoch++;
    this.abandonSubmission();
    this.session = undefined;
    this.pendingID = undefined;
    this.elsewhere = undefined;
    this.failedID = id;
    this.hub.recovery.releaseIfUnwatched(id);
    this.problem = {
      kind,
      message,
      actions: ['refresh', 'newChat'],
    };
    this.pickedAgent = undefined;
    this.pickedModel = undefined;
    this.clearTransient();
    this.busy = false;
    this.queued.clear();
    this.earlier = undefined;
    this.transcript.reset();
    this.onTitle('Unavailable chat');
    this.postTranscript();
    this.postState();
  }

  /**
   * The chat lives in another folder. What this view already showed of it stays on screen, with where it
   * went, but nothing here acts on it any more. One that was not open here is named and not read.
   */
  private goElsewhere(id: string, info: { title?: string; location?: { directory?: unknown } }, found: 'event' | 'read' | 'send'): void {
    const directory = typeof info.location?.directory === 'string' ? info.location.directory : undefined;
    const before = this.elsewhere?.session.id === id ? this.elsewhere : undefined;
    const open = this.session?.id === id ? this.session : undefined;
    const session = open ?? before?.session ?? { id };
    // A send that is still being prepared stops here, and gives its text back. A page being read is dropped.
    this.epoch++;
    this.generation++;
    const unsure = this.unconfirmed?.state === 'unknown' || this.unconfirmed?.state === 'checking';
    this.abandonSubmission();
    if (unsure) {
      this.error('Your last message may have reached the chat before it moved. Its text is back in the message box: look in the other folder before you send it again.');
    }
    this.elsewhere = {
      session: { ...session, title: info.title ?? session.title },
      directory,
      shown: !!open || !!before?.shown,
      partial: open ? !!this.earlier : !!before?.partial,
      ...(before?.directory && directory && sameFolder(before.directory, directory) ? { activity: before.activity } : {}),
    };
    this.session = undefined;
    this.pendingID = undefined;
    this.failedID = undefined;
    this.problem = undefined;
    this.hub.recovery.forget(id);
    this.clearTransient();
    this.retry = undefined;
    this.continuingAfterRestart = false;
    this.busy = false;
    this.earlier = undefined;
    if (!open && !before) {
      this.insights = undefined;
      this.lastActivityAt = undefined;
      this.queued.clear();
      this.transcript.reset();
      this.postTranscript();
    }
    if (!before) {
      this.hub.ui.log(
        `chat ${id} ${open ? 'moved out of' : 'is not in'} this folder (found by ${found}; queued: ${this.queued.size}; scheduled: ${
          this.hub.scheduler?.forSession(id).filter(isActive).length ?? 0
        })`,
      );
    }
    this.onTitle(this.title);
    this.postState();
    this.refreshElsewhere();
  }

  /** Asks where the chat is before something is started in it, as a move may not have been reported yet. */
  private async stillHere(client: NonNullable<Hub['client']>, id: string): Promise<boolean> {
    const info = await client.session.get({ sessionID: id }, within());
    if (this.session?.id !== id) return false;
    if (this.hub.owns(info.location?.directory)) return true;
    this.goElsewhere(id, info, 'read');
    return false;
  }

  /** Reads again shortly what a chat in another folder is doing. Does nothing for any other chat. */
  refreshElsewhere(): void {
    if (!this.elsewhere) return;
    this.elsewhereTimer ??= setTimeout(() => {
      this.elsewhereTimer = undefined;
      void this.readElsewhere();
    }, ELSEWHERE_WAIT_MS);
  }

  private async readElsewhere(): Promise<void> {
    const client = this.hub.client;
    const id = this.elsewhere?.session.id;
    if (!client || !id) return;
    const read = ++this.elsewhereReads;
    const known = [...this.queued.keys()];
    let activity: ElsewhereActivity | undefined;
    let waiting: Set<string> | undefined;
    try {
      const [found, inbox] = await Promise.all([
        this.hub.activityElsewhere(client, id, this.elsewhere!.shown),
        known.length ? client.session.inbox.list({ sessionID: id }, within()) : undefined,
      ]);
      activity = found;
      waiting = inbox && new Set(inbox.map((entry) => entry.id));
    } catch (error) {
      this.hub.ui.log(`could not read what a moved chat is doing: ${errorText(error)}`);
    }
    if (read !== this.elsewhereReads || this.elsewhere?.session.id !== id) return;
    // Only what was already listed here is checked; nothing new is taken from the other folder.
    if (waiting) for (const queued of known) if (!waiting.has(queued)) this.queued.delete(queued);
    this.elsewhere = { ...this.elsewhere, activity };
    this.postState();
    this.hub.sessionsChanged();
  }

  /** Refetches after a (re)connect. */
  reload(active?: Record<string, unknown>): Promise<void> {
    // The end of a stopped turn may have been missed, and a later one must not be taken for it.
    this.continueQueueOf = undefined;
    const id = this.sessionID;
    return id ? this.open(id, active) : Promise.resolve();
  }

  /** `known` is a `session.active` answer read for every tab at once; a retry reads it again. */
  async open(id: string, known?: Record<string, unknown>): Promise<void> {
    const previous = this.session?.id;
    const client = this.hub.client;
    if (!client) {
      this.pendingID = id;
      return;
    }
    const connection = this.hub.connectionGeneration;
    const generation = ++this.generation;
    const reloading = this.session?.id === id;
    if (!reloading) this.continueQueueOf = undefined;
    // An end that was missed must not leave the indicator up; a compaction still running reports again.
    this.compacting = false;
    // Sending waits only for a different chat to load, never for a reload of this one.
    this.pendingID = reloading ? undefined : id;
    try {
      let snapshot;
      for (let attempt = 1; ; attempt++) {
        const revision = this.revision;
        // Ownership is checked before any message is read, so another folder's chat is never loaded.
        const info = await client.session.get({ sessionID: id }, within());
        if (generation !== this.generation) return;
        if (info.id !== id) throw new Error('OpenCode returned a different chat.');
        if (!this.hub.owns(info.location?.directory)) return this.goElsewhere(id, info, 'read');
        const [page, inbox, active] = await Promise.all([
          client.message.list({ sessionID: id, limit: PAGE, order: 'desc' }, within()),
          client.session.inbox.list({ sessionID: id }, within()),
          // The transcript is shown even when what is running cannot be read.
          known && attempt === 1 ? known : client.session.active(within()).catch(() => undefined),
        ]);
        snapshot = [info, page, inbox, active] as const;
        if (generation !== this.generation) return;
        if (revision === this.revision && !(reloading && this.sending)) break;
        if (attempt === 3) {
          // Still changing: keep what is on screen. The end of that turn reloads again.
          if (reloading) return;
          break;
        }
      }
      if (this.hub.elsewhere.has(id)) {
        // Reported as moved while it was being read, so what was read may be from before that.
        const latest = await client.session.get({ sessionID: id }, within());
        if (generation !== this.generation) return;
        if (!this.hub.owns(latest.location?.directory)) return this.goElsewhere(id, latest, 'read');
      }
      const [info, page, inbox, active] = snapshot;
      // The chat being left may have reported a compaction while this one loaded.
      if (!reloading) this.compacting = false;
      this.session = { id, title: info.title, agent: info.agent, model: info.model, cost: info.cost };
      this.pendingID = undefined;
      this.failedID = undefined;
      this.problem = undefined;
      if (previous && previous !== id) this.hub.recovery.releaseIfUnwatched(previous);
      if (this.elsewhere?.session.id === id) this.hub.ui.log(`chat ${id} is in this folder again`);
      this.elsewhere = undefined;
      this.lastActivityAt = activityAt(info);
      this.revert = info.revert;
      this.hub.cacheParent(client, connection, id, info.parentID);
      this.busy = active ? id in active : this.hub.active.has(id);
      this.runUnknown = !active && !this.busy;
      if (this.runUnknown) this.hub.ui.log(`could not tell whether ${id} is running`);
      if (!this.busy) {
        this.running = undefined;
        this.retry = undefined;
        this.continuingAfterRestart = false;
      } else if (reloading && !this.running && !this.retry) {
        this.continuingAfterRestart = true;
      }
      this.queued = new Map(
        (inbox as any[])
          .filter((entry) => entry.type === 'user')
          .map((entry) => [entry.id, { text: entry.payload.text, payload: entry.payload, delivery: entry.delivery }]),
      );
      this.settleIfPresent([...(inbox as any[]), ...page.data].map((entry) => entry.id));
      const messages = [...page.data].reverse();
      // Older pages the user loaded stay on screen, and the cursor still points before them.
      if (!(reloading && this.transcript.refresh(messages))) {
        if (!reloading) this.transcript.reset(messages);
        this.earlier = page.data.length === PAGE ? (page.cursor.next ?? undefined) : undefined;
      }
      this.onTitle(info.title);
      this.postTranscript();
      this.postState();
      void this.refreshInsights(client, id);
    } catch (error) {
      if (generation !== this.generation) return;
      this.pendingID = undefined;
      const gone = (error as { _tag?: string })?._tag === 'SessionNotFoundError';
      if (gone) this.hub.recovery.forget(id);
      if (this.elsewhere?.session.id === id && !gone) {
        // Where it is was known a moment ago, and what is on screen is still true.
        this.elsewhere = { ...this.elsewhere, activity: undefined };
        this.fail('Could not check on the chat', error);
        this.postState();
        return;
      }
      this.fail('Could not open the chat', error);
      // A chat that is already open stays as it is. One that could not be restored keeps its identity.
      if (!reloading) {
        this.blockSession(
          'loadError',
          id,
          gone
            ? 'OpenCode no longer has this chat. It was deleted, not moved.'
            : `This chat could not be opened: ${errorText(error)}`,
        );
        if (previous && previous !== id) this.hub.recovery.releaseIfUnwatched(previous);
      }
    }
  }

  /** Reads again shortly, once for however many events ask meanwhile. */
  private refreshInsightsSoon(): void {
    this.insightTimer ??= setTimeout(() => {
      this.insightTimer = undefined;
      if (this.insightsReading) return this.refreshInsightsSoon();
      if (this.hub.client && this.session) void this.refreshInsights(this.hub.client, this.session.id);
    }, INSIGHTS_WAIT_MS);
  }

  private async refreshInsights(client: NonNullable<Hub['client']>, sessionID: string): Promise<void> {
    const read = ++this.insightReads;
    this.insightsReading++;
    const insights = await readInsights(client, sessionID, this.session?.cost, this.diffRange()).finally(() => this.insightsReading--);
    // A later read has the newer answer.
    if (read !== this.insightReads || this.session?.id !== sessionID) return;
    const prev = this.insights?.sessionID === sessionID ? this.insights : undefined;
    if (insights.context) {
      this.insights = { ...insights, sessionID };
    } else if (prev?.context && !prev.context.unavailable) {
      // Keep the last reliable measurement visible if a refresh during execution has no newer window reading.
      this.insights = {
        ...insights,
        sessionID,
        context: {
          ...prev.context,
          ...(this.session.cost ? { cost: this.session.cost } : {}),
          stale: true,
        },
      };
    } else if (insights.contextUnavailable && (this.busy || this.transcript.list().length > 0)) {
      this.insights = {
        ...insights,
        sessionID,
        context: { measured: 0, limit: 0, unavailable: true },
      };
    } else {
      this.insights = { ...insights, sessionID };
    }
    this.postState();
    this.onChangesUpdated?.(this.changesSnapshot(), this.diffRange());
    void this.refreshSubagentCount(sessionID);
  }

  private async refreshSubagentCount(sessionID: string): Promise<void> {
    if (!this.hub.client) return;
    const read = ++this.subagentReads;
    try {
      const items = await this.hub.subagents(sessionID);
      if (this.session?.id !== sessionID || read !== this.subagentReads) return;
      const next = this.countSubagents(sessionID, items);
      const now = this.subagentCount;
      if (now?.sessionID === sessionID && now.count === next.count && now.failed === next.failed && now.done === next.done) return;
      this.subagentCount = next;
      this.postState();
    } catch {
      // Leave existing count or omit when unavailable.
    }
  }

  private async showChanges(): Promise<void> {
    if (this.onShowChanges && this.sessionID) {
      this.onShowChanges(this.changesSnapshot(), this.diffRange());
      return;
    }
    const files = this.insights && this.insights.sessionID === this.session?.id ? this.insights.files : [];
    if (!files.length) return this.error('No changes are recorded for the last turn.');
    const chosen = await this.hub.ui.pick({
      title: 'Changed in the last turn (as recorded by OpenCode; your files may differ now)',
      placeholder: 'Choose a file to see its patch',
      items: () =>
        files.map((entry, index) => ({
          id: String(index),
          label: plain(entry.file),
          description: `${entry.status}  +${entry.additions} -${entry.deletions}${entry.more ? '  (patch cut short)' : ''}`,
        })),
    });
    const entry = chosen === undefined ? undefined : files[Number(chosen)];
    if (entry) await this.hub.ui.showDocument(`${entry.file}.diff`, entry.patch || 'OpenCode recorded no patch for this file.');
  }

  private async loadEarlier(): Promise<void> {
    if (!this.hub.client || !this.session || !this.earlier) return;
    const generation = this.generation;
    const page = await this.hub.client.message.list(
      { sessionID: this.session.id, limit: PAGE, cursor: this.earlier },
      within(),
    );
    if (generation !== this.generation) return;
    this.earlier = page.data.length === PAGE ? (page.cursor.next ?? undefined) : undefined;
    this.transcript.prepend([...page.data].reverse());
    this.postTranscript();
    this.postState();
    void this.refreshInsights(this.hub.client, this.session.id);
  }

  // --- selection pickers ------------------------------------------------------------

  async pickAgent(): Promise<void> {
    const catalog = this.hub.catalog;
    if (!catalog || this.busy || this.sending) return;
    const current = this.selection()?.agent?.id;
    const chosen = await this.hub.ui.pick({
      title: 'Agent',
      items: () =>
        selectableAgents(catalog).map((agent) => ({
          id: agent.id,
          label: plain(agent.name),
          description: [
            agent.id === current ? '(current)' : '',
            plain(agent.model ? modelLabel(catalog, agent.model) : 'no pinned model'),
          ]
            .filter(Boolean)
            .join(' '),
          detail: agent.description && plain(agent.description),
        })),
    });
    if (chosen) this.useAgent(chosen);
  }

  private useAgent(id: string): void {
    this.pickedAgent = id;
    this.changedElsewhere = undefined;
    this.hub.ui.set(KEY.lastAgent, id);
    this.hub.recovery.onRouteChange(this.session?.id, 'Recovery stopped: agent changed.');
    this.postState();
  }

  /** One of Ignition's own `/` actions. */
  private async act(name: string): Promise<void> {
    if (name === 'compact') return this.handle({ type: 'compact' });
    if (name === 'new') return this.handle({ type: 'startNewChat' });
    if (name === 'model') return this.pickModel();
    return this.pickAgent();
  }

  async pickModel(): Promise<void> {
    const catalog = this.hub.catalog;
    if (!catalog || this.busy || this.sending) return;
    const ui = this.hub.ui;
    const favorites = () => ui.get<string[]>(KEY.favorites) ?? [];
    const current = this.selection()?.model;
    // Only for this opening of the picker, so a model is never missing without the user asking.
    let provider: { id: string; name: string } | undefined;
    const items = (): PickItem[] => {
      const starred = new Set(favorites());
      const entry = (model: Catalog['models'][number], kind: PickerSection['kind']): PickItem => {
        const key = modelKey(model);
        const marks = [
          current && modelKey(current) === key ? '$(check) ' : '',
          starred.has(key) ? '$(star-full) ' : kind === 'recent' ? '$(history) ' : '',
        ].join('');
        return {
          id: key,
          label: `${marks}${plain(model.name)}`,
          description: plain(model.modelID === model.id ? key : `${key} -> ${model.modelID}`),
          detail: plain(model.variants.length ? `${model.providerName} · Reasoning: ${model.variants.join(', ')}` : model.providerName),
          buttons: [
            starred.has(key)
              ? { id: 'favorite', icon: 'star-full', tooltip: 'Remove favorite' }
              : { id: 'favorite', icon: 'star-empty', tooltip: 'Add favorite' },
          ],
        };
      };
      // Models come first, so that Enter picks one; the filter and the automatic choice are title buttons.
      const result: PickItem[] = [];
      for (const section of pickerSections(catalog, favorites(), ui.get<string[]>(KEY.recent) ?? [], provider?.id)) {
        result.push({ id: `sep:${section.kind}:${section.label}`, label: plain(section.label), separator: true });
        result.push(...section.models.map((model) => entry(model, section.kind)));
      }
      const agents = provider ? [] : selectableAgents(catalog);
      if (agents.length) {
        const agent = this.selection()?.agent?.id;
        result.push({ id: 'sep:agents', label: 'Agents', separator: true });
        result.push(
          ...agents.map((entry) => ({
            id: `${AGENT_PICK}${entry.id}`,
            label: `${entry.id === agent ? '$(check) ' : ''}${plain(entry.name)}`,
            description: plain(entry.model ? modelLabel(catalog, entry.model) : 'no pinned model'),
            detail: entry.description && plain(entry.description),
          })),
        );
      }
      // OpenCode lists only what it can use, so a favorite it has dropped would otherwise just vanish.
      const missing = provider ? [] : favorites().filter((key) => !catalog.models.some((model) => modelKey(model) === key));
      if (missing.length) {
        result.push({ id: 'sep:missing', label: 'Unavailable favorites', separator: true });
        result.push(
          ...missing.map((key) => ({
            id: key,
            label: `$(circle-slash) ${plain(key)}`,
            description: 'Not offered by OpenCode now',
            buttons: [{ id: 'favorite', icon: 'star-full', tooltip: 'Remove favorite' }],
          })),
        );
      }
      return result;
    };
    let chosen: string | undefined;
    for (;;) {
      chosen = await ui.pick({
        title: provider ? `Model · ${provider.name}` : 'Agent and model',
        placeholder: 'Search models',
        items,
        buttons: [
          { id: 'provider', icon: 'filter', tooltip: `Filter by provider (${provider?.name ?? 'all'})` },
          ...(selectableAgents(catalog).length ? [{ id: 'agent', icon: 'hubot', tooltip: 'Choose agent' }] : []),
          ...(this.pickedModel ? [{ id: 'auto', icon: 'discard', tooltip: 'Use the automatic model choice' }] : []),
        ],
        onButton: async (id) => {
          const starred = new Set(favorites());
          if (!starred.delete(id)) starred.add(id);
          ui.set(KEY.favorites, [...starred]);
        },
      });
      if (chosen !== 'provider') break;
      const counts = new Map<string, { name: string; count: number }>();
      for (const model of catalog.models) {
        const known = counts.get(model.providerID) ?? { name: model.providerName, count: 0 };
        counts.set(model.providerID, { name: known.name, count: known.count + 1 });
      }
      const picked = await ui.pick({
        title: 'Filter models by provider',
        items: () => [
          { id: 'all', label: 'All providers' },
          ...[...counts].map(([id, entry]) => ({ id: `provider:${id}`, label: plain(entry.name), description: `${entry.count} model${entry.count > 1 ? 's' : ''}` })),
        ],
      });
      // Dismissed: the list comes back as it was.
      if (picked) {
        const id = picked.slice('provider:'.length);
        const found = picked === 'all' ? undefined : counts.get(id);
        provider = found && { id, name: found.name };
      }
    }
    if (!chosen) return;
    if (chosen === 'agent') return this.pickAgent();
    if (chosen.startsWith(AGENT_PICK)) return this.useAgent(chosen.slice(AGENT_PICK.length));
    if (chosen === 'auto') {
      this.changedElsewhere = undefined;
      this.pickedModel = undefined;
    } else {
      const model = catalog.models.find((candidate) => modelKey(candidate) === chosen);
      if (!model) return this.error(`${chosen} is not offered by OpenCode now, so it was not picked.`);
      this.changedElsewhere = undefined;
      const variant = ui.get<Record<string, string>>(KEY.variants)?.[chosen];
      this.pickedModel = cleanRef(catalog, { providerID: model.providerID, id: model.id, variant });
      ui.set(KEY.lastModel, this.pickedModel);
      ui.set(KEY.recent, [chosen, ...(ui.get<string[]>(KEY.recent) ?? []).filter((key) => key !== chosen)].slice(0, 5));
    }
    this.hub.recovery.onRouteChange(this.session?.id, 'Recovery stopped: model or reasoning effort changed.');
    this.postState();
  }

  async pickVariant(): Promise<void> {
    const catalog = this.hub.catalog;
    const ref = this.selection()?.model;
    if (!catalog || !ref || this.busy || this.sending) return;
    const variants = findModel(catalog, ref)?.variants ?? [];
    const chosen = await this.hub.ui.pick({
      title: `Reasoning: ${modelLabel(catalog, { providerID: ref.providerID, id: ref.id })}`,
      items: () =>
        ['default', ...variants.filter((variant) => variant !== 'default')].map((variant) => ({
          id: variant,
          label: plain(variant),
          description: variant === (ref.variant ?? 'default') ? '(current)' : undefined,
        })),
    });
    if (!chosen) return;
    this.pickedModel = cleanRef(catalog, { providerID: ref.providerID, id: ref.id, variant: chosen });
    this.hub.ui.set(KEY.variants, {
      ...this.hub.ui.get<Record<string, string>>(KEY.variants),
      [modelKey(ref)]: chosen,
    });
    this.hub.ui.set(KEY.lastModel, this.pickedModel);
    this.hub.recovery.onRouteChange(this.session?.id, 'Recovery stopped: reasoning effort changed.');
    this.postState();
  }

  /** A picture waiting in the message box: pasted content, or a file the user attached. The webview names it by id only. */
  private async loadDraft(entry: Attachment): Promise<void> {
    let image: string | null = null;
    try {
      const mime = draftView(entry).mime;
      if (!this.disposed && this.attachments.includes(entry) && previewable(mime)) {
        const data = entry.uri.startsWith('data:') ? dataParts(entry.uri).data : await this.hub.ui.readAttached(entry.uri);
        image = previewUrls([{ mime, data }])[0];
      }
    } catch (error) {
      this.hub.ui.log(`could not read an attachment: ${errorText(error)}`);
    }
    if (!this.disposed) this.post({ type: 'attachments', itemID: entry.id, images: [image] });
  }

  /** Opens a document from the message box or from a message shown here. */
  private async openAttachment(itemID: string, index: number): Promise<void> {
    const { ui } = this.hub;
    const show = (name: string, data: string) => ui.showDocument(name.split(/[\\/]/).pop() || 'attachment', Buffer.from(data, 'base64').toString('utf8'));
    try {
      const draft = this.attachments.find((entry) => entry.id === itemID);
      if (draft) {
        if (draft.uri && !draft.uri.startsWith('data:')) return await ui.openAttached(draft.uri);
        const { mime, data } = dataParts(draft.uri);
        if (readable(mime)) await show(draft.name, data);
        return;
      }
      const waiting = this.queued.get(itemID)?.payload?.files?.[index];
      if (waiting) {
        if (readable(waiting.mime) && typeof waiting.data === 'string') await show(attachmentView(waiting).name, waiting.data);
        return;
      }
      const sessionID = this.shownSession?.id;
      const item = this.transcript.list().find((entry) => entry.id === itemID);
      if (!sessionID || item?.kind !== 'user' || !readable(item.files[index]?.mime)) return;
      const message: any = await this.hub.client?.session.message.get({ sessionID, messageID: itemID }, within());
      const file = message?.type === 'user' ? message.files?.[index] : undefined;
      if (typeof file?.data !== 'string' || !readable(file.mime)) return this.error('OpenCode did not keep the content of this attachment.');
      await show(item.files[index].name, file.data);
    } catch (error) {
      ui.log(`could not open an attachment: ${errorText(error)}`);
      this.error('This attachment could not be opened.');
    }
  }

  /** Reads the pictures of a message shown here back from OpenCode. Nothing is kept, and no path the webview names is ever read. */
  private loadAttachments(itemID: string): Promise<void> {
    const draft = this.attachments.find((entry) => entry.id === itemID);
    // One at a time, as each may be several megabytes.
    if (draft) return (this.previews = this.previews.then(() => this.loadDraft(draft)));
    // OpenCode hands over a waiting message whole, files included.
    const waiting = this.queued.get(itemID);
    if (waiting) {
      this.post({ type: 'attachments', itemID, images: previewUrls(waiting.payload?.files) });
      return Promise.resolve();
    }
    const sessionID = this.shownSession?.id;
    const item = this.transcript.list().find((entry) => entry.id === itemID);
    if (!sessionID || item?.kind !== 'user' || !item.files.some((file) => previewable(file.mime))) return Promise.resolve();
    if (this.previewing.has(itemID)) return Promise.resolve();
    this.previewing.add(itemID);
    return (this.previews = this.previews.then(async () => {
      let images: (string | null)[] = [];
      try {
        // Skipped once the tab shows another chat.
        if (this.disposed || this.shownSession?.id !== sessionID) return;
        const message: any = await this.hub.client?.session.message.get({ sessionID, messageID: itemID }, within());
        if (message?.type === 'user') images = previewUrls(message.files);
      } catch (error) {
        this.hub.ui.log(`could not read attachments: ${errorText(error)}`);
      } finally {
        this.previewing.delete(itemID);
      }
      if (!this.disposed && this.shownSession?.id === sessionID) this.post({ type: 'attachments', itemID, images });
    }));
  }

  // --- sending ----------------------------------------------------------------------

  /** Adds what fits within the limits and says so when something was left out. */
  addAttachments(entries: Omit<Attachment, 'id'>[]): void {
    let total = this.attachments.reduce((sum, entry) => sum + entry.uri.length, 0);
    const skipped: string[] = [];
    for (const entry of entries) {
      if (this.attachments.length >= MAX_ATTACHMENTS || total + entry.uri.length > MAX_ATTACHMENT_TOTAL) {
        skipped.push(entry.name);
        continue;
      }
      total += entry.uri.length;
      this.attachments.push({ ...entry, id: `a${++this.nextAttachment}` });
    }
    if (skipped.length) {
      this.error(
        `Not attached: ${skipped.slice(0, 3).join(', ')}${skipped.length > 3 ? ` and ${skipped.length - 3} more` : ''}. A message can carry at most ${MAX_ATTACHMENTS} files and about 17 MB in total.`,
      );
    }
    this.postState();
  }

  async send(text: string, delivery: Delivery = 'queue'): Promise<void> {
    const trimmed = text.trim();
    const restore = () => this.post({ type: 'draft', text });
    if (!trimmed && !this.attachments.length) return;
    const slash = parseSlash(trimmed, this.hub.slash);
    // Ignition's own actions are not messages, so nothing about sending applies to them.
    if (slash?.entry.kind === 'action') {
      // Only a new chat can be had while a response is running; the rest say so instead of doing nothing.
      if (slash.entry.name !== 'new' && (this.busy || this.sending)) {
        restore();
        this.error(`/${slash.entry.name} works between responses. Wait for this one to finish, or stop it.`);
        return;
      }
      if (slash.entry.name === 'compact' && (!this.hub.client || !this.session || this.blocked())) {
        restore();
        this.error(this.blocked()?.message ?? 'There is nothing to compact yet.');
        return;
      }
      return this.act(slash.entry.name);
    }
    const client = this.hub.client;
    const selection = this.selection();
    const blocked = this.blocked();
    if (blocked) {
      restore();
      this.error(`${blocked.message} Your message was not sent.`);
      return;
    }
    if (!client || !selection || this.sending || this.pendingID || !this.hub.catalogFresh) {
      restore();
      this.error(
        this.sending
          ? 'The previous message is still being sent. Your message was not sent.'
          : this.hub.catalogFailed
            ? 'The model list could not be refreshed, so your message was not sent. It is being retried.'
            : 'OpenCode is not ready yet. Your message was not sent.',
      );
      return;
    }
    const queueing = this.busy && !!this.session;
    // A command can change the agent or model, which must not happen under a running turn.
    if (slash && queueing) {
      restore();
      this.error(`/${slash.entry.name} runs between responses. Wait for this one to finish, or stop it.`);
      return;
    }
    // Intent is fixed here, before anything is awaited, so it is what the user saw.
    // A follow-up runs on whatever the running chat uses; switching now would change the running turn.
    const model = queueing ? (this.session!.model ?? selection.model) : selection.model;
    const agent = queueing ? this.session!.agent : selection.agent?.id;
    if (!model) {
      restore();
      this.error(
        selection.unavailable
          ? `${selection.warnings.join(' ')} Your message was not sent.`
          : 'No model is available. Pick a model before sending.',
      );
      return;
    }
    if (!queueing && selection.unavailableAgent) {
      restore();
      this.error(`${selection.warnings.join(' ')} Your message was not sent.`);
      return;
    }
    const attachments = [...this.attachments];
    const connection = this.hub.connectionGeneration;
    const epoch = this.epoch;
    // Nothing more is sent once this tab no longer belongs to the chat the message was written for.
    const moved = () => {
      if (epoch === this.epoch) return false;
      restore();
      this.error('The chat changed while the message was being sent. Your message was not sent.');
      return true;
    };
    this.sending = true;
    let submission: Submission | undefined;
    // Set once this send has changed the chat's agent or model, so a failure can say so.
    let switched = false;
    try {
      let session = this.session;
      const existing = !!session;
      if (session) {
        // The chat may have changed in another client since it was last read.
        const reverts = this.revertEvents;
        const selections = this.selectionEvents;
        const id = session.id;
        const read = () =>
          Promise.all([
            client.session.get({ sessionID: id }, within()),
            // A chat shown as idle is asked about too: switching would change a turn that is running.
            queueing ? undefined : client.session.active(within()),
          ]);
        let runs = this.runEvents;
        let [info, active] = await read();
        if (moved()) return;
        // A turn started or ended while OpenCode was being asked, so its answer may be out of date.
        if (!queueing && !this.busy && runs !== this.runEvents) {
          runs = this.runEvents;
          [info, active] = await read();
          if (moved()) return;
          if (!this.busy && runs !== this.runEvents) {
            restore();
            this.error('A response started or ended in this chat while it was being checked. Your message was not sent.');
            return;
          }
        }
        if (!this.hub.owns(info.location?.directory)) {
          this.goElsewhere(session.id, info, 'send');
          restore();
          this.error('The chat moved to another folder. Your message was not sent.');
          return;
        }
        if (info.revert) {
          this.revert = info.revert;
          restore();
          this.error(`${this.blocked()!.message} Your message was not sent.`);
          return;
        }
        if (reverts === this.revertEvents) this.revert = undefined;
        if (!queueing) {
          this.runUnknown = false;
          // What is shown follows what OpenCode says, whether or not this is sent.
          if (selections === this.selectionEvents) {
            session.agent = info.agent;
            session.model = info.model;
          }
          if (this.busy || (active && session.id in active)) return this.foundRunning(restore);
          const now = this.selection();
          if (!sameRef(now?.model, model) || now?.agent?.id !== agent) {
            // What the user saw is no longer what would be sent: show the new state and let them decide.
            restore();
            this.postState();
            this.error('This chat was changed in another client. Check the model and agent, then send again.');
            return;
          }
        }
      }
      if (!session) {
        // The same id is used until the create succeeds, so a retry finds the chat instead of adding one.
        this.nextSessionID ??= newSessionID();
        const created = await client.session.create(
          { id: this.nextSessionID, ...(agent ? { agent } : {}), model, ...this.hub.location() },
          within(),
        );
        if (moved()) return;
        this.nextSessionID = undefined;
        // An id that already existed returns that chat as it is, wherever it lives.
        if (created.location && !this.hub.owns(created.location.directory)) {
          this.goElsewhere(created.id, created, 'send');
          restore();
          this.error('The new chat was created in another folder. Your message was not sent.');
          return;
        }
        // A chat found under an id used before may have had a revert staged since.
        if (created.revert) this.revert = created.revert;
        session = { id: created.id, title: created.title, agent: created.agent ?? agent, model: created.model ?? model };
        this.session = session;
        this.generation++;
        this.hub.cacheParent(client, connection, session.id, created.parentID);
        this.onTitle(session.title);
        this.onCreated?.(session.id);
        this.onCreated = undefined;
      }
      // OpenCode cannot change the model and send in one step, so a turn another client starts in
      // between cannot be ruled out. Nothing more is changed or sent once one is seen.
      if (!queueing) {
        const agentDiffers = !!agent && agent !== session.agent;
        // A create that found an earlier chat under its id has not been asked whether it is running.
        if (!existing && (agentDiffers || !sameRef(model, session.model))) {
          const active = await client.session.active(within());
          if (moved()) return;
          if (this.busy || session.id in active) return this.foundRunning(restore);
        }
        const changedElsewhere = () => {
          restore();
          this.postState();
          this.error('This chat was changed in another client. Check the model and agent, then send again.');
        };
        if (agent && agentDiffers) {
          const before = session.agent;
          await client.session.switchAgent({ sessionID: session.id, agent }, within());
          switched = true;
          if (moved()) return;
          // A change reported meanwhile is newer than what was asked for.
          if (session.agent === before) session.agent = agent;
          if (this.busy) return this.foundRunning(restore, switched);
          if (session.agent !== agent) return changedElsewhere();
        }
        if (!sameRef(model, session.model)) {
          const before = session.model;
          await client.session.switchModel({ sessionID: session.id, model }, within());
          switched = true;
          if (moved()) return;
          if (session.model === before) session.model = model;
          if (this.busy) return this.foundRunning(restore, switched);
          if (!sameRef(session.model, model)) return changedElsewhere();
        }
        // A turn may have started while the chat was being switched.
        if (this.busy) return this.foundRunning(restore, switched);
      }
      // A revert may have been staged while the chat was being switched.
      if (this.revert) {
        restore();
        this.error(`${this.blocked()!.message} Your message was not sent.`);
        return;
      }
      // Only what is really sent takes the place of a pending recovery. Until here one that comes due stops, and says so.
      this.hub.recovery.onUserInput(session.id);
      if (!queueing) {
        // The chat now carries the choice, so it is the source of truth again.
        // A follow-up leaves a pending pick alone: it did not use it.
        this.pickedAgent = undefined;
        this.pickedModel = undefined;
        this.changedElsewhere = undefined;
        // A command may run on an agent or model of its own, so nothing is promised for it.
        this.submitted = slash ? undefined : { agent, model };
        this.running = undefined;
      }
      if (slash) {
        this.attachments = this.attachments.filter((entry) => !attachments.includes(entry));
        this.hub.ui.log(`command ${session.id} /${slash.entry.name}`);
        this.postState();
        try {
          await client.session.command(
            { sessionID: session.id, name: slash.entry.name, text: slash.args, ...promptParts(attachments) },
            within(PROMPT_TIMEOUT_MS),
          );
        } catch (error) {
          // A command put back into another chat would run there on the next Enter.
          const elsewhere = epoch !== this.epoch;
          const typed = `/${slash.entry.name}${slash.args ? ` ${slash.args}` : ''}`;
          if (!elsewhere) {
            this.attachments = [...attachments, ...this.attachments.filter((entry) => !attachments.includes(entry))];
            restore();
          }
          // There is no id to look the run up by, so it is never repeated automatically. Only a refusal
          // proves nothing ran: a command can fail after its shell steps have.
          if (isRejection(error) || isCommandNotFound(error)) {
            this.fail(elsewhere ? `"${typed}" was not run in the previous chat` : `/${slash.entry.name} was not run`, error);
          } else {
            const where = elsewhere ? ' in the previous chat' : '';
            this.error(`It is not known whether OpenCode ran /${slash.entry.name}${where}. Check the conversation before running it again.`);
            this.hub.ui.log(`command /${slash.entry.name}: ${errorText(error)}`);
          }
        }
        return;
      }
      const wasBusy = this.busy;
      this.busy = true;
      this.revision++;
      this.attachments = this.attachments.filter((entry) => !attachments.includes(entry));
      this.hub.ui.log(`send ${session.id} model=${formatRef(model)} agent=${agent ?? '-'}`);
      this.postState();
      submission = {
        sessionID: session.id,
        messageID: newMessageID(),
        draft: text,
        text: trimmed,
        attachments,
        requested: formatRef(model),
        agent,
        queue: queueing && wasBusy,
        delivery,
        state: 'sending',
      };
      await this.submit(client, submission);
    } catch (error) {
      // Nothing was submitted: the failure was before the message itself. Whether a response is
      // running is left as the events last said.
      if (!queueing) this.submitted = undefined;
      this.attachments = [...attachments, ...this.attachments.filter((entry) => !attachments.includes(entry))];
      restore();
      this.fail(
        switched && this.busy
          ? 'A response started in this chat after its model or agent was changed, so that response may use the new choice. The message was not sent'
          : 'The message was not sent',
        error,
      );
    } finally {
      this.sending = false;
      this.postState();
    }
    if (submission) await this.afterSubmit(client, submission);
  }

  /** A turn this send did not know about: nothing more is changed or sent. */
  private foundRunning(restore: () => void, switched = false): void {
    this.busy = true;
    restore();
    this.postState();
    this.error(
      switched
        ? 'A response started in this chat while its model or agent was being changed, so that response may use the new choice. Your message was not sent.'
        : 'A response is running in this chat. Check it, then send your message again.',
    );
  }

  /** True when a response is running, or might be and OpenCode could not say. */
  get mayBeRunning(): boolean {
    return this.busy || this.runUnknown || (!!this.elsewhere?.shown && !!this.elsewhere.activity?.running);
  }

  async stop(): Promise<void> {
    if (this.elsewhere) return this.stopElsewhere();
    if (!this.hub.client || !this.session) return;
    const id = this.session.id;
    this.hub.recovery.cancel(id);
    this.continueQueueOf = id;
    try {
      // With `resume`, OpenCode goes on to a steer that was already waiting. It leaves queued messages.
      const result = await this.hub.client.session.interrupt({ sessionID: id, ...(this.queued.size && !this.revert ? { resume: true } : {}) }, within());
      if (result?.interrupted === false) {
        // Nothing was running where the request landed: show what OpenCode says now.
        // Whatever ended it was not this Stop, so the queue is not carried on for it either.
        if (this.continueQueueOf === id) this.continueQueueOf = undefined;
        this.hub.ui.notify('OpenCode reports nothing was running for this chat.');
        if (this.sessionID === id) await this.open(id);
      }
    } catch (error) {
      if (!mayHaveArrived(error) && this.continueQueueOf === id) this.continueQueueOf = undefined;
      this.fail(mayHaveArrived(error) ? 'Could not confirm that the response stopped' : 'Could not stop the response', error);
    }
  }

  /**
   * Stops a chat that moved to another folder. The user agrees to that folder by name, and it is stopped
   * only if that is still where it is. Its queue is left waiting, for whoever continues it there. A chat
   * this view was not showing when it moved is stopped from its own folder, where one can see what it does.
   */
  private async stopElsewhere(): Promise<void> {
    const client = this.hub.client;
    const chat = this.elsewhere;
    if (!client || !chat?.directory || !chat.shown || !chat.activity?.running) return;
    const { directory } = chat;
    const { id } = chat.session;
    const agreed = await this.hub.ui.confirm(
      `Stop the response this chat is running in ${visible(directory)}?\n\nThe chat was moved there, so another window may be using it. Queued messages are not removed.`,
      'Stop',
    );
    if (!agreed || client !== this.hub.client || this.elsewhere?.session.id !== id) return;
    try {
      const info = await client.session.get({ sessionID: id }, within());
      if (this.elsewhere?.session.id !== id) return;
      if (typeof info.location?.directory !== 'string' || !sameFolder(info.location.directory, directory)) {
        this.error('The chat has moved again, so nothing was stopped.');
        return await this.open(id);
      }
      const result = await client.session.interrupt({ sessionID: id }, within());
      this.hub.ui.log(`stopped chat ${id} in another folder`);
      if (result?.interrupted === false) this.hub.ui.notify('OpenCode reports nothing was running for this chat.');
    } catch (error) {
      this.fail(mayHaveArrived(error) ? 'Could not confirm that the response stopped' : 'Could not stop the response', error);
    }
    this.refreshElsewhere();
  }

  /**
   * After this tab's own stop, lets the queue carry on. OpenCode keeps queued messages waiting after an
   * interrupt, and turning the first one into a steer starts it as it is: same id, files and skills. The
   * rest then follow by themselves. Nothing is taken out of the inbox, so a failure here loses nothing.
   */
  private async continueQueue(sessionID: string): Promise<void> {
    if (this.continueQueueOf !== sessionID) return;
    this.continueQueueOf = undefined;
    const client = this.hub.client;
    const session = this.session;
    // A staged revert would be made final by whatever runs next, so that is left to the user.
    if (!client || session?.id !== sessionID || this.busy || this.sending || this.revert) return;
    try {
      // The inbox first: a message that has left it by now shows up as a running chat.
      const inbox = await client.session.inbox.list({ sessionID }, within(READ_TIMEOUT_MS));
      const active = await client.session.active(within(READ_TIMEOUT_MS));
      const { revert, location } = await client.session.get({ sessionID }, within(READ_TIMEOUT_MS));
      if (revert || !this.hub.owns(location?.directory) || this.session?.id !== sessionID || this.busy || this.sending || this.revert || sessionID in active) return;
      const next = inbox.find((entry) => entry.type === 'user');
      // A steer still here is one OpenCode is already going on to.
      if (!next || inbox.some((entry) => entry.type === 'user' && entry.delivery === 'steer')) return;
      await client.session.inbox.update({ sessionID, inboxID: next.id, delivery: 'steer' }, within());
    } catch (error) {
      // Another window has started it, or the user has just cancelled it.
      if ((error as { _tag?: string })?._tag === 'ConflictError') return;
      this.fail('Could not continue with the queued messages. They are still waiting', error);
    }
  }

  // --- unconfirmed messages ---------------------------------------------------------

  /** OpenCode shows the message, so it arrived. */
  private settleIfPresent(ids: string[]): void {
    if (this.unconfirmed && ids.includes(this.unconfirmed.messageID)) {
      this.unconfirmed = undefined;
    }
  }

  /** Gives the text and files back. If OpenCode did receive the message it still appears in the chat. */
  private abandonSubmission(): void {
    const pending = this.unconfirmed;
    if (!pending) return;
    this.unconfirmed = undefined;
    // While it is still being sent it may yet arrive; only a failure gives the text back.
    if (pending.state === 'sending') pending.abandoned = true;
    else this.giveBack(pending);
  }

  private giveBack(pending: Submission): void {
    this.attachments = [...pending.attachments, ...this.attachments.filter((entry) => !pending.attachments.includes(entry))];
    this.post({ type: 'draft', text: pending.draft });
  }

  /** Asks OpenCode whether it has the message. Nothing is sent. */
  async checkSubmission(): Promise<void> {
    const pending = this.unconfirmed;
    const client = this.hub.client;
    if (!pending || pending.state === 'checking' || pending.state === 'sending') return;
    if (!client) return this.error('OpenCode is not connected.');
    pending.state = 'checking';
    this.postState();
    try {
      // The inbox first: an item only ever moves from the inbox to the messages, never back.
      const inbox = (await client.session.inbox.list({ sessionID: pending.sessionID }, within(READ_TIMEOUT_MS))) as {
        id: string;
      }[];
      let found = inbox.some((entry) => entry.id === pending.messageID);
      if (!found) {
        try {
          await client.session.message.get(
            { sessionID: pending.sessionID, messageID: pending.messageID },
            within(READ_TIMEOUT_MS),
          );
          found = true;
        } catch (error) {
          if (!isMessageNotFound(error)) throw error;
        }
      }
      if (this.unconfirmed !== pending) return;
      if (found) {
        this.unconfirmed = undefined;
        this.postState();
        await this.open(pending.sessionID);
        return;
      }
      pending.state = 'absent';
    } catch (error) {
      if (this.unconfirmed !== pending) return;
      pending.state = 'unknown';
      this.fail('Could not check whether the message arrived', error);
    }
    this.postState();
  }

  /** Sends the same message under the same id again, so it can never be added twice. */
  async resendSubmission(): Promise<void> {
    const pending = this.unconfirmed;
    const client = this.hub.client;
    if (!pending || pending.state !== 'absent' || this.sending) return;
    if (!client) return this.error('OpenCode is not connected.');
    this.sending = true;
    // Not yet on its way: if the tab moves on now, the text and files are given straight back.
    pending.state = 'checking';
    this.postState();
    const refuse = (why: string) => {
      pending.state = 'absent';
      this.error(why);
    };
    try {
      const runs = this.runEvents;
      const info = await client.session.get({ sessionID: pending.sessionID }, within(READ_TIMEOUT_MS));
      const active = await client.session.active(within(READ_TIMEOUT_MS));
      if (this.unconfirmed !== pending) return;
      if (!this.hub.owns(info.location?.directory) || info.revert || this.revert) {
        refuse('This chat changed and cannot take the message as it was. Put it back and check the chat.');
      } else if (!pending.queue && (pending.sessionID in active || (this.busy && runs !== this.runEvents))) {
        refuse('A response is running in this chat. Send the message again when it has finished.');
      } else if (
        !pending.queue &&
        ((info.model && formatRef(info.model) !== pending.requested) || (info.agent && info.agent !== pending.agent))
      ) {
        refuse("This chat's model or agent changed since you sent this. Put it back, check them and send again.");
      } else {
        await this.submit(client, pending);
      }
    } catch (error) {
      if (this.unconfirmed !== pending) return;
      pending.state = 'absent';
      this.fail('Could not send the message again', error);
    } finally {
      this.sending = false;
      this.postState();
    }
    await this.afterSubmit(client, pending);
  }

  /**
   * Run once a send is no longer in flight. A lost answer is looked into straight away, since
   * reading is harmless; sending again is always left to the user.
   */
  private async afterSubmit(client: NonNullable<Hub['client']>, pending: Submission): Promise<void> {
    if (this.unconfirmed !== pending || pending.state !== 'unknown') return;
    // Whether a turn is running is OpenCode's to say, not something to assume from the failure.
    const runs = this.runEvents;
    const active = await client.session.active(within(READ_TIMEOUT_MS)).catch(() => undefined);
    if (this.unconfirmed !== pending) return;
    if (active && runs === this.runEvents) this.busy = pending.sessionID in active;
    await this.checkSubmission();
    // It may still be on its way, so one look is not enough to offer sending it again.
    if (this.unconfirmed === pending && (pending.state as Submission['state']) === 'absent') pending.state = 'unknown';
    this.postState();
  }

  discardSubmission(): void {
    if (!this.unconfirmed || this.unconfirmed.state === 'sending') return;
    this.abandonSubmission();
    this.postState();
  }

  /** Makes the one `prompt` call for a message and records what is known about it. */
  private async submit(client: NonNullable<Hub['client']>, pending: Submission): Promise<void> {
    this.unconfirmed = pending;
    pending.state = 'sending';
    const runs = this.runEvents;
    try {
      const accepted = await client.session.prompt(
        {
          id: pending.messageID,
          sessionID: pending.sessionID,
          text: pending.text,
          ...promptParts(pending.attachments),
          metadata: { ignition: { requested: pending.requested } },
          ...(pending.queue ? { delivery: pending.delivery } : {}),
        },
        within(PROMPT_TIMEOUT_MS),
      );
      if (this.unconfirmed === pending) this.unconfirmed = undefined;
      else if (pending.abandoned && this.elsewhere?.session.id === pending.sessionID) {
        // It was on its way when the chat moved, so it is running there and not here.
        if (pending.queue && accepted?.payload) {
          this.queued.set(accepted.id, { text: accepted.payload.text, payload: accepted.payload, delivery: accepted.delivery });
          this.postState();
          this.refreshElsewhere();
        } else {
          this.postItem(this.transcript.upsert(userItem(pending.messageID, { text: pending.text, ...promptParts(pending.attachments) })));
        }
        this.error('Your last message reached the chat as it was being moved, so it is answered in the other folder.');
      }
      this.revision++;
    } catch (error) {
      if (this.unconfirmed !== pending) {
        // Otherwise an event or a reload has already shown that it arrived.
        if (pending.abandoned) {
          this.giveBack(pending);
          this.fail('The message to the previous chat may not have been sent', error);
        }
        return;
      }
      if (!pending.queue) this.submitted = undefined;
      if (isRejection(error)) {
        this.unconfirmed = undefined;
        // Unless an event has since said that a response is running.
        if (!pending.queue && runs === this.runEvents) this.busy = false;
        this.giveBack(pending);
        this.fail('The message was not sent', error);
        return;
      }
      pending.state = 'unknown';
      this.hub.ui.log(`send outcome unknown: ${errorText(error)}`);
    }
  }

  // --- events -----------------------------------------------------------------------

  /** Events already filtered to this chat's session. */
  onEvent(type: string, data: any): void {
    // Counted even before the first load finishes, so that load is repeated.
    this.revision++;
    const session = this.session;
    if (this.elsewhere) return this.onElsewhereEvent(this.elsewhere, type, data);
    // A chat that is not open only reacts to being moved or deleted.
    if (!session) {
      // One still being opened is read again too, as where it was read to be may be out of date.
      const id = this.failedID ?? this.pendingID;
      if (type === 'session.moved' && id) void this.open(id);
      else if (type === 'session.deleted' && this.failedID) this.reset();
      return;
    }
    // A few seconds apart is enough to tell working from stuck.
    if (Date.now() - this.lastPulse > 5000) {
      this.lastPulse = Date.now();
      this.post({ type: 'active' });
    }
    switch (type) {
      case 'session.execution.started':
        this.runEvents++;
        this.busy = true;
        break;
      case 'session.step.started': {
        this.runEvents++;
        this.busy = true;
        this.retry = undefined;
        this.continuingAfterRestart = false;
        this.running = { agent: data.agent, model: data.model };
        const changed = this.transcript.apply(type, data);
        if (changed) this.postItem(changed);
        break;
      }
      case 'session.retry.scheduled': {
        this.runEvents++;
        this.busy = true;
        const route = this.running?.model ? `${this.running.model.providerID}/${this.running.model.id}` : undefined;
        this.hub.recordFailure('retry', data.error, route);
        this.retry = {
          ...(typeof data.attempt === 'number' ? { attempt: data.attempt } : {}),
          ...(typeof data.at === 'number' ? { at: data.at } : {}),
          reason: formatOpenCodeFailure(data.error),
        };
        break;
      }
      case 'session.moved': {
        // The event is enough to stop using the chat. Only reading where it lives lets it be used again.
        const directory = data.location?.directory;
        if (typeof directory === 'string' && !this.hub.owns(directory)) this.goElsewhere(session.id, data, 'event');
        void this.open(session.id);
        return;
      }
      case 'session.revert.staged':
        this.revertEvents++;
        this.revert = data.revert ?? true;
        break;
      case 'session.revert.cleared':
        this.revertEvents++;
        this.revert = undefined;
        break;
      case 'session.revert.committed':
        this.revertEvents++;
        this.revert = undefined;
        void this.open(session.id);
        break;
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted':
        if (type === 'session.execution.failed') {
          const route = this.running?.model ? `${this.running.model.providerID}/${this.running.model.id}` : undefined;
          this.hub.recordFailure('turn', data.error, route);
        }
        this.runEvents++;
        this.runUnknown = false;
        this.busy = false;
        this.running = undefined;
        this.retry = undefined;
        this.continuingAfterRestart = false;
        this.submitted = undefined;
        this.compacting = false;
        this.lastActivityAt = Date.now();
        this.flush();
        // Reconcile with what OpenCode stored, in case any streamed event was missed.
        if (type !== 'session.execution.interrupted') this.continueQueueOf = undefined;
        void this.open(session.id).then(() => this.continueQueue(session.id));
        break;
      case 'session.compaction.started':
        this.compacting = true;
        break;
      case 'session.compaction.delta':
        // Opening or reloading a chat cleared the indicator; a run still going brings it back.
        // Deltas are frequent, so only the one that changes it posts the state.
        if (this.compacting) return;
        this.compacting = true;
        break;
      case 'session.compaction.failed':
        this.compacting = false;
        this.fail('Could not compact the chat', data.error?.message ?? 'compaction failed');
        break;
      case 'session.step.ended': {
        const changed = this.transcript.apply(type, data);
        if (changed) this.postItem(changed);
        // Its `cost` is the step's alone.
        this.refreshInsightsSoon();
        return;
      }
      case 'session.usage.updated':
        // The chat's running total, unlike the cost any other event carries.
        if (typeof data.cost === 'number') session.cost = data.cost;
        this.refreshInsightsSoon();
        return;
      case 'session.tool.success': {
        const changed = this.transcript.apply(type, data);
        if (changed) this.postItem(changed);
        // The event does not name the tool; the call it completes does.
        const tool = changed?.kind === 'assistant' ? changed.parts.find((part) => part.key === `tool:${data.id}`) : undefined;
        if (tool?.type === 'tool' && CHANGES_FILES.test(tool.name)) this.refreshInsightsSoon();
        return;
      }
      case 'session.compaction.ended':
        this.compacting = false;
        // Compacting outside a turn ends no run, so the reading is refreshed here.
        if (!this.busy) void this.open(session.id);
        else this.refreshInsightsSoon();
        break;
      case 'session.renamed':
        session.title = data.title;
        this.onTitle(data.title);
        this.onChangesUpdated?.(this.changesSnapshot(), this.diffRange());
        break;
      case 'session.deleted':
        this.reset();
        if (!this.hub.deleting.has(session.id)) this.hub.ui.notify('This chat was deleted elsewhere.');
        return;
      case 'session.agent.selected':
        this.selectionEvents++;
        session.agent = data.agent;
        if (this.pickedAgent === data.agent) this.pickedAgent = undefined;
        else if (this.pickedAgent) this.noteElsewhere(`This chat's agent was changed elsewhere to ${data.agent}.`, 'agent');
        break;
      case 'session.model.selected':
        this.selectionEvents++;
        session.model = data.model;
        if (sameRef(this.pickedModel, data.model)) this.pickedModel = undefined;
        else if (this.pickedModel) {
          this.noteElsewhere(`This chat's model was changed elsewhere to ${modelLabel(this.hub.catalog, data.model)}.`, 'model');
        }
        break;
      case 'session.inbox.enqueued':
        this.settleIfPresent([data.inboxID]);
        if (data.item?.type !== 'user') return;
        this.queued.set(data.inboxID, {
          text: data.item.payload.text,
          payload: data.item.payload,
          delivery: data.item.delivery,
        });
        break;
      case 'session.inbox.delivery.changed': {
        const entry = this.queued.get(data.inboxID);
        if (entry) entry.delivery = data.delivery;
        break;
      }
      case 'session.inbox.cancelled':
        this.queued.delete(data.inboxID);
        break;
      case 'session.inbox.delivered': {
        this.settleIfPresent([data.inboxID]);
        const entry = this.queued.get(data.inboxID);
        this.queued.delete(data.inboxID);
        if (entry) this.postItem(this.transcript.upsert(userItem(data.inboxID, entry.payload)));
        break;
      }
      default: {
        const changed = this.transcript.apply(type, data);
        if (changed) this.postItem(changed);
        return;
      }
    }
    this.postState();
  }

  /** Keeps what is said about a chat in another folder true, without reading on in its conversation. */
  private onElsewhereEvent({ session }: ElsewhereChat, type: string, data: any): void {
    switch (type) {
      case 'session.moved':
        return void this.open(session.id);
      case 'session.deleted':
        this.reset();
        this.hub.ui.notify('This chat was deleted in the folder it had moved to.');
        return;
      case 'session.renamed':
        this.elsewhere = { ...this.elsewhere!, session: { ...session, title: data.title } };
        this.onTitle(data.title);
        break;
      case 'session.inbox.cancelled':
      case 'session.inbox.delivered': {
        const entry = this.queued.get(data.inboxID);
        if (!entry) return;
        this.queued.delete(data.inboxID);
        // It was written here, so its text stays with the rest of what was said here.
        if (type === 'session.inbox.delivered') this.postItem(this.transcript.upsert(userItem(data.inboxID, entry.payload)));
        break;
      }
      default:
        if (type.startsWith('session.execution.')) this.refreshElsewhere();
        return;
    }
    this.postState();
  }

  private noteElsewhere(what: string, kind: 'agent' | 'model'): void {
    this.changedElsewhere = `${what} Your ${kind} pick replaces it when you send.`;
  }

  // --- webview ----------------------------------------------------------------------

  /** Accepts anything a webview posted; only well-formed messages get further. */
  async handle(raw: unknown): Promise<void> {
    const parsed = parseMessage(raw);
    if ('error' in parsed) {
      this.hub.ui.log(`ignored a webview message: ${parsed.error}`);
      // An over-long message must not swallow what the user typed.
      const typed = (raw as { type?: unknown; text?: unknown } | null);
      if (typed?.type === 'send' && typeof typed.text === 'string') this.post({ type: 'draft', text: typed.text });
      if (typed?.type === 'send') this.error('That message is too long to send.');
      // A refused answer must re-enable its card, or it stays greyed out.
      const formID = (raw as { formID?: unknown } | null)?.formID;
      if (typed?.type === 'formReply' && typeof formID === 'string') {
        this.error('That answer could not be sent.', formID);
      }
      return;
    }
    try {
      await this.dispatch(parsed.message);
    } catch (error) {
      this.fail('Something went wrong', error);
    }
  }

  private async dispatch(message: WebviewMessage): Promise<void> {
    const { ui, client } = this.hub;
    switch (message.type) {
      case 'ready':
        this.listening = true;
        // A view that has just loaded has no dialog open, whatever the one before it had.
        this.editingScheduled = undefined;
        this.postTranscript();
        this.postState();
        if (this.editWanted) this.post({ type: 'editScheduled', id: this.editWanted });
        this.editWanted = undefined;
        return;
      case 'schedulePrompt':
        return this.schedule(message);
      case 'editingScheduled':
        this.editingScheduled = message.id;
        return;
      case 'scheduledAction': {
        const scheduler = this.hub.scheduler;
        const id = this.shownSession?.id;
        // Only what this tab is showing can be acted on.
        if (!scheduler || !id || !scheduler.forSession(id).some((entry) => entry.id === message.id)) return;
        const problem = await scheduler[message.action](message);
        if (problem) this.error(problem);
        return;
      }
      case 'send':
        return this.send(String(message.text), message.delivery);
      case 'stop':
        return this.stop();
      case 'setCongestionRecovery': {
        const session = this.session;
        if (!session) {
          this.error('Open a conversation before changing congestion recovery.');
          return;
        }
        if (message.enabled && (!client || this.hub.connection.status !== 'ready' || this.blocked() || this.elsewhere)) {
          this.error('Congestion recovery can only be enabled for an available conversation while OpenCode is connected.');
          return;
        }
        const { continuing } = this.hub.recovery.view(session.id);
        this.hub.recovery.setEnabled(session.id, message.enabled);
        return !message.enabled && continuing ? this.stop() : undefined;
      }
      case 'cancelCongestionRecovery':
        if (this.session) {
          if (this.hub.recovery.view(this.session.id).continuing) return this.stop();
          this.hub.recovery.cancel(this.session.id);
        }
        return;
      case 'dismissCongestionRecovery':
        if (this.session) this.hub.recovery.dismissNotice(this.session.id);
        return;
      case 'pickAgent':
        return this.pickAgent();
      case 'pickModel':
        return this.pickModel();
      case 'pickVariant':
        return this.pickVariant();
      case 'attach':
      case 'mention': {
        const chosen = await ui.chooseAttachments(message.type === 'attach' ? 'menu' : 'mention');
        this.addAttachments(chosen);
        this.post({ type: 'focus' });
        // Nothing picked: the user meant a literal `@`, as in `@types/node`.
        if (message.type === 'mention' && !chosen.length) this.post({ type: 'typed', text: '@' });
        return;
      }
      case 'attachTooLarge':
        return this.error(`${message.name} is too large to attach (8 MB limit).`);
      case 'attachData':
        return this.addAttachments([{ name: message.name, uri: message.dataUrl }]);
      case 'addSkill': {
        const skill = this.hub.slash.find((entry) => entry.kind === 'skill' && entry.id === message.id);
        if (!skill || this.attachments.some((entry) => entry.skill === skill.id)) return;
        return this.addAttachments([{ name: `Skill: ${skill.name}`, uri: '', skill: skill.id }]);
      }
      case 'loadAttachments':
        return this.loadAttachments(message.itemID);
      case 'openAttachment':
        return this.openAttachment(message.itemID, message.index);
      case 'removeAttachment':
        this.attachments = this.attachments.filter((entry) => entry.id !== message.id);
        return this.postState();
      case 'removeQueued': {
        // Taking a message back runs nothing, so it is also possible once the chat has moved away.
        const session = this.shownSession;
        const entry = this.queued.get(message.id);
        if (!client || !session || !entry) return;
        // Cancelling releases the files, so they are read first.
        const files: Attachment[] = [];
        if (message.restore) {
          const inbox = (await client.session.inbox.list({ sessionID: session.id }, within())) as any[];
          const payload = inbox.find((pending) => pending.id === message.id)?.payload;
          for (const skill of payload?.skills ?? []) {
            if (typeof skill.id !== 'string') continue;
            const known = this.hub.slash.find((entry) => entry.id === skill.id);
            files.push({ name: `Skill: ${known?.name ?? skill.name ?? skill.id}`, uri: '', skill: skill.id } as Attachment);
          }
          for (const file of payload?.files ?? []) {
            if (typeof file.data !== 'string' || !file.mime) continue;
            files.push({ name: file.name ?? 'attachment', uri: `data:${file.mime};base64,${file.data}` } as Attachment);
          }
        }
        await client.session.inbox.cancel({ sessionID: session.id, inboxID: message.id }, within());
        // Cancelling a message already delivered does nothing. It was delivered if it is now a message.
        const delivered =
          !!message.restore &&
          (await client.session.message.get({ sessionID: session.id, messageID: message.id }, within()).then(
            () => true,
            // Unless that is known, the text is given back: a repeat is better than losing it.
            () => false,
          ));
        if (message.restore && delivered) this.error('That message was already delivered, so it was not put back.');
        else if (message.restore) {
          // Given back even if the tab has moved on, or the only copy would be gone.
          this.post({ type: 'draft', text: entry.text });
          const lost = (entry.payload?.files?.length ?? 0) - files.filter((file) => !file.skill).length;
          if (files.length) this.addAttachments(files);
          if (lost > 0) this.error(`Attach ${lost === 1 ? 'one file' : `${lost} files`} again: it could not be read back.`);
          this.post({ type: 'focus' });
        }
        return this.sessionID === session.id ? this.open(session.id) : undefined;
      }
      case 'promoteQueued': {
        const session = this.session;
        if (!client || !session || this.queued.get(message.id)?.delivery !== 'queue') return;
        if (!(await this.stillHere(client, session.id))) return;
        return client.session.inbox.update({ sessionID: session.id, inboxID: message.id, delivery: 'steer' }, within());
      }
      case 'loadEarlier':
        return this.loadEarlier();
      case 'showChanges':
        return this.showChanges();
      case 'compact': {
        const session = this.session;
        if (!client || !session || this.busy || this.blocked()) return;
        this.hub.recovery.cancel(session.id);
        try {
          if (!(await this.stillHere(client, session.id))) return;
          this.hub.recovery.onUserInput(session.id);
          await client.session.compact({ sessionID: session.id }, within());
        } catch (error) {
          this.fail('Could not compact the chat', error);
        }
        return;
      }
      case 'refreshChat': {
        const id = this.sessionID;
        return id ? this.open(id) : undefined;
      }
      case 'openChatFolder':
        // The folder is the one OpenCode reported and the notice names, never one the webview sends.
        return this.elsewhere?.directory ? ui.openFolder(this.elsewhere.directory) : undefined;
      case 'startNewChat':
        return this.reset();
      case 'renameChat':
        return this.renameChat(message.title);
      case 'listRecentChats':
        return this.listRecentChats(message.query ?? '');
      case 'loadOlderRecentChats':
        this.hub.loadOlderSessions();
        return this.listRecentChats('');
      case 'listSubagents':
        return this.listSubagents();
      case 'draftRedelegation':
        return this.draftRedelegation(message.sessionID);
      case 'toggleBookmark':
        return this.toggleBookmark(message.key, message.messageID, message.partKey, message.preview, message.at);
      case 'removeBookmark':
        return this.removeBookmark(message.key);
      case 'jumpToBookmark':
        return this.jumpToBookmark(message.key);
      case 'openChat':
        return this.onOpenChat ? this.onOpenChat(message.sessionID) : void this.open(message.sessionID);
      case 'checkSubmission':
        return this.checkSubmission();
      case 'resendSubmission':
        return this.resendSubmission();
      case 'discardSubmission':
        return this.discardSubmission();
      case 'copy':
        return this.copyText(String(message.text), message.copyID);
      case 'copyResponse':
        return this.copyResponse(message.itemID, message.copyID);
      case 'insert':
        return ui.insert(String(message.text));
      case 'openFile':
        return ui.openFile(String(message.path));
      case 'openLink':
        if (/^https?:\/\//i.test(message.url)) await ui.openLink(message.url);
        return;
      // Replies are accepted only for requests this tab is showing, and go to the session
      // OpenCode listed them under, never to one named by the webview.
      case 'permissionReply': {
        const shown = () => this.state().permissions.find((entry) => entry.id === message.requestID);
        const request = shown();
        if (!request || !['once', 'session', 'always', 'reject'].includes(message.decision)) return;
        if (message.decision === 'session') {
          if (request.required || !request.save?.length || request.message) {
            return this.error('This request cannot be allowed for the session, so it was not sent.', request.id);
          }
        }
        if (message.decision === 'always') {
          // Saved rules outlive this request, so they are only offered when known and are confirmed.
          if (!request.save?.length) {
            return this.error('OpenCode did not say what "Always allow" would save, so it was not sent.', request.id);
          }
          const agreed = await ui.confirm(
            `Always allow "${request.action}" in this project? OpenCode will save: ${request.save.join(', ')}. ` +
              'It will stop asking for matching requests in this and later chats and in other OpenCode clients (for a git repository, its other clones and worktrees too), ' +
              'until you remove the rule with "Ignition: Manage Saved Permissions".',
            'Always allow',
          );
          if (!agreed) return this.post({ type: 'unanswered', requestID: request.id });
          if (!shown()) return;
        }
        return this.answer(request.id, async (live) => {
          const forSession = message.decision === 'session';
          const connection = this.hub.connectionGeneration;
          let root: string | undefined;
          if (forSession) {
            root = await this.hub.verifiedRoot(live, request.sessionID);
            const current = shown();
            const sameRequest = current && current.sessionID === request.sessionID && current.action === request.action &&
              JSON.stringify(current.resources) === JSON.stringify(request.resources) && JSON.stringify(current.save) === JSON.stringify(request.save);
            const eligible = sameRequest && !current.required && current.save?.length && !current.message;
            if (this.disposed || !eligible) {
              if (!this.disposed && current) this.error('The request changed or the connection was lost, so the session allowance was not sent.', request.id);
              return;
            }
            if (!root || !this.hub.canSaveRoot(live, connection, request.sessionID, root)) return this.error('Could not establish this chat’s session root, so the session allowance was not sent. You can still allow once or deny.', request.id);
          }
          // A concurrent ancestry refresh must not auto-answer an operator's in-flight decision.
          if (!this.hub.canReply(live, connection, request.id, request.sessionID)) {
            return this.post({ type: 'unanswered', requestID: request.id });
          }
          this.hub.replying(request.id);
          const observed = this.hub.diagnostic(() => this.hub.approvalDiagnostics?.attempt(request.sessionID, request.id, message.decision));
          try {
            await live.permission.reply(
              {
                sessionID: request.sessionID,
                requestID: request.id,
                decision: message.decision === 'session' ? 'once' : message.decision,
                ...(message.message ? { message: message.message } : {}),
              },
              within(),
            );
            this.hub.diagnostic(() => observed?.('acknowledged'));
            // Stored only once OpenCode has the answer, so a failed reply grants nothing.
            if (forSession && root) {
              if (!this.disposed && this.hub.canSaveRoot(live, connection, request.sessionID, root)) this.hub.allowForSession(root, request.action, request.save!);
              else this.hub.ui.notify('The request was allowed once, but its session allowance could not be saved.');
            }
          } catch (error) {
            this.hub.diagnostic(() => observed?.('failed'));
            this.hub.replyFailed(request);
            throw error;
          }
        });
      }
      case 'formReply':
      case 'formCancel': {
        const form = this.state().forms.find((entry) => entry.id === message.formID);
        if (!form) return;
        const problem = message.type === 'formReply' ? answerError(form.fields, message.answer) : undefined;
        if (problem) return this.error(problem, form.id);
        return this.answer(form.id, async (live) => {
          const target = { sessionID: form.sessionID, formID: form.id };
          if (message.type === 'formReply') {
            await live.session.form.reply({ ...target, answer: message.answer }, within());
          } else await live.session.form.cancel(target, within());
        });
      }
      case 'retry':
        return;
    }
  }

  /** Sends one reply, and ties any failure to that request so only its card is re-enabled. */
  private async answer(requestID: string, send: (client: NonNullable<Hub['client']>) => Promise<void>): Promise<void> {
    const client = this.hub.client;
    if (!client) return this.error('OpenCode is not connected.', requestID);
    try {
      await send(client);
    } catch (error) {
      this.hub.ui.log(`reply failed: ${errorText(error)}`);
      const what = mayHaveArrived(error) ? 'The reply may or may not have arrived' : 'Could not send the reply';
      this.error(`${what}: ${errorText(error)}`, requestID);
    }
    // OpenCode's list says whether the request is still waiting.
    return this.hub.refreshRequests();
  }

  /** This chat's pending requests, each saying when it comes from a subagent rather than the chat. */
  private asked<T extends { sessionID: string }>(requests: readonly T[], id: string): (T & { subagent?: boolean })[] {
    return requests
      .filter((request) => this.hub.belongsTo(request.sessionID, id))
      .map((request) => (request.sessionID === id ? request : { ...request, subagent: true }));
  }

  private toggleBookmark(key: string, messageID: string, partKey: string, preview: string, at?: number): void {
    const sessionID = this.shownSession?.id;
    if (!sessionID) return;
    const savedAt = Date.now();
    this.hub.toggleSessionBookmark(sessionID, {
      key,
      messageID,
      partKey,
      preview: makeBookmarkPreview(preview),
      at: at ?? savedAt,
      savedAt,
    });
  }

  private removeBookmark(key: string): void {
    const sessionID = this.shownSession?.id;
    if (!sessionID) return;
    this.hub.removeSessionBookmark(sessionID, key);
  }

  private hasResponsePart(messageID: string, partKey: string): boolean {
    return this.transcript
      .list()
      .some((item) => item.kind === 'assistant' && item.id === messageID && item.parts.some((p) => p.type === 'text' && p.key === partKey));
  }

  private async jumpToBookmark(key: string): Promise<void> {
    const sessionID = this.shownSession?.id;
    if (!sessionID) return;
    const entry = this.hub.sessionBookmarks(sessionID).find((b) => b.key === key);
    if (!entry) {
      this.post({ type: 'revealBookmark', key, unavailable: true, error: 'Bookmark was not found.' });
      return;
    }
    if (this.hasResponsePart(entry.messageID, entry.partKey)) {
      this.post({ type: 'revealBookmark', key });
      return;
    }
    if (!this.hub.client || !this.earlier) {
      this.post({
        type: 'revealBookmark',
        key,
        unavailable: true,
        error: this.elsewhere
          ? 'This response was not loaded before the chat moved to another folder. Open that folder to read it.'
          : 'This bookmarked response is no longer available in the session history (it may have been compacted or deleted).',
      });
      return;
    }

    const generation = this.generation;
    let loadedAny = false;
    try {
      for (let pageCount = 0; pageCount < COPY_PAGES && this.earlier; pageCount++) {
        const page = await this.hub.client.message.list(
          { sessionID, limit: PAGE, cursor: this.earlier },
          within(),
        );
        if (generation !== this.generation || this.session?.id !== sessionID) return;
        this.earlier = page.data.length === PAGE ? (page.cursor.next ?? undefined) : undefined;
        this.transcript.prepend([...page.data].reverse());
        loadedAny = true;
        if (this.hasResponsePart(entry.messageID, entry.partKey)) {
          this.postTranscript();
          this.postState();
          this.post({ type: 'revealBookmark', key });
          return;
        }
      }
      if (loadedAny) {
        this.postTranscript();
        this.postState();
      }
      this.post({
        type: 'revealBookmark',
        key,
        unavailable: true,
        error: 'This bookmarked response is no longer available in the session history (it may have been compacted or deleted).',
      });
    } catch (error) {
      if (generation !== this.generation || this.session?.id !== sessionID) return;
      if (loadedAny) {
        this.postTranscript();
        this.postState();
      }
      this.post({ type: 'revealBookmark', key, unavailable: true, error: errorText(error) });
    }
  }

  private async listSubagents(): Promise<void> {
    const sessionID = this.session?.id;
    if (!sessionID) {
      const away = this.elsewhere?.session.id;
      this.post({
        type: 'subagents',
        sessionID: away ?? '',
        items: [],
        ...(away ? { error: 'This chat is in another folder. Open that folder to see its subagents.' } : {}),
      });
      return;
    }
    if (!this.hub.client) {
      this.post({ type: 'subagents', sessionID, items: [], disconnected: true, error: 'OpenCode is not connected.' });
      return;
    }
    const read = ++this.subagentReads;
    try {
      const items = await this.hub.subagents(sessionID);
      if (this.session?.id !== sessionID) return;
      this.agentsSeenAt.set(sessionID, Date.now());
      if (read === this.subagentReads) this.subagentCount = this.countSubagents(sessionID, items);
      this.post({ type: 'subagents', sessionID, items });
      this.postState();
    } catch (error) {
      if (this.session?.id !== sessionID) return;
      this.post({ type: 'subagents', sessionID, items: [], error: errorText(error) });
    }
  }

  /** The draft is for the chat that gave the work out, and only for work that is over. */
  private async draftRedelegation(childID: string): Promise<void> {
    const sessionID = this.session?.id;
    if (!sessionID) return;
    const worker = (await this.hub.subagents(sessionID)).find((item) => item.id === childID);
    if (this.session?.id !== sessionID) return;
    if (worker?.status !== 'failed' || worker.parentID !== sessionID) return this.hub.ui.notify('That subagent is no longer a failed one of this chat, so no message was written.');
    this.post({ type: 'draft', text: redelegationDraft(worker) });
  }

  private async listRecentChats(query: string): Promise<void> {
    if (!this.hub.client) {
      this.post({
        type: 'recentChats',
        items: [],
        more: false,
        query,
        scope: 'loaded',
        disconnected: true,
        error: 'OpenCode is not connected.',
      });
      return;
    }
    const trimmed = query.trim();
    try {
      if (trimmed) {
        const items = await this.hub.searchSessions(trimmed);
        this.post({ type: 'recentChats', items, more: false, query, scope: 'server' });
      } else {
        const { rows, more } = await this.hub.sessions();
        this.post({ type: 'recentChats', items: rows, more, query: '', scope: 'loaded' });
      }
    } catch (error) {
      this.post({
        type: 'recentChats',
        items: [],
        more: false,
        query,
        scope: trimmed ? 'server' : 'loaded',
        error: errorText(error),
      });
    }
  }

  private async renameChat(rawTitle: string): Promise<void> {
    const title = rawTitle.trim();
    if (!title) {
      this.post({ type: 'renamed', ok: false, error: 'Chat title cannot be empty.' });
      return;
    }
    const client = this.hub.client;
    const session = this.session;
    if (!client || !session) {
      this.post({ type: 'renamed', ok: false, error: 'No active chat to rename.' });
      return;
    }
    try {
      await client.session.update({ sessionID: session.id, title }, within());
      session.title = title;
      this.onTitle(title);
      this.hub.sessionsChanged();
      this.postState();
      this.post({ type: 'renamed', ok: true });
    } catch (error) {
      const reason = errorText(error);
      this.post({ type: 'renamed', ok: false, error: reason });
      this.fail('Could not rename the chat', error);
    }
  }

  private async copyText(text: string, copyID?: string): Promise<void> {
    try {
      await this.hub.ui.copy(text);
      if (copyID) this.post({ type: 'copied', copyID, ok: true });
    } catch (error) {
      const reason = `Could not copy to clipboard: ${errorText(error)}`;
      this.hub.ui.log(reason);
      if (copyID) this.post({ type: 'copied', copyID, ok: false, error: reason });
      this.error(reason);
    }
  }

  async copyResponse(itemID?: string, copyID?: string): Promise<void> {
    const fail = (message: string) => {
      if (copyID) this.post({ type: 'copied', copyID, ok: false, error: message });
      this.hub.ui.notify(message);
    };
    let held = this.transcript;
    if (this.elsewhere?.partial && held.responseCut(itemID)) {
      return fail('This response starts before what was loaded here, so nothing was copied. Open the folder the chat moved to and copy it there.');
    }
    // A long response can start on a page that is not loaded. It is fetched for the copy only, so
    // that nothing on screen moves, and part of a response is never passed off as all of it.
    if (this.earlier && held.responseCut(itemID)) {
      const client = this.hub.client;
      const session = this.session;
      if (!client || !session) return fail('The whole response could not be read, so nothing was copied.');
      held = Transcript.of(held.list());
      let cursor: string | undefined = this.earlier;
      for (let pages = 0; cursor && held.responseCut(itemID) && pages < COPY_PAGES; pages++) {
        const page: { data: any[]; cursor: { next?: string | null } } = await client.message.list(
          { sessionID: session.id, limit: PAGE, cursor },
          within(),
        );
        held.prepend([...page.data].reverse());
        cursor = page.data.length === PAGE ? (page.cursor.next ?? undefined) : undefined;
      }
      if (cursor && held.responseCut(itemID)) {
        return fail('This response is too long to copy in one go, so nothing was copied.');
      }
    }
    const markdown = held.responseMarkdown(itemID);
    if (!markdown) return fail('There is no response to copy yet.');
    await this.copyText(markdown, copyID);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.flushTimer);
    clearTimeout(this.insightTimer);
    clearTimeout(this.elsewhereTimer);
  }
}
