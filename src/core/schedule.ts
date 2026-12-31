// Scheduled prompts: what is stored and the rules for reading and trimming it.
import type { ModelRef } from './models';

/** A prompt later than this is not sent without the user saying so. */
export const GRACE_MS = 5 * 60_000;
export const MAX_SCHEDULED_TEXT = 100_000;
export const MAX_HORIZON_MS = 366 * 86_400_000;
/** Most prompts waiting to be sent at once. */
export const MAX_ACTIVE = 50;
const MAX_FINISHED = 50;
const KEEP_FINISHED_MS = 7 * 86_400_000;

const STATUSES = ['pending', 'waiting', 'sending', 'submitted', 'missed', 'cancelled', 'failed', 'paused'] as const;
export const REPEAT_MINUTES = [5, 10, 15, 30, 60, 180] as const;
export const MAX_REPEAT = 30 * 1440;
export type RepeatMinutes = number;
export type RepeatStart = 'interval' | 'available' | 'keep';
export interface StopCondition {
  marker: string;
  append: boolean;
}

export function validStop(value: unknown): value is StopCondition {
  const stop = value as Partial<StopCondition> | null;
  return typeof stop?.append === 'boolean' && typeof stop.marker === 'string' &&
    stop.marker.length <= 64 && /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(stop.marker);
}

export function stopInstruction(marker: string): string {
  return `When the stopping conditions defined in this prompt are met, include ${marker} on its own line in your final response.`;
}
export function validRepeat(value: unknown): value is RepeatMinutes {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 5 && value <= MAX_REPEAT;
}

export function repeatLabel(minutes: number, compact = false): string {
  const unit = minutes % 1440 === 0 ? 'day' : minutes % 60 === 0 ? 'hour' : 'minute';
  const count = minutes / (unit === 'day' ? 1440 : unit === 'hour' ? 60 : 1);
  return `Every ${count}${compact ? unit[0] : ' ' + unit + (count === 1 ? '' : 's')}`;
}

export function firstOccurrence(at: number, repeat: number | undefined, start: RepeatStart | undefined, now: number): number {
  if (start === 'available') return now;
  return start === 'interval' && repeat ? now + repeat * 60_000 : at;
}

/** First grid point strictly after now. Never iterate through a backlog. */
export function nextOccurrence(at: number, minutes: RepeatMinutes, now: number): number {
  const interval = minutes * 60_000;
  return at + Math.max(0, Math.floor((now - at) / interval) + 1) * interval;
}
export type ScheduledStatus = (typeof STATUSES)[number];

export interface ScheduledRoute {
  agent: string;
  model: ModelRef;
}

export interface ScheduleRevision {
  id: string;
  revision: string;
}

export interface ScheduledPrompt {
  id: string;
  sessionID: string;
  /** The chat's title when scheduled, for lists shown while it is not open. */
  title: string;
  /** The workspace folder it was scheduled in. It is only ever sent from there. */
  directory: string;
  text: string;
  at: number;
  status: ScheduledStatus;
  updatedAt: number;
  /** Replaced by every persisted state transition, including edits and delivery claims. */
  revision?: string;
  /** The execution route approved for this conversation. Absent in pre-authorization schedules. */
  route?: ScheduledRoute;
  /** An explicit retry uses the same id and checks for evidence of prior acceptance. */
  messageID?: string;
  /** A send was made and it is not known whether it arrived. */
  uncertain?: boolean;
  /** Why it was missed or failed. */
  note?: string;
  submittedAt?: number;
  repeat?: RepeatMinutes;
  stop?: StopCondition;
  /** Last accepted occurrence may still be in OpenCode's inbox. */
  previousID?: string;
}

const finished = (entry: ScheduledPrompt) => entry.status === 'submitted' || entry.status === 'cancelled';

export const isActive = (entry: ScheduledPrompt) => !finished(entry);

/** Why a prompt cannot be scheduled, or undefined when it can. */
export function scheduleError(text: string, at: number, now: number, allowDue = false): string | undefined {
  if (!text.trim()) return 'Write the prompt to schedule.';
  if (text.length > MAX_SCHEDULED_TEXT) return 'That prompt is too long to schedule.';
  if (!Number.isFinite(at) || (!allowDue && at <= now)) return 'Choose a time in the future.';
  if (at > now + MAX_HORIZON_MS) return 'Choose a time within the next year.';
  return undefined;
}

/** Drops old finished entries. Anything still to be sent or looked at is kept. */
export function prune<T extends ScheduledPrompt>(entries: readonly T[], now: number): T[] {
  const recent = entries
    .filter((entry) => finished(entry) && now - entry.updatedAt < KEEP_FINISHED_MS)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_FINISHED);
  const keep = new Set(recent);
  return entries.filter((entry) => !finished(entry) || keep.has(entry));
}

/** Reads stored data, dropping whatever is malformed or repeated. */
export function readSchedules(raw: unknown): ScheduledPrompt[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const text = (value: unknown): value is string => typeof value === 'string' && value !== '';
  const time = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  return (raw as unknown[]).flatMap((value) => {
    const entry = value as Partial<ScheduledPrompt> | null;
    if (!entry || !text(entry.id) || !text(entry.sessionID) || !text(entry.directory) || !text(entry.text)) return [];
    if (!time(entry.at) || !time(entry.updatedAt) || !STATUSES.includes(entry.status!) || seen.has(entry.id)) return [];
    if (entry.repeat !== undefined && (!validRepeat(entry.repeat) || !Number.isSafeInteger(entry.at) || entry.at < 0 || entry.at > 8640000000000000)) return [];
    if (entry.status === 'paused' && !entry.repeat) return [];
    if (entry.stop !== undefined && (!entry.repeat || !validStop(entry.stop))) return [];
    if (entry.previousID !== undefined && (!entry.repeat || !text(entry.previousID))) return [];
    seen.add(entry.id);
    const route = entry.route;
    const model = route?.model;
    return [
      {
        id: entry.id,
        sessionID: entry.sessionID,
        title: typeof entry.title === 'string' ? entry.title : '',
        directory: entry.directory,
        text: entry.text,
        at: entry.at,
        status: entry.status!,
        ...(entry.repeat ? { repeat: entry.repeat } : {}),
        ...(entry.stop ? { stop: { marker: entry.stop.marker, append: entry.stop.append } } : {}),
        ...(entry.previousID ? { previousID: entry.previousID } : {}),
        updatedAt: entry.updatedAt,
        ...(text(entry.revision) ? { revision: entry.revision } : {}),
        ...(text(route?.agent) && text(model?.providerID) && text(model?.id) && (model.variant === undefined || text(model.variant))
          ? { route: { agent: route.agent, model: { providerID: model.providerID, id: model.id, variant: model.variant } } }
          : {}),
        ...(text(entry.messageID) ? { messageID: entry.messageID } : {}),
        ...(entry.uncertain === true ? { uncertain: true } : {}),
        ...(text(entry.note) ? { note: entry.note } : {}),
        ...(time(entry.submittedAt) ? { submittedAt: entry.submittedAt } : {}),
      },
    ];
  });
}
