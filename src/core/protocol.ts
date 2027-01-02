// Messages between the extension host and the chat webview. The webview only renders:
// it never talks to OpenCode and never sees the server address or password.
import type { BookmarkEntry } from './bookmarks';
import type { CongestionRecoveryView } from './congestion';
import type { InboxPending } from './pending';
import type { RepeatMinutes, RepeatStart, ScheduledStatus } from './schedule';
import type { SlashEntry } from './slash';
import type { Item } from './transcript';

export interface FormFieldView {
  key: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'multiselect' | 'external';
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  placeholder?: string;
  url?: string;
  custom?: boolean;
  options?: { value: string; label: string; description?: string }[];
  default?: string | number | boolean | string[];
  format?: 'email' | 'uri' | 'date' | 'date-time';
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  when?: { key: string; op: 'eq' | 'neq'; value: string | number | boolean }[];
}

export interface FormView {
  id: string;
  sessionID: string;
  title: string;
  fields: FormFieldView[];
  subagent?: boolean;
}

export interface PermissionView {
  id: string;
  sessionID: string;
  /** First observation in this window's pending list, not the server creation time. */
  firstSeen?: number;
  /** A managed policy requires an operator decision. */
  required?: boolean;
  action: string;
  resources: string[];
  message?: string;
  /** Resource patterns that "Always allow" would save. */
  save?: string[];
  /** OpenCode identifies the request as coming from a tool call. */
  toolSource?: boolean;
  /** Asked by a subagent working for this chat, not by the chat itself. */
  subagent?: boolean;
}

/** An assistant reply's recorded routing, ready to display. */
export interface RouteView {
  label: string;
  /** Set when OpenCode ran something other than what was requested. */
  requested?: string;
}

export type ItemView = Item & { route?: RouteView };

/** Why this chat cannot be used right now, and what the user can do about it. */
export interface BlockedView {
  /** `moved` was open here when it went to another folder; `foreign` already was elsewhere when it was opened. */
  kind: 'revert' | 'moved' | 'foreign' | 'loadError' | 'unconfirmed';
  message: string;
  /** What else is known, one statement each. */
  details?: string[];
  actions: ('openFolder' | 'stop' | 'refresh' | 'newChat' | 'check' | 'resend' | 'discard')[];
}

export type Delivery = 'steer' | 'queue';

/** Display preferences from VS Code settings. */
export interface Prefs {
  width: 'focused' | 'adaptive' | 'full';
  density: 'comfortable' | 'compact';
  codeWrap: 'off' | 'auto' | 'on';
}

export interface RecentChatItem {
  id: string;
  title: string;
  updated: number;
  busy?: boolean;
  waiting?: boolean;
  archived?: boolean;
}

export interface CacheStats {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ContextView {
  measured: number;
  limit: number;
  trigger?: number;
  /** Set when the reading was taken with another model than the one now selected. */
  measuredWith?: string;
  cost?: number;
  /** Historical compaction has occurred on this session (or compacted with no new measurement yet). */
  compacted?: boolean;
  /** Preserved from an earlier step because a newer refresh had no measurement. */
  stale?: boolean;
  /** Provider did not report context accounting for this session. */
  unavailable?: boolean;
  /** Observed cache accounting from OpenCode's contextUsage. */
  cache?: {
    last?: CacheStats;
    session?: CacheStats;
  };
}

export interface ScheduledView {
  stop?: import('./schedule').StopCondition;
  repeat?: RepeatMinutes;
  id: string;
  revision: string;
  text: string;
  at: number;
  status: ScheduledStatus;
  messageID?: string;
  note?: string;
  /** It may already have arrived, so it can only be retried or dismissed. */
  uncertain?: boolean;
  submittedAt?: number;
}

export type ScheduledAction = 'sendNow' | 'cancel' | 'restore' | 'dismiss' | 'pause' | 'resume';

export type DiffScope = 'session' | 'loaded' | 'turn';

export interface SessionChangesSummary {
  files: number;
  added: number;
  removed: number;
  scope: DiffScope;
}

export type SubagentStatus = 'waiting' | 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown';

export interface SubagentView {
  id: string;
  title: string;
  agent?: string;
  model?: string;
  status: SubagentStatus;
  startedAt?: number;
  endedAt?: number;
  waiting?: 'permission' | 'question' | 'both';
  parentID: string;
  /** OpenCode is waiting to try its request again. */
  retry?: RetryView;
  /** Why it failed, when that was seen happening. */
  failure?: string;
  /** What it waits for, or failed on, is confirmed provider congestion. */
  congested?: boolean;
}

export interface RetryView {
  attempt?: number;
  at?: number;
  reason: string;
}

export interface ViewState {
  /** Prompts scheduled for this chat. */
  scheduled?: ScheduledView[];
  context?: ContextView;
  /** Files the last turn changed. */
  changedFiles?: number;
  /** Session-attributed line and file change summary from OpenCode. */
  changes?: SessionChangesSummary;
  /** True when OpenCode could not retrieve session diffs. */
  changesUnavailable?: boolean;
  /** Explanation when session-level diff attribution is unavailable (e.g. non-Git parent workspace). */
  changesAttributionNote?: string;
  /** Bookmarked assistant responses for this chat, stored locally in workspaceState. */
  bookmarks?: BookmarkEntry[];
  /** Subagents of this chat that are running. */
  agentsRunning?: number;
  /** Subagents of this chat that are waiting on a permission or question. */
  agentsWaiting?: number;
  /** Running subagents of this chat whose request OpenCode is waiting to try again. */
  agentsRetrying?: number;
  /** Changes whenever what is known of any subagent's retries or failure does. */
  agentsNews?: number;
  /** Total known subagents of this chat (including completed). */
  agentsTotal?: number;
  /** Subagents that failed since this view opened and whose list has not been opened since. */
  agentsFailed?: number;
  /** True when every known subagent finished successfully. */
  agentsDone?: boolean;
  connection: { status: 'connecting' | 'ready' | 'error' | 'noWorkspace'; message?: string };
  sessionID?: string;
  parentSessionID?: string;
  title?: string;
  /** Epoch ms of the last recorded session activity (idle or updated time). */
  lastActivityAt?: number;
  busy: boolean;
  /** Present while OpenCode is actively waiting to retry a failed step. */
  retry?: RetryView;
  /** Opt-in recovery state for this conversation after confirmed upstream provider congestion. */
  recovery?: CongestionRecoveryView;
  /** True when reconnected/restarted into an active execution before new step output arrives. */
  continuingAfterRestart?: boolean;
  selection: {
    agent?: string;
    model?: string;
    /** Model display name without variant suffix, for separate Model and Reasoning chips. */
    modelName?: string;
    modelDetail?: string;
    source?: string;
    variant?: string;
    hasVariants: boolean;
    warnings: string[];
  };
  queued: InboxPending[];
  /** `mime` lets a picture be shown before it is sent; `opens` marks a file that can be opened in the editor. */
  attachments: { id: string; name: string; mime?: string; opens?: boolean }[];
  permissions: PermissionView[];
  forms: FormView[];
  hasEarlier: boolean;
  /** Set when the running OpenCode is newer than what Ignition was tested with. */
  versionNote?: { tone: 'info' | 'warning'; text: string };
  /** OpenCode is summarizing earlier messages. */
  compacting?: boolean;
  /** What typing `/` offers. */
  slash?: SlashEntry[];
  blocked?: BlockedView;
}

export type HostMessage =
  | { type: 'state'; state: ViewState }
  | { type: 'transcript'; items: ItemView[] }
  | { type: 'item'; item: ItemView }
  /** More text for one part of an item already sent, so a streaming reply is not resent whole. */
  | { type: 'append'; itemID: string; key: string; text: string }
  | { type: 'draft'; text: string }
  /** Text to insert at the cursor. */
  | { type: 'typed'; text: string }
  /** `requestID` marks a failed reply to one permission request or question. */
  | { type: 'error'; text: string; requestID?: string }
  /** The user backed out of an answer: the card is usable again, and nothing went wrong. */
  | { type: 'unanswered'; requestID: string }
  | { type: 'focus' }
  /** OpenCode is working on this chat, also where nothing on screen changes, such as while a long tool call is written. */
  | { type: 'active' }
  /** The answer to `schedulePrompt`: an `error` keeps the dialog open. */
  | { type: 'scheduled'; error?: string; createdSessionID?: string }
  /** Opens the dialog on an existing scheduled prompt. */
  | { type: 'editScheduled'; id: string }
  /** Replaces the composer's text, when a chat moves to another view. */
  | { type: 'setDraft'; text: string }
  | { type: 'prefs'; prefs: Prefs }
  | { type: 'copied'; copyID: string; ok: boolean; error?: string }
  | { type: 'renamed'; ok: boolean; error?: string }
  | { type: 'recentChats'; items: RecentChatItem[]; more: boolean; query: string; scope: 'loaded' | 'server'; error?: string; disconnected?: boolean }
  | { type: 'subagents'; sessionID: string; items: SubagentView[]; error?: string; disconnected?: boolean }
  | { type: 'revealBookmark'; key: string; unavailable?: boolean; error?: string }
  /** The pictures a message carries, as data URLs in the order of its files; null where there is nothing to show. */
  | { type: 'attachments'; itemID: string; images: (string | null)[] };

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'send'; text: string; delivery?: Delivery }
  | { type: 'stop' }
  /** Explicit per-conversation opt-in for recovery after confirmed upstream provider congestion. */
  | { type: 'setCongestionRecovery'; enabled: boolean }
  /** Immediate cancel during a recovery wait. */
  | { type: 'cancelCongestionRecovery' }
  | { type: 'dismissCongestionRecovery' }
  /** `sessionID` is the chat the dialog named; `id` changes one already scheduled. */
  | ({ type: 'schedulePrompt'; text: string; at: number; repeat?: RepeatMinutes; start?: RepeatStart; stop?: import('./schedule').StopCondition } & ({ sessionID: string; id: string; revision: string } | { sessionID?: string; id?: never; revision?: never }))
  | { type: 'scheduledAction'; action: ScheduledAction; id: string; revision: string }
  /** The dialog is open on this scheduled prompt; without an `id`, it has closed. */
  | { type: 'editingScheduled'; id?: string }
  | { type: 'retry' }
  | { type: 'openSettings' }
  | { type: 'showLog' }
  | { type: 'draftChanged'; text: string }
  | { type: 'showChanges' }
  | { type: 'compact' }
  | { type: 'copyDiagnostics' }
  | { type: 'pickAgent' }
  | { type: 'pickModel' }
  | { type: 'pickVariant' }
  | { type: 'attach' }
  | { type: 'mention' }
  | { type: 'attachData'; name: string; dataUrl: string }
  /** A dropped or pasted file the webview did not even read because it is over the size limit. */
  | { type: 'attachTooLarge'; name: string }
  | { type: 'removeAttachment'; id: string }
  | { type: 'addSkill'; id: string }
  /** Asks for the pictures of a message on screen. Names the message only, never a path. */
  | { type: 'loadAttachments'; itemID: string }
  /** Opens one document: of a message on screen by position, or waiting in the message box by its id. Never a path. */
  | { type: 'openAttachment'; itemID: string; index: number }
  /** `restore` puts the message back in the composer. */
  | { type: 'removeQueued'; id: string; restore?: boolean }
  | { type: 'promoteQueued'; id: string }
  | { type: 'loadEarlier' }
  | { type: 'refreshChat' }
  | { type: 'openChatFolder' }
  | { type: 'startNewChat' }
  | { type: 'renameChat'; title: string }
  | { type: 'listRecentChats'; query?: string }
  | { type: 'loadOlderRecentChats' }
  | { type: 'listSubagents' }
  /** Puts a message about a failed subagent into the composer. Nothing is sent. */
  | { type: 'draftRedelegation'; sessionID: string }
  | { type: 'toggleBookmark'; key: string; messageID: string; partKey: string; preview: string; at?: number }
  | { type: 'removeBookmark'; key: string }
  | { type: 'jumpToBookmark'; key: string }
  | { type: 'openChat'; sessionID: string }
  /** For a message whose delivery could not be confirmed. */
  | { type: 'checkSubmission' }
  | { type: 'resendSubmission' }
  | { type: 'discardSubmission' }
  | { type: 'copy'; text: string; copyID?: string }
  | { type: 'copyResponse'; itemID: string; copyID?: string }
  | { type: 'insert'; text: string }
  | { type: 'openFile'; path: string }
  | { type: 'openLink'; url: string }
  | { type: 'permissionReply'; requestID: string; decision: 'once' | 'session' | 'always' | 'reject'; message?: string }
  | { type: 'formReply'; formID: string; answer: Record<string, string | number | boolean | string[]> }
  | { type: 'formCancel'; formID: string };

/** Largest pasted or dropped file, in data-URL characters (about 8 MiB of content). */
export const MAX_DATA_URL = 11_000_000;
/** A file or selection is measured before it is encoded. */
export const MAX_FILE_BYTES = 8_000_000;
/** Most files and pastes one message can carry, and the most data-URL characters they may add up to. */
export const MAX_ATTACHMENTS = 20;
export const MAX_ATTACHMENT_TOTAL = 24_000_000;
/** Longest message text, and longest path, the host accepts from a webview. */
export const MAX_TEXT = 2_000_000;
export const MAX_PATH = 1000;
