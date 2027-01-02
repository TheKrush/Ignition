// The scheduling dialog and the cards for prompts scheduled in this chat.
import type { JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { HostMessage, ScheduledView, ViewState } from '../core/protocol';
import { MAX_SCHEDULED_TEXT, MAX_REPEAT, REPEAT_MINUTES, repeatLabel, validRepeat, type RepeatStart } from '../core/schedule';
import type { ScheduledAction } from '../core/protocol';
import { post } from './vscode';
import { until } from './schedule-clock';
import { stopInstruction, validStop } from '../core/schedule';
import { PendingPreview } from './pending-preview';

export function CloseIcon() {
  return (
    <svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" aria-hidden="true">
      <path d="m3.5 3.5 9 9m0-9-9 9" />
    </svg>
  );
}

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

export function ArrowUpIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
    </svg>
  );
}

export function TrashIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        stroke-width="1.2"
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.7 6.5v4.5M9.3 6.5v4.5"
      />
    </svg>
  );
}

function PauseIcon({ paused }: { paused: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d={paused ? 'M5 3v10l8-5z' : 'M5.5 3v10M10.5 3v10'} />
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
  const prompt = useRef<HTMLTextAreaElement>(null);
  // The chat named when the dialog opened; the host refuses if the tab has moved on since.
  const [sessionID, setSessionID] = useState(state.sessionID);
  const [editing] = useState(() => entry && state.sessionID && { id: entry.id, revision: entry.revision, sessionID: state.sessionID });
  const [text, setText] = useState(entry?.text ?? draft);
  const [recurring, setRecurring] = useState(!!entry?.repeat);
  const [stopping, setStopping] = useState(!!entry?.stop);
  const [marker, setMarker] = useState(entry?.stop?.marker ?? 'JOB_FINISHED');
  const [append, setAppend] = useState(entry?.stop?.append ?? true);
  const stop = recurring && stopping ? { marker, append } : undefined;
  const initial = entry?.repeat ?? 30;
  const [custom, setCustom] = useState(!REPEAT_MINUTES.some(minutes => minutes === initial));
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
    : stop && !validStop(stop) ? 'Use 1–64 letters, digits or _ . : - for the marker. Start with a letter, digit or _.'
    : timed && !(at > now)
      ? 'Choose a time in the future.'
      : '';

  const submitted = useRef<string | undefined>(undefined);
  const submit = () => {
    if (submitted.current !== undefined || problem) return;
    setSaving(true);
    submitted.current = text;
    setError('');
    const message = { type: 'schedulePrompt', sessionID, text, at, repeat, stop, start: timed ? undefined : first as RepeatStart } as const;
    post(editing ? { ...message, ...editing } : message);
  };

  useLayoutEffect(() => {
    dialog.current?.showModal();
    prompt.current?.focus();
  }, []);
  useLayoutEffect(() => {
    const input = prompt.current;
    if (!input) return;
    input.style.height = 'auto';
    // The border counts toward the height but not toward what is scrolled.
    input.style.height = `${input.scrollHeight + input.offsetHeight - input.clientHeight}px`;
  }, [text]);
  // The host holds this prompt back for as long as the dialog is open on it.
  useEffect(() => {
    if (!entry) return;
    post({ type: 'editingScheduled', id: entry.id });
    return () => post({ type: 'editingScheduled' });
  }, [entry?.id]);
  useLayoutEffect(() => {
    const listen = (event: MessageEvent<HostMessage>) => {
      if (event.data.type !== 'scheduled' || submitted.current === undefined) return;
      const saved = submitted.current;
      submitted.current = undefined;
      setSaving(false);
      if (event.data.error) {
        if (!sessionID && event.data.createdSessionID) setSessionID(event.data.createdSessionID);
        setError(event.data.error);
      } else onClose(saved);
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [onClose, sessionID]);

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
      onCancel={(event) => { event.preventDefault(); if (!saving) onClose(); }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (problem || saving) return;
          submit();
        }}
      >
        <header>
          <div>
            <b id="schedule-title">{entry ? 'Edit scheduled prompt' : 'Schedule prompt'}</b>
            <div class="muted target">{state.title ?? (sessionID ? 'This conversation' : 'New conversation')}</div>
          </div>
          <button type="button" class="icon" aria-label="Close schedule dialog" title="Close (Escape)" disabled={saving} onClick={() => onClose()}><CloseIcon /></button>
        </header>
        <div class="schedule-body">
        <label class="timing-label">Prompt
        <textarea
          ref={prompt}
          rows={4}
          disabled={saving}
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
        </label>
        {state.attachments.length > 0 && <div class="muted">Attachments are not included. They stay in the message box.</div>}
        <b>Schedule</b>
        <div class="schedule-type" role="group" aria-label="Schedule type">
          <button type="button" aria-pressed={!recurring} onClick={() => setRecurring(false)}>Once</button>
          <button type="button" aria-pressed={recurring} onClick={() => setRecurring(true)}>Recurring</button>
        </div>
        {recurring && <>
          <div class="row" role="group" aria-label="Repeat interval">
            {REPEAT_MINUTES.map(minutes => <button type="button" class="chip" key={minutes} aria-pressed={!custom && repeat === minutes} onClick={() => {
              setCustom(false);
              setUnit(minutes >= 60 ? 60 : 1);
              setAmount(String(minutes >= 60 ? minutes / 60 : minutes));
            }}>{repeatLabel(minutes, true).slice(6)}</button>)}
            <button type="button" class="chip" aria-pressed={custom} onClick={() => setCustom(true)}>Custom</button>
          </div>
          {custom && <div class="row">
            <label>Every <input type="number" aria-label="Interval" min={Math.ceil(5 / unit)} max={MAX_REPEAT / unit} step="1" value={amount} onInput={event => setAmount(event.currentTarget.value)} /></label>
            <select aria-label="Interval unit" value={unit} onChange={event => setUnit(Number(event.currentTarget.value))}>
              <option value="1">Minutes</option><option value="60">Hours</option><option value="1440">Days</option>
            </select>
          </div>}
          <label class="timing-label">{entry ? 'Next run' : 'First run'} <select value={first} onChange={event => setFirst(event.currentTarget.value as RepeatStart | 'date')}>
            {entry?.repeat && <option value="keep">{entry.status === 'failed' ? 'Keep blocked' : `Keep existing (${whenLabel(entry.at, now)})`}</option>}
            <option value="interval">After the first interval</option>
            <option value="available">As soon as available</option>
            <option value="date">At a specific date and time</option>
          </select></label>
        </>}
        {recurring && <>
          <label><input type="checkbox" checked={stopping} onChange={() => setStopping(!stopping)} /> Stop recurrence on a response marker</label>
          {stopping && <>
            <label>Stop marker <input type="text" value={marker} maxLength={64} onInput={event => setMarker(event.currentTarget.value)} /></label>
            <label><input type="checkbox" checked={append} onChange={() => setAppend(!append)} /> Append stop instructions when sending</label>
            <div class="muted">Define completion in your prompt. Ignition checks the final answer for the exact marker on its own line.</div>
            {append && validStop(stop) && <div class="muted">{stopInstruction(marker)}</div>}
          </>}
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
        {entry?.status === 'failed' && <div class="notice error" role="status">
          {entry.note ?? 'Delivery is blocked.'} {recurring && first === 'keep' && 'Choose a new start to reactivate this schedule.'}
        </div>}
        <div class="schedule-summary" role="status">
          <b>{recurring && validRepeat(repeat) ? repeatLabel(repeat) + (stop ? ' until stopped or cancelled' : ' until cancelled') : recurring ? 'Recurring' : 'Once'}</b>
          <div>{entry ? 'Next' : 'First run'}: {entry?.status === 'paused' && recurring ? 'Paused until resumed'
            : timed ? (at > now ? whenLabel(at, now) : 'Choose a future time')
            : first === 'keep' && entry ? (entry.status === 'failed' ? 'Blocked' : whenLabel(entry.at, now))
            : first === 'available' ? 'As soon as available' : validRepeat(repeat) ? `${until(now + repeat * 60_000, now)} after saving` : 'Choose an interval'}</div>
          <div>Model: active chat model at send time</div>
          <div title={state.selection.modelDetail}>Currently {state.selection.modelName ?? state.selection.model ?? 'unavailable'}{state.selection.variant && ` · ${state.selection.variant}`}</div>
        </div>
        <div>Keep VS Code open and your computer awake.</div>
        <details>
          <summary>Delivery rules</summary>
          <ul>
            <li>Waits for busy chats and provider retries. Never steers active turns.</li>
            <li>Permission requests still apply.</li>
            <li>{recurring ? 'Runs missed by more than 5 minutes while away are skipped.' : 'A prompt more than 5 minutes late while away is marked Missed.'}</li>
            <li>Blocked delivery requires attention. Changes to the saved agent, model or reasoning effort can hold delivery.</li>
          </ul>
        </details>
        {(error || (problem && text.trim())) && (
          <div class="notice error" role="alert">
            {error || problem}
          </div>
        )}
        </div>
        <footer class="row end">
          <button type="button" disabled={saving} onClick={() => onClose()}>
            Cancel
          </button>
          <button type="submit" class="primary" disabled={!!problem || saving}>
            Save schedule
          </button>
        </footer>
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
  onEdit,
}: {
  entry: ScheduledView;
  now: number;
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
  const detail =
    entry.note ?? (status === 'waiting' ? 'Queued behind active work. It will not be sent as a steer.' : undefined);
  const sendAction = (action: ScheduledAction) =>
    post({ type: 'scheduledAction', action, id: entry.id, revision: entry.revision });
  const act = (name: ScheduledAction, label: string) => (
    <button type="button" class="link" onClick={() => sendAction(name)}>
      {label}
    </button>
  );
  const icon = (name: ScheduledAction, label: string, picture: JSX.Element) => (
    <button type="button" class="icon" aria-label={label} title={label} onClick={() => sendAction(name)}>
      {picture}
    </button>
  );
  const recurring = !!entry.repeat && !uncertain && status !== 'sending';

  return (
    <div class={`queued is-scheduled status-${status}`}>
      <span class="tag schedule" title={`Scheduled for ${whenLabel(entry.at, now)} (${clockTimeWithZone(entry.at)})`}>
        <ClockIcon />
        <span>
          {entry.repeat ? `${repeatLabel(entry.repeat, true)} · ${status === 'pending' && entry.at > now ? 'Next ' + until(entry.at, now) : title}` : `${title} · ${when}`}
        </span>
      </span>
      <PendingPreview text={entry.text} />
      {!entry.repeat && stopped && act('sendNow', 'Retry now')}
      {(unresolved || (entry.repeat && stopped && uncertain)) && act('sendNow', 'Check delivery')}
      {status === 'cancelled' && act('restore', 'Restore')}
      <span class="pending-actions">
        {recurring && icon('cancel', 'Cancel recurrence', <TrashIcon />)}
        {!entry.repeat && (status === 'pending' || status === 'waiting') && icon('cancel', 'Cancel scheduled prompt', <TrashIcon />)}
        {(!entry.repeat || uncertain) && (stopped || status === 'cancelled') && icon('dismiss', 'Dismiss scheduled prompt', <TrashIcon />)}
        {status !== 'sending' && status !== 'submitted' && status !== 'cancelled' && !uncertain && (
          <button type="button" class="icon" aria-label="Edit scheduled prompt" title="Edit scheduled prompt" onClick={() => onEdit(entry.id)}>
            <PencilIcon />
          </button>
        )}
        {recurring && (status === 'paused' ? icon('resume', 'Resume', <PauseIcon paused />) : icon('pause', 'Pause', <PauseIcon paused={false} />))}
        {!entry.repeat && status === 'pending' && icon('sendNow', 'Send now', <ArrowUpIcon />)}
      </span>
      {detail && (
        <div class="pending-detail" role="status">
          {detail}
        </div>
      )}
    </div>
  );
}
