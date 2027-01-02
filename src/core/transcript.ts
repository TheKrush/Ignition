// Builds the chat transcript from OpenCode's stored messages and live events.
import { attachmentView, type AttachmentView } from './attachments';
import type { ModelRef } from './models';
import { formatOpenCodeFailure, redactSecrets } from './errors';

// Provider and tool errors can quote a request, credentials included.
const shownError = (message: string | undefined) => (message === undefined ? undefined : redactSecrets(message));

export type ToolStatus = 'pending' | 'running' | 'completed' | 'error';

export interface TextPart {
  type: 'text' | 'reasoning';
  key: string;
  text: string;
  /** How long a finished thought took, from OpenCode's record. */
  ms?: number;
}

export interface ToolPart {
  type: 'tool';
  key: string;
  name: string;
  status: ToolStatus;
  input: Record<string, unknown>;
  output?: string;
  error?: string;
  /** How long a finished call ran, from OpenCode's record. */
  ms?: number;
  /** It did not run: the user declined it, or a permission rule blocked it. */
  denied?: 'declined' | 'blocked';
  /** The exit code of a command that did not end with zero. */
  exit?: number;
  /** The size of what came back, such as "136 lines" or "+12 −3". Only set when OpenCode reported all of it. */
  result?: string;
}

export type Part = TextPart | ToolPart;

export interface UserItem {
  kind: 'user';
  id: string;
  text: string;
  files: AttachmentView[];
  /** When OpenCode received it. */
  at?: number;
  /** `provider/model#variant` that Ignition asked for when it sent this message. */
  requested?: string;
}

export interface AssistantItem {
  kind: 'assistant';
  id: string;
  agent: string;
  model: ModelRef;
  parts: Part[];
  error?: string;
  done: boolean;
  /** When OpenCode says the step started and finished, once it has stored both. */
  startedAt?: number;
  endedAt?: number;
}

export interface NoticeItem {
  kind: 'notice';
  id: string;
  text: string;
  tone: 'info' | 'error';
  /** Set on the notice that records how a turn ended. */
  outcome?: 'failed' | 'interrupted';
  at?: number;
  /** On a congestion recovery line: how often the turn was continued there, and the failures it got past. */
  recovered?: { times: number; errors: string[] };
}

export type Item = UserItem | AssistantItem | NoticeItem;

const MAX_OUTPUT = 4000;

type Data = Record<string, any>;

/** The time between two recorded moments, when OpenCode recorded both. */
function took(time: Data | undefined): { ms?: number } {
  const from = time?.ran ?? time?.created;
  return typeof from === 'number' && typeof time?.completed === 'number' && time.completed >= from ? { ms: time.completed - from } : {};
}

function clip(text: string): string {
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n[${text.length - MAX_OUTPUT} more characters]` : text;
}

function toolOutput(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((entry: Data) => (entry.type === 'text' ? entry.text : `[file ${entry.name ?? entry.mime}]`))
    .join('\n');
  return text ? clip(text) : undefined;
}

export const DECLINED = /\buser declined\b/i;

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const whole = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** How much a finished call returned or changed, from OpenCode's own counts. Nothing is said about cut output. */
function resultSize(name: string, content: unknown, metadata: Data): string | undefined {
  const files: Data[] = Array.isArray(metadata.files) ? metadata.files : [];
  if (files.length) {
    if (!files.every((file) => whole(file?.additions) && whole(file?.deletions))) return undefined;
    const sum = (key: string) => files.reduce((total, file) => total + file[key], 0);
    return `${files.length > 1 ? `${files.length} files · ` : ''}+${sum('additions')} −${sum('deletions')}`;
  }
  // Cut short, or not known to be complete.
  if (metadata.truncated !== false) return undefined;
  if (name === 'grep' && whole(metadata.matches)) return plural(metadata.matches, 'match', 'matches');
  if (name === 'glob' && whole(metadata.count)) return plural(metadata.count, 'file');
  // The first entry is what the command printed; notes about how it ended come after it.
  const output = name === 'shell' && Array.isArray(content) && content[0]?.type === 'text' ? String(content[0].text ?? '') : '';
  if (!output.trim() || output.startsWith('(no output')) return undefined;
  return plural(output.replace(/\r?\n$/, '').split('\n').length, 'line');
}

/** What a call's row says beside its name, the same for a stored call and a live event. */
function toolFacts(name: string, { content, error, metadata }: Data): Pick<ToolPart, 'denied' | 'exit' | 'result'> {
  if (error) {
    const denied = DECLINED.test(String(error.message ?? '')) ? 'declined' : error.type === 'permission.rejected' ? 'blocked' : undefined;
    return denied ? { denied } : {};
  }
  const known: Data = typeof metadata === 'object' && metadata ? metadata : {};
  const result = resultSize(name, content, known);
  return {
    ...(typeof known.exit === 'number' && known.exit !== 0 ? { exit: known.exit } : {}),
    ...(result ? { result } : {}),
  };
}

export function userItem(id: string, payload: Data): UserItem {
  const requested = payload.metadata?.ignition?.requested;
  return {
    kind: 'user',
    id,
    text: String(payload.text ?? ''),
    files: (payload.files ?? []).map(attachmentView),
    ...(typeof payload.time?.created === 'number' ? { at: payload.time.created } : {}),
    ...(typeof requested === 'string' ? { requested } : {}),
  };
}

/** One stored message, or `undefined` for kinds the chat does not show. */
export function fromMessage(message: Data): Item | undefined {
  switch (message.type) {
    case 'user':
      return userItem(message.id, message);
    case 'assistant': {
      const counts = { text: 0, reasoning: 0 };
      const parts: Part[] = (message.content ?? []).map((part: Data): Part => {
        if (part.type === 'tool') {
          const state = part.state ?? {};
          return {
            type: 'tool',
            key: `tool:${part.id}`,
            name: part.name,
            status: state.status === 'streaming' ? 'pending' : state.status,
            input: typeof state.input === 'object' && state.input ? state.input : {},
            output: toolOutput(state.content),
            error: shownError(state.error?.message),
            ...toolFacts(part.name, state),
            ...took(part.time),
          };
        }
        const type = part.type as 'text' | 'reasoning';
        return { type, key: `${type}:${counts[type]++}`, text: part.text, ...(type === 'reasoning' ? took(part.time) : {}) };
      });
      return {
        kind: 'assistant',
        id: message.id,
        agent: message.agent,
        model: message.model,
        parts,
        error: message.error ? formatOpenCodeFailure(message.error) : undefined,
        done: message.time?.completed !== undefined,
        ...(typeof message.time?.created === 'number' ? { startedAt: message.time.created } : {}),
        ...(typeof message.time?.completed === 'number' ? { endedAt: message.time.completed } : {}),
      };
    }
    case 'idle':
      if (message.outcome === 'failed') {
        return {
          kind: 'notice',
          id: message.id,
          tone: 'error',
          outcome: 'failed',
          text: message.error ? formatOpenCodeFailure(message.error) : 'The turn failed.',
          ...(typeof message.time?.created === 'number' ? { at: message.time.created } : {}),
        };
      }
      return message.outcome === 'interrupted'
        ? {
            kind: 'notice',
            id: message.id,
            tone: 'info',
            outcome: 'interrupted',
            text: 'Stopped.',
            ...(typeof message.time?.created === 'number' ? { at: message.time.created } : {}),
          }
        : undefined;
    case 'compaction':
      return { kind: 'notice', id: message.id, tone: 'info', text: 'Earlier messages were compacted.' };
    case 'skill':
      return { kind: 'notice', id: message.id, tone: 'info', text: `Skill loaded: ${message.name}` };
    case 'synthetic':
      // Added by OpenCode, such as what a subagent reported back. Only its short label is shown.
      return message.description ? { kind: 'notice', id: message.id, tone: 'info', text: String(message.description) } : undefined;
    case 'shell':
      return { kind: 'notice', id: message.id, tone: 'info', text: `Shell: ${message.command ?? ''}` };
    default:
      return undefined;
  }
}

/**
 * How long a whole response took, from its first step starting to its last one finishing, so it
 * includes tools and time spent waiting for an answer. Undefined unless OpenCode recorded every step.
 */
export function responseDuration(steps: readonly Item[], turnStartedAt?: number): number | undefined {
  const times = steps.flatMap((item) => (item.kind === 'assistant' ? [item] : []));
  const terminalAt = steps
    .flatMap((item) => (item.kind === 'notice' && item.outcome && item.at !== undefined ? [item.at] : []))
    .pop();
  if (!times.length) return undefined;
  if (times.some((item) => item.startedAt === undefined || item.endedAt === undefined)) {
    if (turnStartedAt !== undefined && terminalAt !== undefined && terminalAt >= turnStartedAt) {
      return terminalAt - turnStartedAt;
    }
    return undefined;
  }
  const firstStart = times[0].startedAt!;
  const start = turnStartedAt !== undefined ? Math.min(turnStartedAt, firstStart) : firstStart;
  const lastEnd = times[times.length - 1].endedAt!;
  const end = terminalAt !== undefined ? Math.max(lastEnd, terminalAt) : lastEnd;
  return end >= start ? end - start : undefined;
}

export type Block =
  | { kind: 'text'; key: string; part: TextPart; final: boolean }
  /** Thinking and tool calls between two pieces of reply text, across steps. */
  | { kind: 'activity'; key: string; parts: (TextPart | ToolPart)[]; live: boolean; failed: number; denied: number; exits: number }
  | { kind: 'error'; key: string; text: string };

/** `running`: the chat is busy and this is its latest reply, so more may follow between steps. */
export function responseBlocks(steps: readonly AssistantItem[], running = false): Block[] {
  const blocks: Block[] = [];
  for (const step of steps) {
    for (const part of step.parts) {
      const key = `${step.id}:${part.key}`;
      if (part.type !== 'tool' && !part.text) continue;
      if (part.type === 'text') {
        blocks.push({ kind: 'text', key, part, final: step.done });
        continue;
      }
      let last = blocks[blocks.length - 1];
      if (last?.kind !== 'activity') {
        last = { kind: 'activity', key, parts: [], live: false, failed: 0, denied: 0, exits: 0 };
        blocks.push(last);
      }
      // Part keys restart with each step, and a group can span several.
      last.parts.push({ ...part, key });
      if (part.type === 'tool') {
        if (part.denied) last.denied++;
        else if (part.status === 'error') last.failed++;
        else if (part.exit !== undefined) last.exits++;
        if (part.status === 'running' || part.status === 'pending') last.live = true;
      }
    }
    if (step.error) blocks.push({ kind: 'error', key: `${step.id}:error`, text: step.error });
  }
  // What the latest unfinished step is doing is still going on.
  const tail = blocks[blocks.length - 1];
  if (tail?.kind === 'activity' && (running || !steps[steps.length - 1].done)) tail.live = true;
  return blocks;
}

/** One line for a group of thinking and tool calls, such as "Thought for 2.4s · read ×2 · bash". */
export function activitySummary(parts: readonly (TextPart | ToolPart)[], duration: (ms: number) => string): string {
  const thoughts = parts.filter((part) => part.type !== 'tool') as TextPart[];
  const tools = new Map<string, number>();
  for (const part of parts) if (part.type === 'tool') tools.set(part.name, (tools.get(part.name) ?? 0) + 1);
  const ms = thoughts.reduce((total, part) => total + (part.ms ?? 0), 0);
  return [
    ...(thoughts.length ? [thoughts.every((part) => part.ms !== undefined) ? `Thought for ${duration(ms)}` : 'Thinking'] : []),
    ...[...tools].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)),
  ].join(' · ');
}

export class Transcript {
  private items: Item[] = [];

  list(): readonly Item[] {
    return this.items;
  }

  reset(messages: Data[] = []): void {
    this.items = messages.map(fromMessage).filter((item): item is Item => !!item);
  }

  /**
   * Replaces the newest page and keeps anything older that was already loaded.
   * Returns whether older items were kept; if not, the page is all there is.
   */
  refresh(messages: Data[]): boolean {
    const next = messages.map(fromMessage).filter((item): item is Item => !!item);
    const first = next.length ? this.items.findIndex((item) => item.id === next[0].id) : -1;
    this.items = first > 0 ? [...this.items.slice(0, first), ...next] : next;
    return first > 0;
  }

  prepend(messages: Data[]): void {
    const older = messages.map(fromMessage).filter((item): item is Item => !!item);
    const known = new Set(this.items.map((item) => item.id));
    this.items = [...older.filter((item) => !known.has(item.id)), ...this.items];
  }

  /** Inserts or replaces an item and returns the stored copy. */
  upsert(item: Item): Item {
    const index = this.items.findIndex((existing) => existing.id === item.id);
    if (index < 0) this.items.push(item);
    else this.items[index] = item;
    return item;
  }

  private assistant(id: string): AssistantItem | undefined {
    const item = this.items.find((existing) => existing.id === id);
    return item?.kind === 'assistant' ? item : undefined;
  }

  /** Applies a `session.*` streaming event and returns the changed item, if any. */
  apply(type: string, data: Data): Item | undefined {
    if (type === 'session.step.started') {
      const previous = this.assistant(data.assistantMessageID);
      return this.upsert({
        kind: 'assistant',
        id: data.assistantMessageID,
        agent: data.agent,
        model: data.model,
        parts: previous?.parts ?? [],
        done: false,
      });
    }
    const current = data.assistantMessageID ? this.assistant(data.assistantMessageID) : undefined;
    if (!current) return undefined;
    const item: AssistantItem = { ...current, parts: [...current.parts] };
    const put = (key: string, create: () => Part, change: (part: any) => Part) => {
      const index = item.parts.findIndex((part) => part.key === key);
      if (index < 0) item.parts.push(change(create()));
      else item.parts[index] = change(item.parts[index]);
    };
    const [, group, action, extra] = type.split('.');
    if (group === 'text' || group === 'reasoning') {
      const key = `${group}:${data.ordinal}`;
      put(
        key,
        () => ({ type: group, key, text: '' }),
        (part: TextPart) =>
          action === 'delta' ? { ...part, text: part.text + data.delta } : action === 'ended' ? { ...part, text: data.text } : part,
      );
    } else if (group === 'tool') {
      if (action === 'input' && extra !== 'started') return undefined;
      const key = `tool:${data.id}`;
      put(
        key,
        () => ({ type: 'tool', key, name: data.name ?? 'tool', status: 'pending', input: {} }),
        (part: ToolPart) => {
          if (action === 'called') return { ...part, status: 'running', input: data.input ?? {} };
          if (action === 'success') return { ...part, status: 'completed', output: toolOutput(data.content), ...toolFacts(part.name, data) };
          if (action === 'failed') {
            return { ...part, status: 'error', error: shownError(data.error?.message), output: toolOutput(data.content), ...toolFacts(part.name, data) };
          }
          return part;
        },
      );
    } else if (group === 'step' && action === 'ended') {
      item.done = true;
    } else if (group === 'step' && action === 'failed') {
      item.done = true;
      item.error = data.error ? formatOpenCodeFailure(data.error) : 'The model request failed.';
    } else {
      return undefined;
    }
    return this.upsert(item);
  }

  /** A transcript starting from items already built, to add older pages to without showing them. */
  static of(items: readonly Item[]): Transcript {
    const copy = new Transcript();
    copy.items = [...items];
    return copy;
  }

  /** True when the response containing `id` may begin before the oldest message held here. */
  responseCut(id?: string): boolean {
    let index = id ? this.items.findIndex((item) => item.id === id) : this.items.length - 1;
    while (index >= 0 && this.items[index].kind !== 'user') index--;
    return index < 0;
  }

  /** Markdown of the whole response containing `id`: every step's text, no reasoning or tools. */
  responseMarkdown(id?: string): string {
    let end = id ? this.items.findIndex((item) => item.id === id) : this.items.length - 1;
    while (end >= 0 && this.items[end].kind !== 'assistant') end--;
    if (end < 0) return '';
    let start = end;
    while (start > 0 && this.items[start - 1].kind !== 'user') start--;
    while (end + 1 < this.items.length && this.items[end + 1].kind !== 'user') end++;
    return this.items
      .slice(start, end + 1)
      .flatMap((item) => (item.kind === 'assistant' ? item.parts : []))
      .flatMap((part) => (part.type === 'text' && part.text.trim() ? [part.text.trim()] : []))
      .join('\n\n');
  }
}

/**
 * The text added to `previous` to make `next`, or undefined when anything else changed and the
 * whole item has to be sent again.
 */
export function appended(previous: Item | undefined, next: Item): { key: string; text: string }[] | undefined {
  if (previous?.kind !== 'assistant' || next.kind !== 'assistant') return undefined;
  const { parts: before, ...oldFields } = previous;
  const { parts: after, ...newFields } = next;
  if (before.length !== after.length || !sameFields(oldFields, newFields)) return undefined;
  const additions: { key: string; text: string }[] = [];
  for (let index = 0; index < after.length; index++) {
    const old = before[index];
    const now = after[index];
    if (old === now) continue;
    if ((now.type !== 'text' && now.type !== 'reasoning') || now.type !== old.type || now.key !== old.key) {
      return undefined;
    }
    const { text: oldText, ...oldRest } = old as TextPart;
    const { text: newText, ...newRest } = now as TextPart;
    if (!newText.startsWith(oldText) || !sameFields(oldRest, newRest)) return undefined;
    if (newText.length > oldText.length) additions.push({ key: now.key, text: newText.slice(oldText.length) });
  }
  return additions;
}

function sameFields(a: object, b: object): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key]);
}

/** The webview's side of `appended`: the item with one part's text extended. */
export function applyAppend<T extends Item>(item: T, addition: { itemID: string; key: string; text: string }): T {
  if (item.id !== addition.itemID || item.kind !== 'assistant') return item;
  return {
    ...item,
    parts: (item as AssistantItem).parts.map((part) =>
      part.key === addition.key && (part.type === 'text' || part.type === 'reasoning')
        ? { ...part, text: part.text + addition.text }
        : part,
    ),
  };
}
