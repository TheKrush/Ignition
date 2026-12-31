// The scheduling dialog and the cards for prompts scheduled in this chat.
import { useEffect, useRef, useState } from 'preact/hooks';
import type { HostMessage, ScheduledView, ViewState } from '../core/protocol';
import { MAX_SCHEDULED_TEXT, MAX_REPEAT, REPEAT_MINUTES, repeatLabel, validRepeat, type RepeatStart } from '../core/schedule';
import type { ScheduledAction } from '../core/protocol';
import { post } from './vscode';
import { until } from './schedule-clock';

export function PencilIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        stroke-width="1.2"
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M11.3 2.2a1.4 1.4 0 0 1 2 2L5.6 11.9l-2.9.8.8-2.9 7.8-7.6Z"
      />
    </svg>
  );
}

export function ClockIcon() {
  return (
    <svg class="clock" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4.5 1.5v2M9.5 1.5v2M2.5 5.5h9M7 13.5H3A1.5 1.5 0 0 1 1.5 12V4A1.5 1.5 0 0 1 3 2.5h8A1.5 1.5 0 0 1 12.5 4v3" />
      <circle cx="11.5" cy="11.5" r="3.25" />
      <path d="M11.5 9.8v1.7l1.1.8" />
    </svg>
  );
}

function useNow(every: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
  return now;
}

const clockTime = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const clockTimeWithZone = (at: number) =>
  new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });

export function whenLabel(at: number, now: number): string {
  const day = new Date(at).toDateString();
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const name =
    day === new Date(now).toDateString()
      ? 'today'
      : day === tomorrow.toDateString()
        ? 'tomorrow'
        : new Date(at).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  return `${name} at ${clockTime(at)}`;
}

const two = (value: number) => String(value).padStart(2, '0');
const dateValue = (date: Date) => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
const timeValue = (date: Date) => `${two(date.getHours())}:${two(date.getMinutes())}`;
/** A whole minute, which is all the time field holds. */
const minuteAfter = (ms: number) => Math.ceil(ms / 60_000) * 60_000;

function atClock(now: number, days: number, hours: number, minutes: number): number {
  const date = new Date(now);
  date.setDate(date.getDate() + days);
  date.setHours(hours, minutes, 0, 0);
  return date.getTime();
}

export function ScheduleDialog({
  state,
  entry,
  draft,
  onClose,
}: {
  state: ViewState;
  /** The prompt being changed, if it is not a new one. */
  entry?: ScheduledView;
  draft: string;
  /** `scheduled` is the text, when it was accepted. */
  onClose: (scheduled?: string) => void;
}) {
  const now = useNow(5000);
  const dialog = useRef<HTMLDialogElement>(null);
  // The chat named when the dialog opened; the host refuses if the tab has moved on since.
  const [sessionID] = useState(state.sessionID!);
  const [editing] = useState(() => entry && { id: entry.id, revision: entry.revision });
  const [text, setText] = useState(entry?.text ?? draft);
  const [recurring, setRecurring] = useState(!!entry?.repeat);
  const initial = entry?.repeat ?? 30;
  const [unit, setUnit] = useState(initial % 1440 === 0 ? 1440 : initial % 60 === 0 ? 60 : 1);
  const [amount, setAmount] = useState(String(initial / unit));
  const [first, setFirst] = useState<RepeatStart | 'date'>(entry?.repeat ? 'keep' : 'interval');
  const repeat = recurring ? Number(amount) * unit : undefined;
  const timed = !recurring || first === 'date';
  const [start] = useState(() => new Date(entry && entry.at > Date.now() ? entry.at : minuteAfter(Date.now() + 3_600_000)));
  const [date, setDate] = useState(dateValue(start));
  const [time, setTime] = useState(timeValue(start));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const at = timed ? new Date(`${date}T${time}`).getTime() : 0;
  const problem = !text.trim()
    ? 'Write the prompt to schedule.'
    : recurring && (!/^\d+$/.test(amount) || !validRepeat(repeat))
      ? 'Choose a whole interval from 5 minutes to 30 days.'
    : timed && !(at > now)
      ? 'Choose a time in the future.'
      : '';

  const submit = () => {
    setSaving(true);
    setError('');
    const message = { type: 'schedulePrompt', sessionID, text, at, repeat, start: timed ? undefined : first as RepeatStart } as const;
    post(editing ? { ...message, ...editing } : message);
  };

  useEffect(() => dialog.current?.showModal(), []);
  // The host holds this prompt back for as long as the dialog is open on it.
  useEffect(() => {
    if (!entry) return;
    post({ type: 'editingScheduled', id: entry.id });
    return () => post({ type: 'editingScheduled' });
  }, [entry?.id]);
  useEffect(() => {
    const listen = (event: MessageEvent<HostMessage>) => {
      if (event.data.type !== 'scheduled') return;
      setSaving(false);
      if (event.data.error) setError(event.data.error);
      else onClose(text);
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [onClose, text]);

  const set = (value: number) => {
    const chosen = new Date(value);
    setDate(dateValue(chosen));
    setTime(timeValue(chosen));
  };
  const shortcuts: [string, () => number][] = [
    ['In 30m', () => minuteAfter(Date.now() + 30 * 60_000)],
    ['In 1h', () => minuteAfter(Date.now() + 3_600_000)],
    ['In 2h', () => minuteAfter(Date.now() + 2 * 3_600_000)],
    ['In 5h', () => minuteAfter(Date.now() + 5 * 3_600_000)],
    ...(atClock(now, 0, 21, 30) > now ? [[`Tonight ${clockTime(atClock(now, 0, 21, 30))}`, () => atClock(Date.now(), 0, 21, 30)] as [string, () => number]] : []),
    [`Tomorrow ${clockTime(atClock(now, 1, 9, 0))}`, () => atClock(Date.now(), 1, 9, 0)],
  ];

  return (
    <dialog
      ref={dialog}
      class="schedule-dialog"
      aria-labelledby="schedule-title"
      onCancel={(event) => (event.preventDefault(), onClose())}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (problem || saving) return;
          submit();
        }}
      >
        <b id="schedule-title">{entry ? 'Change scheduled prompt' : 'Schedule prompt'}</b>
        <div class="muted">
          To: <span class="target">{state.title ?? 'this chat'}</span>
        </div>
        <textarea
          aria-label="Prompt"
          rows={4}
          maxLength={MAX_SCHEDULED_TEXT}
          value={text}
          onInput={(event) => setText((event.target as HTMLTextAreaElement).value)}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !problem && !saving) {
              event.preventDefault();
              submit();
            }
          }}
        />
        {state.attachments.length > 0 && <div class="muted">Attachments are not included. They stay in the message box.</div>}
        <div class="row" role="group" aria-label="Schedule type">
          <label><input type="radio" name="schedule-type" checked={!recurring} onChange={() => setRecurring(false)} /> Once</label>
          <label><input type="radio" name="schedule-type" checked={recurring} onChange={() => setRecurring(true)} /> Recurring</label>
        </div>
        {recurring && <>
          <div class="row">
            <label>Every <input type="number" aria-label="Interval" min={Math.ceil(5 / unit)} max={MAX_REPEAT / unit} step="1" value={amount} onInput={event => setAmount(event.currentTarget.value)} /></label>
            <select aria-label="Interval unit" value={unit} onChange={event => setUnit(Number(event.currentTarget.value))}>
              <option value="1">Minutes</option><option value="60">Hours</option><option value="1440">Days</option>
            </select>
          </div>
          <div class="row">
            {REPEAT_MINUTES.map(minutes => <button type="button" class="chip" key={minutes} aria-pressed={repeat === minutes} onClick={() => {
              setUnit(minutes >= 60 ? 60 : 1);
              setAmount(String(minutes >= 60 ? minutes / 60 : minutes));
            }}>{repeatLabel(minutes, true).slice(6)}</button>)}
          </div>
          <label>First occurrence <select value={first} onChange={event => setFirst(event.currentTarget.value as RepeatStart | 'date')}>
            {entry?.repeat && <option value="keep">{entry.status === 'failed' ? 'Keep blocked' : 'Keep current timetable'}</option>}
            <option value="interval">After the first interval</option>
            <option value="available">As soon as available</option>
            <option value="date">At a specific date and time</option>
          </select></label>
        </>}
        {timed && <>
        <div class="row">
          {shortcuts.map(([label, value]) => (
            <button type="button" class="chip" key={label} onClick={() => set(value())}>
              {label}
            </button>
          ))}
        </div>
        <div class="row">
          <label>
            Date <input type="date" value={date} min={dateValue(new Date(now))} onInput={(event) => setDate((event.target as HTMLInputElement).value)} />
          </label>
          <label>
            Time <input type="time" value={time} onInput={(event) => setTime((event.target as HTMLInputElement).value)} />
          </label>
        </div>
        </>}
        <div role="status">
          {recurring && validRepeat(repeat) && repeatLabel(repeat) + ' · '}
          {first === 'keep' && recurring && entry?.status === 'failed' ? 'Choose a new start to reactivate this schedule.' : timed ? (at > now ? `Due ${whenLabel(at, now)} (${until(at, now)}, ${clockTimeWithZone(at)}).` : '')
            : first === 'keep' && entry ? `Keep ${whenLabel(entry.at, now)}` : first === 'available' ? 'As soon as available' : 'First due one interval after saving'}
        </div>
        <div class="muted">
          Uses this conversation's selected model at the time it is sent
          {state.selection.model ? ` (currently ${state.selection.model})` : ''}.
        </div>
        <div class="muted">
          VS Code must stay open and the computer awake. A busy chat is waited for, never steered. Permission requests still apply.
          {recurring ? ' Repeats until cancelled. After more than 5 minutes away past a due time, missed times are skipped. A blocked send requires your attention.' : ' If away for more than 5 minutes past the due time, the prompt is marked Missed.'}
        </div>
        {(error || (problem && text.trim())) && (
          <div class="notice error" role="alert">
            {error || problem}
          </div>
        )}
        <div class="row end">
          <button type="button" onClick={() => onClose()}>
            Cancel
          </button>
          <button type="submit" class="primary" disabled={!!problem || saving}>
            {entry ? 'Save schedule' : 'Schedule Prompt'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

const TITLES: Record<ScheduledView['status'], string> = {
  pending: 'Scheduled',
  waiting: 'Queued behind active work',
  sending: 'Dispatching...',
  submitted: 'Sent',
  missed: 'Missed',
  cancelled: 'Cancelled',
  failed: 'Blocked / Not sent',
  paused: 'Paused',
};

export function ScheduledPendingCard({
  entry,
  now,
  expanded,
  onToggleExpand,
  onEdit,
}: {
  entry: ScheduledView;
  now: number;
  expanded: boolean;
  onToggleExpand: () => void;
  onEdit: (id: string) => void;
}) {
  const { status, uncertain } = entry;
  const stopped = status === 'missed' || status === 'failed';
  const unresolved = status === 'sending' && uncertain;
  const title =
    unresolved || (uncertain && stopped)
      ? 'Outcome unknown'
      : status === 'pending' && entry.at <= now
        ? 'Due'
        : TITLES[status];
  const when = status === 'pending' ? `${whenLabel(entry.at, now)} · ${until(entry.at, now)}` : whenLabel(entry.at, now);
  const longText = entry.text.length > 90 || entry.text.includes('\n');
  const detail =
    entry.note ?? (status === 'waiting' ? 'Queued behind active work. It will not be sent as a steer.' : undefined);
  const sendAction = (action: ScheduledAction) =>
    post({ type: 'scheduledAction', action, id: entry.id, revision: entry.revision });
  const act = (name: ScheduledAction, label: string) => (
    <button type="button" class="link" onClick={() => sendAction(name)}>
      {label}
    </button>
  );

  return (
    <div class={`queued is-scheduled status-${status}${expanded ? ' expanded' : ''}`}>
      <span class="tag schedule" title={`Scheduled for ${whenLabel(entry.at, now)} (${clockTimeWithZone(entry.at)})`}>
        <ClockIcon />
        <span>
          {entry.repeat ? `${repeatLabel(entry.repeat, true)} · ${status === 'pending' && entry.at > now ? 'Next ' + until(entry.at, now) : title}` : `${title} · ${when}`}
        </span>
      </span>
      <span class="text" title={entry.text}>
        {entry.text}
      </span>
      {longText && (
        <button type="button" class="link" aria-expanded={expanded} onClick={onToggleExpand}>
          {expanded ? 'Less' : 'More'}
        </button>
      )}
      {!entry.repeat && (status === 'pending' || stopped) && act('sendNow', stopped ? 'Retry now' : 'Send now')}
      {entry.repeat && !uncertain && status !== 'sending' && (
        <>
          {status === 'paused' ? act('resume', 'Resume') : act('pause', 'Pause')}
          {act('cancel', 'Cancel recurrence')}
        </>
      )}
      {(unresolved || (entry.repeat && stopped && uncertain)) && act('sendNow', 'Check delivery')}
      {status !== 'sending' && status !== 'submitted' && status !== 'cancelled' && !uncertain && (
        <button
          type="button"
          class="pending-edit"
          aria-label="Edit scheduled prompt"
          title="Edit scheduled prompt"
          onClick={() => onEdit(entry.id)}
        >
          <PencilIcon />
        </button>
      )}
      {status === 'cancelled' && act('restore', 'Restore')}
      {!entry.repeat && (status === 'pending' || status === 'waiting') && (
        <button
          type="button"
          aria-label="Cancel scheduled prompt"
          title="Cancel scheduled prompt"
          onClick={() => sendAction('cancel')}
        >
          ×
        </button>
      )}
      {(!entry.repeat || uncertain) && (stopped || status === 'cancelled') && (
        <button
          type="button"
          aria-label="Dismiss scheduled prompt"
          title="Dismiss scheduled prompt"
          onClick={() => sendAction('dismiss')}
        >
          ×
        </button>
      )}
      {detail && (
        <div class="pending-detail" role="status">
          {detail}
        </div>
      )}
    </div>
  );
}
