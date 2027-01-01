import { render } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { formatRecoveryStatus, recoveryStatusParts } from '../core/congestion';
import { orderPendingItems } from '../core/pending';
import { presentTurns } from '../core/presentation';
import { slashMatches, type SlashEntry } from '../core/slash';
import { applyAppend } from '../core/transcript';
import { MAX_DATA_URL, type Delivery, type HostMessage, type ItemView, type Prefs, type RecentChatItem, type SubagentView, type ViewState } from '../core/protocol';
import { Message, Response } from './messages';
import { responseDuration } from '../core/transcript';
import { FormCard, PermissionCard } from './requests';
import { ClockIcon, PencilIcon, ScheduleDialog, ScheduledPendingCard } from './schedule';
import { startScheduleClock } from './schedule-clock';
import { PendingPreview } from './pending-preview';
import { Attachments } from './attachments';
import { post, vscode } from './vscode';

const EMPTY: ViewState = {
  connection: { status: 'connecting' },
  busy: false,
  selection: { hasVariants: false, warnings: [] },
  queued: [],
  attachments: [],
  permissions: [],
  forms: [],
  hasEarlier: false,
};

function attachFile(file: File) {
  if (file.size * 1.4 > MAX_DATA_URL) {
    // Not read at all; the host explains the limit.
    post({ type: 'attachTooLarge', name: file.name });
    return;
  }
  const reader = new FileReader();
  reader.onload = () => post({ type: 'attachData', name: file.name || 'pasted-image.png', dataUrl: String(reader.result) });
  reader.readAsDataURL(file);
}

function Connection({ state }: { state: ViewState }) {
  const { status, message } = state.connection;
  if (status === 'ready') return null;
  return (
    <div class={`banner ${status}`} role="status">
      <span>
        {status === 'connecting' && 'Connecting to OpenCode...'}
        {status === 'error' && (message || 'Could not connect to OpenCode.')}
        {status === 'noWorkspace' && (message || 'Open a folder to start a chat.')}
      </span>
      {status !== 'connecting' && (
        <button onClick={() => post({ type: 'retry' })}>{status === 'error' ? 'Retry' : message ? 'Choose Folder' : 'Open Folder'}</button>
      )}
    </div>
  );
}

/** Said once per view; Settings keeps the detail. */
function VersionNote({ state }: { state: ViewState }) {
  const [dismissed, setDismissed] = useState('');
  const note = state.versionNote;
  if (!note || state.connection.status !== 'ready' || dismissed === note.text) return null;
  return (
    <div class={`banner ${note.tone === 'warning' ? 'warning' : 'info'}`} role="status">
      <span>{note.text}</span>
      <span class="actions">
        <button onClick={() => post({ type: 'openSettings' })}>Details</button>
        <button aria-label="Dismiss" title="Dismiss" onClick={() => setDismissed(note.text)}>
          ×
        </button>
      </span>
    </div>
  );
}

/** The chat on screen lives in another folder. */
const isAway = (state: ViewState) => state.blocked?.kind === 'moved' || state.blocked?.kind === 'foreign';

function Blocked({ state }: { state: ViewState }) {
  const { blocked } = state;
  if (!blocked) return null;
  // Where a chat went is news, not a fault.
  const away = isAway(state);
  return (
    <div class={away ? 'banner info away' : 'banner error'} role={away ? 'status' : 'alert'}>
      <span>
        {blocked.message}
        {blocked.details?.map((detail) => <span class="detail" key={detail}>{detail}</span>)}
      </span>
      <span class="actions">
        {blocked.actions.includes('openFolder') && (
          <button class="primary" onClick={() => post({ type: 'openChatFolder' })}>
            Open Folder
          </button>
        )}
        {blocked.actions.includes('stop') && (
          <button title="Stop the response running in that folder" onClick={() => post({ type: 'stop' })}>
            Stop...
          </button>
        )}
        {blocked.actions.includes('refresh') && (
          <button onClick={() => post({ type: 'refreshChat' })}>{blocked.kind === 'loadError' ? 'Retry' : 'Refresh'}</button>
        )}
        {blocked.actions.includes('newChat') && <button onClick={() => post({ type: 'startNewChat' })}>Start a new chat</button>}
        {blocked.actions.includes('check') && <button onClick={() => post({ type: 'checkSubmission' })}>Check status</button>}
        {blocked.actions.includes('resend') && <button onClick={() => post({ type: 'resendSubmission' })}>Send again</button>}
        {blocked.actions.includes('discard') && <button onClick={() => post({ type: 'discardSubmission' })}>Put it back</button>}
      </span>
    </div>
  );
}

/** Tokens in the thousands, as people say them. */
const thousands = (value: number) => (value < 1000 ? String(value) : `${(value / 1000).toFixed(value < 100_000 ? 1 : 0)}k`);

function formatIdle(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem ? `${hours}h ${rem}m` : `${hours}h`;
}

function InactivityIcon() {
  return (
    <svg class="clock" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 4.5V8l2.5 1.5" />
    </svg>
  );
}

function InactivityControl({ state }: { state: ViewState }) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (state.busy || state.lastActivityAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [state.busy, state.lastActivityAt]);

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    const outside = (event: Event) => {
      const at = event.target as Node;
      if (!panel.current?.contains(at) && !button.current?.contains(at)) setOpen(false);
    };
    window.addEventListener('keydown', key, true);
    window.addEventListener('pointerdown', outside, true);
    return () => {
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('pointerdown', outside, true);
    };
  }, [open]);

  // How long a chat has been idle is not known here once it goes on in another folder.
  if (isAway(state) || !state.sessionID || (state.lastActivityAt === undefined && !state.context?.cache)) return null;

  const idleLabel = state.busy
    ? 'Active'
    : state.lastActivityAt !== undefined
      ? `Idle ${formatIdle(now - state.lastActivityAt)}`
      : 'Idle';
  const last = state.context?.cache?.last;
  const sessionCache = state.context?.cache?.session;
  const lastTotal = last ? last.input + last.cacheRead + last.cacheWrite : 0;
  const lastPct = last && lastTotal > 0 ? ((last.cacheRead / lastTotal) * 100).toFixed(1) : undefined;

  return (
    <span>
      <button
        ref={button}
        class="meter"
        aria-expanded={open}
        aria-label="Session activity and observed cache"
        title={lastPct ? `${idleLabel} · ${lastPct}% cached (last step)` : idleLabel}
        onClick={() => setOpen(!open)}
      >
        <InactivityIcon />
        <span>{idleLabel}</span>
      </button>
      {open && (
        <div ref={panel} class="popover" role="dialog" aria-label="Session activity and observed cache">
          <b>Session activity &amp; cache</b>
          <div>
            {state.busy
              ? 'Session is currently active.'
              : state.lastActivityAt !== undefined
                ? `Idle for ${formatIdle(now - state.lastActivityAt)} since last recorded activity.`
                : 'Last activity time unavailable.'}
          </div>
          {last && lastTotal > 0 ? (
            <div class="muted">
              Last step cache: {lastPct}% cached (Read {thousands(last.cacheRead)} · Write {thousands(last.cacheWrite)} · Input{' '}
              {thousands(last.input)})
            </div>
          ) : (
            <div class="muted">Observed cache (last step): unavailable from provider.</div>
          )}
          {sessionCache && (
            <div class="muted">
              Cumulative session cache: Read {thousands(sessionCache.cacheRead)} · Write {thousands(sessionCache.cacheWrite)}
            </div>
          )}
          <div class="row">
            <button onClick={() => setOpen(false)}>Close</button>
          </div>
        </div>
      )}
    </span>
  );
}

function RecoveryToggle({ state }: { state: ViewState }) {
  const ready = state.connection.status === 'ready';
  const enabled = state.recovery?.enabled ?? false;
  if (!state.sessionID || !state.recovery || isAway(state)) return null;
  return (
    <button
      type="button"
      class="chip recovery"
      aria-pressed={enabled}
      aria-label="Recover from provider congestion"
      title={
        enabled
          ? 'Recovery from confirmed upstream provider congestion is on for this conversation. Turn off to stop waiting.'
          : 'Recovery is off. Enable for this conversation after confirmed OpenRouter upstream provider congestion. Resets on disconnect or reload. Never changes the route or recovers personal allowance or ordinary errors.'
      }
      disabled={!ready || !!state.blocked}
      onClick={() => post({ type: 'setCongestionRecovery', enabled: !enabled })}
    >
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M13 7a5 5 0 1 0-1.2 4.2M13 3v4H9" />
        {enabled ? <path d="m9.5 12 1.4 1.4 2.8-3" /> : <path d="m10 10 3 3m0-3-3 3" />}
      </svg>
    </button>
  );
}

function RecoveryStatus({ state, now }: { state: ViewState; now: number }) {
  const recovery = state.recovery;
  if (!recovery || isAway(state)) return null;
  if (recovery.waiting) {
    const waiting = recovery.waiting;
    const text = formatRecoveryStatus(waiting, now);
    const parts = recoveryStatusParts(waiting, now);
    return (
      <div class="recovery-status" title={`${text} — confirmed upstream provider congestion, not personal allowance exhaustion.`}>
        <span role="status">{parts.phase}</span>
        <span class="muted recovery-countdown" aria-hidden="true">
          {` · ${parts.countdown}`}
        </span>
        <button
          type="button"
          class="recovery-action"
          aria-label="Cancel congestion recovery"
          title="Cancel automatic recovery while waiting"
          onClick={() => post({ type: 'cancelCongestionRecovery' })}
        >
          Cancel recovery
        </button>
      </div>
    );
  }
  if (recovery.continuing) {
    const attempt = recovery.continuing.attempt;
    return (
      <div class="recovery-status">
        <span role="status">Provider congested · Recovery {attempt} · Continuing</span>
        <button
          type="button"
          class="recovery-action"
          aria-label="Stop recovery continuation"
          title="Stop the active continuation"
          onClick={() => post({ type: 'stop' })}
        >
          Stop
        </button>
      </div>
    );
  }
  if (recovery.stopped) {
    return (
      <div class="recovery-status stopped">
        <span role="status">{recovery.stopped}</span>
        <button
          type="button"
          class="recovery-dismiss"
          aria-label="Dismiss recovery notice"
          title="Dismiss recovery notice"
          onClick={() => post({ type: 'dismissCongestionRecovery' })}
        >
          Dismiss
        </button>
      </div>
    );
  }
  return null;
}

function Context({ state }: { state: ViewState }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // Escape and a click elsewhere close this, and only this: the key must not also stop a response.
  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    const outside = (event: Event) => {
      const at = event.target as Node;
      if (!panel.current?.contains(at) && !button.current?.contains(at)) setOpen(false);
    };
    window.addEventListener('keydown', key, true);
    window.addEventListener('pointerdown', outside, true);
    return () => {
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('pointerdown', outside, true);
    };
  }, [open]);
  const usage = state.context;
  if (!usage) return null;
  if (usage.compacted && !(usage.limit > 0 && usage.measured > 0)) {
    return (
      <span class="meter" title="Compacted. The context is measured again after your next message.">
        Compacted
      </span>
    );
  }
  if (usage.unavailable) {
    return (
      <span>
        <button
          ref={button}
          class="meter unavailable"
          aria-expanded={open}
          title="Context usage unavailable"
          onClick={() => setOpen(!open)}
        >
          Context: —
        </button>
        {open && (
          <div ref={panel} class="popover" role="dialog" aria-label="Context window">
            <b>Context window</b>
            <div class="muted">Context accounting was not reported by the provider for this session.</div>
            <div class="row">
              <button disabled={state.busy || !!state.blocked || state.connection.status !== 'ready'} onClick={() => (post({ type: 'compact' }), setOpen(false))}>
                Compact conversation
              </button>
              <button onClick={() => setOpen(false)}>Close</button>
            </div>
          </div>
        )}
      </span>
    );
  }
  const share = Math.min(100, Math.round((usage.measured / usage.limit) * 100));
  const level = share >= 90 ? 'full' : share >= 75 ? 'near' : '';
  const staleClass = usage.stale ? 'stale' : '';
  const lastCache = usage.cache?.last;
  const lastTotal = lastCache ? lastCache.input + lastCache.cacheRead + lastCache.cacheWrite : 0;
  const lastPct = lastCache && lastTotal > 0 ? ((lastCache.cacheRead / lastTotal) * 100).toFixed(1) : undefined;
  return (
    <span>
      <button
        ref={button}
        class={`meter ${level} ${staleClass}`}
        aria-expanded={open}
        title={usage.stale ? 'Context used (last measured; may be out of date)' : 'Context used'}
        onClick={() => setOpen(!open)}
      >
        <progress max={100} value={share} aria-hidden="true" />
        {usage.stale ? `~${share}%` : `${share}%`}
      </button>
      {open && (
        <div ref={panel} class="popover" role="dialog" aria-label="Context window">
          <b>Context window</b>
          <div>
            {share}% · {thousands(usage.measured)} of {thousands(usage.limit)} tokens{' '}
            {usage.stale ? '(last measured; may be out of date)' : 'at the last measured step'}
          </div>
          {usage.compacted && <div class="muted">Session includes prior compaction.</div>}
          {lastPct && <div class="muted">Observed cache (last step): {lastPct}% cached</div>}
          {usage.measuredWith && <div class="muted">Measured with {usage.measuredWith}, not the selected model.</div>}
          {usage.trigger && <div class="muted">OpenCode compacts at about {thousands(usage.trigger)} tokens.</div>}
          <div class="muted">
            Session cost: {usage.cost ? `$${usage.cost.toFixed(2)}` : 'not reported'}
          </div>
          <div class="row">
            <button disabled={state.busy || !!state.blocked || state.connection.status !== 'ready'} onClick={() => (post({ type: 'compact' }), setOpen(false))}>
              Compact conversation
            </button>
            <button onClick={() => setOpen(false)}>Close</button>
          </div>
        </div>
      )}
    </span>
  );
}

function PlusIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" d="M8 3v10M3 8h10" />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" stroke-width="1.3" />
      <path
        fill="none"
        stroke="currentColor"
        stroke-width="1.3"
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M8 1.75v1.3M8 12.95v1.3M1.75 8h1.3M12.95 8h1.3M3.58 3.58l.92.92M11.5 11.5l.92.92M12.42 3.58l-.92.92M4.5 11.5l-.92.92"
      />
    </svg>
  );
}

function HistoryIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        stroke-width="1.3"
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M3.2 4.8A5.5 5.5 0 1 1 2.5 8M2.5 2.5v2.6h2.6M8 4.8V8l2.2 1.3"
      />
    </svg>
  );
}

function formatAge(updated: number): string {
  const minutes = Math.max(0, Math.round((Date.now() - updated) / 60_000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (60 * 24))}d`;
}

function RecentChats({ state }: { state: ViewState }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<RecentChatItem[]>([]);
  const [more, setMore] = useState(false);
  const [scope, setScope] = useState<'loaded' | 'server'>('loaded');
  const [error, setError] = useState<string>();
  const [disconnected, setDisconnected] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setError(undefined);
    post({ type: 'listRecentChats', query });
    setTimeout(() => searchInput.current?.focus(), 0);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const listen = (event: MessageEvent<HostMessage>) => {
      const message = event.data;
      if (message?.type !== 'recentChats') return;
      setLoading(false);
      setItems(message.items);
      setMore(message.more);
      setScope(message.scope);
      setError(message.error);
      setDisconnected(!!message.disconnected);
      setActiveIndex(0);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    const outside = (event: Event) => {
      const at = event.target as Node;
      if (!panel.current?.contains(at) && !button.current?.contains(at)) setOpen(false);
    };
    window.addEventListener('message', listen);
    window.addEventListener('keydown', key, true);
    window.addEventListener('pointerdown', outside, true);
    return () => {
      clearTimeout(debounce.current);
      window.removeEventListener('message', listen);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('pointerdown', outside, true);
    };
  }, [open]);

  const onQuery = (next: string) => {
    setQuery(next);
    clearTimeout(debounce.current);
    debounce.current = setTimeout(() => {
      setLoading(true);
      post({ type: 'listRecentChats', query: next });
    }, 180);
  };

  const select = (sessionID: string) => {
    setOpen(false);
    if (sessionID !== state.sessionID) post({ type: 'openChat', sessionID });
  };

  const sorted = [...items].sort((a, b) => b.updated - a.updated);

  return (
    <span class="recent-wrap">
      <button
        ref={button}
        class="icon"
        aria-expanded={open}
        aria-label="Recent chats"
        title="Recent chats"
        onClick={() => setOpen((v) => !v)}
      >
        <HistoryIcon />
      </button>
      {open && (
        <div ref={panel} class="popover recent-popover" role="dialog" aria-label="Recent chats">
          <div class="recent-head">
            <input
              ref={searchInput}
              type="search"
              class="recent-search"
              aria-label="Search recent chats"
              placeholder="Search recent chats..."
              value={query}
              onInput={(event) => onQuery((event.target as HTMLInputElement).value)}
              onKeyDown={(event) => {
                if (event.isComposing) return;
                if (event.key === 'ArrowDown' && sorted.length) {
                  event.preventDefault();
                  setActiveIndex((i) => Math.min(sorted.length - 1, i + 1));
                } else if (event.key === 'ArrowUp' && sorted.length) {
                  event.preventDefault();
                  setActiveIndex((i) => Math.max(0, i - 1));
                } else if (event.key === 'Enter' && sorted[activeIndex]) {
                  event.preventDefault();
                  select(sorted[activeIndex].id);
                }
              }}
            />
            <span class="muted recent-scope">{scope === 'server' ? 'Server' : 'Loaded'}</span>
          </div>
          {loading && <div class="muted recent-status" role="status">Loading chats...</div>}
          {!loading && error && (
            <div class="recent-status">
              <div class={disconnected ? 'muted' : 'warning'} role="alert">
                {error}
              </div>
              <button class="secondary" onClick={() => (setLoading(true), post({ type: 'listRecentChats', query }))}>
                Retry
              </button>
            </div>
          )}
          {!loading && !error && sorted.length === 0 && (
            <div class="muted recent-status">{query.trim() ? 'No matching chats.' : 'No chats in this folder yet.'}</div>
          )}
          {sorted.length > 0 && (
            <div class="recent-list" role="listbox" aria-label="Recent chats">
              {sorted.map((item, idx) => {
                const current = item.id === state.sessionID;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={idx === activeIndex}
                    aria-current={current ? 'true' : undefined}
                    class={`recent-item ${idx === activeIndex ? 'active' : ''} ${current ? 'current' : ''}`}
                    onClick={() => select(item.id)}
                  >
                    <span class="recent-title">{item.title}</span>
                    <span class="recent-meta">
                      {current && <span class="recent-badge">current</span>}
                      {item.waiting && <span class="recent-badge">needs answer</span>}
                      {item.busy && <span class="recent-badge">running</span>}
                      {item.archived && <span class="recent-badge">archived</span>}
                      <span>{formatAge(item.updated)}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {more && !query.trim() && !loading && (
            <div class="recent-foot">
              <button class="link" onClick={() => (setLoading(true), post({ type: 'loadOlderRecentChats' }))}>
                Load older chats...
              </button>
            </div>
          )}
        </div>
      )}
    </span>
  );
}

function ArrowUpIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <rect x="3" y="3" width="10" height="10" rx="1.5" fill="currentColor" />
    </svg>
  );
}

function formatDurationShort(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins < 60) return `${mins}m ${rem}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

function subagentStatusLabel(item: SubagentView): string {
  if (item.status === 'waiting') {
    if (item.waiting === 'both') return 'Needs approval & answer';
    if (item.waiting === 'question') return 'Needs answer';
    return 'Needs approval';
  }
  if (item.status === 'running') return 'Running';
  if (item.status === 'completed') return 'Completed';
  if (item.status === 'failed') return 'Failed';
  if (item.status === 'interrupted') return 'Interrupted';
  return 'Unknown';
}

function subagentGlyph(status: SubagentView['status']): string {
  if (status === 'waiting') return '!';
  if (status === 'running') return '●';
  if (status === 'completed') return '✓';
  if (status === 'failed') return '✕';
  if (status === 'interrupted') return '■';
  return '?';
}

function HeaderBookmarkIcon({ filled }: { filled: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      {filled ? (
        <path fill="currentColor" d="M4 2.5A1.5 1.5 0 0 1 5.5 1h5A1.5 1.5 0 0 1 12 2.5v12l-4-2.5-4 2.5v-12Z" />
      ) : (
        <path
          fill="none"
          stroke="currentColor"
          stroke-width="1.35"
          stroke-linejoin="round"
          d="M4.2 2.5A1.2 1.2 0 0 1 5.4 1.3h5.2a1.2 1.2 0 0 1 1.2 1.2v11.7L8 11.8l-3.8 2.4V2.5Z"
        />
      )}
    </svg>
  );
}

const DETAIL_PANEL_MIN_WIDTH = 960;
type DetailTab = 'bookmarks' | 'agents';

function BookmarksBody({
  bookmarks,
  jumpingKey,
  jumpError,
  onJump,
  onRemove,
}: {
  bookmarks: readonly NonNullable<ViewState['bookmarks']>[number][];
  jumpingKey?: string;
  jumpError?: string;
  onJump: (key: string) => void;
  onRemove: (key: string) => void;
}) {
  return (
    <>
      {jumpError && (
        <div class="bookmarks-notice error" role="alert">
          {jumpError}
        </div>
      )}
      {bookmarks.length === 0 ? (
        <div class="bookmarks-empty">No bookmarked responses in this chat yet.</div>
      ) : (
        <ul class="bookmarks-list" role="list">
          {bookmarks.map((entry) => (
            <li key={entry.key} class="bookmark-item">
              <button
                type="button"
                class="bookmark-jump"
                disabled={jumpingKey === entry.key}
                title={entry.preview}
                onClick={() => onJump(entry.key)}
              >
                <span class="bookmark-preview">{entry.preview}</span>
                <span class="bookmark-age">
                  {jumpingKey === entry.key ? 'Loading…' : formatAge(entry.at)}
                </span>
              </button>
              <button
                type="button"
                class="bookmark-remove"
                aria-label="Remove bookmark"
                title="Remove bookmark"
                onClick={() => onRemove(entry.key)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function SubagentsBody({
  items,
  loading,
  error,
  disconnected,
  now,
  onSelect,
}: {
  items: readonly SubagentView[];
  loading: boolean;
  error?: string;
  disconnected: boolean;
  now: number;
  onSelect: (sessionID: string) => void;
}) {
  if (error || disconnected) {
    return (
      <div class="agents-state error" role="alert">
        <span>{error ?? 'OpenCode is not connected.'}</span>
      </div>
    );
  }
  if (loading && items.length === 0) {
    return <div class="agents-state">Loading subagents…</div>;
  }
  if (items.length === 0) {
    return <div class="agents-state">No associated subagents recorded.</div>;
  }
  return (
    <ul class="agents-list" role="list">
      {items.map((item) => {
        const elapsed =
          typeof item.startedAt === 'number'
            ? item.status === 'running' || item.status === 'waiting'
              ? formatDurationShort(now - item.startedAt)
              : typeof item.endedAt === 'number' && item.endedAt >= item.startedAt
                ? formatDurationShort(item.endedAt - item.startedAt)
                : undefined
            : undefined;
        const identityParts = [item.model, item.agent].filter(Boolean);
        const statusParts = [subagentStatusLabel(item), elapsed].filter(Boolean);
        return (
          <li key={item.id} class="agent-list-item">
            <button
              type="button"
              class={`agent-row ${item.status}`}
              title={`Open subagent conversation: ${item.title}${item.agent ? `\nAgent: ${item.agent}` : ''}`}
              onClick={() => onSelect(item.id)}
            >
              <span class={`agent-glyph ${item.status}`} aria-hidden="true">
                {subagentGlyph(item.status)}
              </span>
              <span class="agent-info">
                <span class="agent-title">{item.title}</span>
                {identityParts.length > 0 && <span class="agent-meta-primary">{identityParts.join(' · ')}</span>}
                <span class="agent-meta-status">{statusParts.join(' · ')}</span>
              </span>
              <span class="agent-chevron" aria-hidden="true">
                {'\u203A'}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function BookmarkNavigator({
  state,
  wide,
  dockedOpen,
  onToggleDocked,
}: {
  state: ViewState;
  wide: boolean;
  dockedOpen: boolean;
  onToggleDocked: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [jumpingKey, setJumpingKey] = useState<string | undefined>();
  const [jumpError, setJumpError] = useState<string | undefined>();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const bookmarks = state.bookmarks ?? [];

  useEffect(() => {
    setOpen(false);
    setJumpingKey(undefined);
    setJumpError(undefined);
  }, [state.sessionID]);

  useEffect(() => {
    if (wide && open) setOpen(false);
  }, [wide, open]);

  useEffect(() => {
    const listen = (event: MessageEvent<HostMessage>) => {
      const message = event.data;
      if (message?.type !== 'revealBookmark') return;
      setJumpingKey(undefined);
      if (message.unavailable) {
        setJumpError(message.error ?? 'Bookmarked response is no longer available.');
        return;
      }
      setJumpError(undefined);
      setOpen(false);
      const highlight = () => {
        const el = document.querySelector<HTMLElement>(`[data-response-key="${CSS.escape(message.key)}"]`);
        if (!el) return;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.remove('bookmark-highlight');
        void el.offsetWidth;
        el.classList.add('bookmark-highlight');
        window.setTimeout(() => el.classList.remove('bookmark-highlight'), 1600);
      };
      requestAnimationFrame(() => requestAnimationFrame(highlight));
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!state.sessionID) return null;
  const active = wide ? dockedOpen : open;

  return (
    <div class="bookmarks-wrap" ref={root}>
      <button
        ref={trigger}
        type="button"
        class={`icon bookmarks-trigger${bookmarks.length > 0 ? ' has-items' : ''}`}
        aria-label={bookmarks.length > 0 ? `Bookmarks (${bookmarks.length})` : 'Bookmarks'}
        aria-expanded={active}
        aria-haspopup={wide ? undefined : 'dialog'}
        title={bookmarks.length > 0 ? `Bookmarks (${bookmarks.length})` : 'Bookmarks'}
        onClick={() => {
          setJumpError(undefined);
          if (wide) onToggleDocked();
          else setOpen((was) => !was);
        }}
      >
        <HeaderBookmarkIcon filled={bookmarks.length > 0} />
        {bookmarks.length > 0 && <span class="bookmark-count">{bookmarks.length}</span>}
      </button>
      {!wide && open && (
        <div class="bookmarks-popover" role="dialog" aria-label="Bookmarked responses">
          <div class="bookmarks-head">
            <span class="bookmarks-title">Bookmarks</span>
            <span class="bookmarks-total">{bookmarks.length}</span>
          </div>
          <BookmarksBody
            bookmarks={bookmarks}
            jumpingKey={jumpingKey}
            jumpError={jumpError}
            onJump={(key) => {
              setJumpError(undefined);
              setJumpingKey(key);
              post({ type: 'jumpToBookmark', key });
            }}
            onRemove={(key) => {
              setJumpError(undefined);
              post({ type: 'removeBookmark', key });
            }}
          />
        </div>
      )}
    </div>
  );
}

function SubagentInspector({
  state,
  ready,
  wide,
  dockedOpen,
  onToggleDocked,
}: {
  state: ViewState;
  ready: boolean;
  wide: boolean;
  dockedOpen: boolean;
  onToggleDocked: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<SubagentView[]>([]);
  const [error, setError] = useState<string | undefined>();
  const [disconnected, setDisconnected] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  const running = state.agentsRunning ?? 0;
  const waiting = state.agentsWaiting ?? 0;
  const total = state.agentsTotal ?? 0;
  const visible = running > 0 || waiting > 0 || total > 0;

  useEffect(() => {
    if (wide && open) setOpen(false);
  }, [wide, open]);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    post({ type: 'listSubagents' });
  }, [open, state.sessionID, running, waiting, total]);

  useEffect(() => {
    if (!open) return;
    const listen = (event: MessageEvent<HostMessage>) => {
      const message = event.data;
      if (message?.type !== 'subagents') return;
      if (state.sessionID && message.sessionID && message.sessionID !== state.sessionID) return;
      setLoading(false);
      setItems(message.items);
      setError(message.error);
      setDisconnected(!!message.disconnected);
      setNow(Date.now());
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [open, state.sessionID]);

  useEffect(() => {
    if (!open) return;
    const hasLive = items.some((item) => (item.status === 'running' || item.status === 'waiting') && typeof item.startedAt === 'number');
    if (!hasLive) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, items]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!visible) return null;

  const chipLabel =
    waiting > 0
      ? `${waiting} ${waiting === 1 ? 'agent needs' : 'agents need'} attention`
      : running > 0
        ? `${running} ${running === 1 ? 'agent' : 'agents'} running`
        : `${total} ${total === 1 ? 'agent' : 'agents'}`;

  return (
    <div class="agents-wrap" ref={root}>
      <button
        ref={trigger}
        type="button"
        class="chip agents-chip"
        aria-expanded={wide ? dockedOpen : open}
        aria-haspopup={wide ? undefined : 'dialog'}
        disabled={!ready && !open}
        title="Inspect associated subagents"
        onClick={() => {
          if (wide) onToggleDocked();
          else setOpen((was) => !was);
        }}
      >
        {(waiting > 0 || running > 0) && (
          <span class={`agent-dot ${waiting > 0 ? 'waiting' : 'running'}`} aria-hidden="true" />
        )}
        <span>{chipLabel}</span>
      </button>
      {!wide && open && (
        <div class="agents-popover" role="dialog" aria-label="Associated subagents">
          <div class="agents-head">
            <span class="agents-title">Agents</span>
            <div class="agents-head-actions">
              <span class="agents-total">{items.length} total</span>
              <button
                type="button"
                class="icon agents-refresh"
                aria-label="Refresh subagents"
                title="Refresh subagents"
                disabled={loading}
                onClick={() => {
                  setLoading(true);
                  post({ type: 'listSubagents' });
                }}
              >
                {'\u21BB'}
              </button>
            </div>
          </div>
          <SubagentsBody
            items={items}
            loading={loading}
            error={error}
            disconnected={disconnected}
            now={now}
            onSelect={(id) => {
              setOpen(false);
              post({ type: 'openChat', sessionID: id });
            }}
          />
        </div>
      )}
    </div>
  );
}

function DetailPanel({
  state,
  tab,
  onClose,
}: {
  state: ViewState;
  tab: DetailTab;
  onClose: () => void;
}) {
  const bookmarks = state.bookmarks ?? [];
  const [jumpingKey, setJumpingKey] = useState<string | undefined>();
  const [jumpError, setJumpError] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<SubagentView[]>([]);
  const [error, setError] = useState<string | undefined>();
  const [disconnected, setDisconnected] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setJumpingKey(undefined);
    setJumpError(undefined);
  }, [state.sessionID]);

  useEffect(() => {
    if (tab !== 'bookmarks') return;
    const listen = (event: MessageEvent<HostMessage>) => {
      const message = event.data;
      if (message?.type !== 'revealBookmark') return;
      setJumpingKey(undefined);
      if (message.unavailable) {
        setJumpError(message.error ?? 'Bookmarked response is no longer available.');
        return;
      }
      setJumpError(undefined);
      const highlight = () => {
        const el = document.querySelector<HTMLElement>(`[data-response-key="${CSS.escape(message.key)}"]`);
        if (!el) return;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.remove('bookmark-highlight');
        void el.offsetWidth;
        el.classList.add('bookmark-highlight');
        window.setTimeout(() => el.classList.remove('bookmark-highlight'), 1600);
      };
      requestAnimationFrame(() => requestAnimationFrame(highlight));
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [tab]);

  useEffect(() => {
    if (tab !== 'agents') return;
    setLoading(true);
    post({ type: 'listSubagents' });
  }, [tab, state.sessionID, state.agentsRunning, state.agentsWaiting, state.agentsTotal]);

  useEffect(() => {
    if (tab !== 'agents') return;
    const listen = (event: MessageEvent<HostMessage>) => {
      const message = event.data;
      if (message?.type !== 'subagents') return;
      if (state.sessionID && message.sessionID && message.sessionID !== state.sessionID) return;
      setLoading(false);
      setItems(message.items);
      setError(message.error);
      setDisconnected(!!message.disconnected);
      setNow(Date.now());
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [tab, state.sessionID]);

  useEffect(() => {
    if (tab !== 'agents') return;
    const hasLive = items.some((item) => (item.status === 'running' || item.status === 'waiting') && typeof item.startedAt === 'number');
    if (!hasLive) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [tab, items]);

  return (
    <aside class="detail-panel" aria-label={tab === 'bookmarks' ? 'Bookmarks panel' : 'Agents panel'}>
      <div class="detail-panel-head">
        <div class="detail-panel-title-group">
          <span class="detail-panel-title">{tab === 'bookmarks' ? 'Bookmarks' : 'Agents'}</span>
          <span class="bookmarks-total">{tab === 'bookmarks' ? bookmarks.length : `${items.length} total`}</span>
        </div>
        <div class="detail-panel-actions">
          {tab === 'agents' && (
            <button
              type="button"
              class="icon agents-refresh"
              aria-label="Refresh subagents"
              title="Refresh subagents"
              disabled={loading}
              onClick={() => {
                setLoading(true);
                post({ type: 'listSubagents' });
              }}
            >
              {'\u21BB'}
            </button>
          )}
          <button type="button" class="icon" aria-label="Close panel" title="Close panel" onClick={onClose}>
            ×
          </button>
        </div>
      </div>
      <div class="detail-panel-body">
        {tab === 'bookmarks' ? (
          <BookmarksBody
            bookmarks={bookmarks}
            jumpingKey={jumpingKey}
            jumpError={jumpError}
            onJump={(key) => {
              setJumpError(undefined);
              setJumpingKey(key);
              post({ type: 'jumpToBookmark', key });
            }}
            onRemove={(key) => {
              setJumpError(undefined);
              post({ type: 'removeBookmark', key });
            }}
          />
        ) : (
          <SubagentsBody
            items={items}
            loading={loading}
            error={error}
            disconnected={disconnected}
            now={now}
            onSelect={(id) => post({ type: 'openChat', sessionID: id })}
          />
        )}
      </div>
    </aside>
  );
}

function Header({
  state,
  wide,
  detailTab,
  onToggleDetail,
}: {
  state: ViewState;
  wide: boolean;
  detailTab?: DetailTab;
  onToggleDetail: (tab: DetailTab) => void;
}) {
  const ready = state.connection.status === 'ready';
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState('');
  const [renameError, setRenameError] = useState('');
  const titleInput = useRef<HTMLInputElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const committing = useRef(false);
  const cancelling = useRef(false);
  const shownTitle = state.blocked && !state.title ? 'Unavailable chat' : (state.title ?? 'New chat');

  useEffect(() => {
    setEditing(false);
    setSaving(false);
    setRenameError('');
    committing.current = false;
    cancelling.current = false;
  }, [state.sessionID]);

  useEffect(() => {
    if (!editing) return;
    committing.current = false;
    cancelling.current = false;
    titleInput.current?.focus();
    titleInput.current?.select();
  }, [editing]);

  useEffect(() => {
    const listen = (event: MessageEvent<HostMessage>) => {
      const message = event.data;
      if (message?.type !== 'renamed') return;
      committing.current = false;
      setSaving(false);
      if (message.ok) {
        setEditing(false);
        setRenameError('');
        editButton.current?.focus();
      } else {
        setRenameError(message.error || 'Could not rename the chat.');
        titleInput.current?.focus();
      }
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, []);

  const beginEdit = () => {
    if (!state.sessionID || !ready || isAway(state)) return;
    setDraft(state.title ?? '');
    setRenameError('');
    setEditing(true);
  };

  const cancelEdit = () => {
    cancelling.current = true;
    committing.current = false;
    setEditing(false);
    setSaving(false);
    setRenameError('');
    editButton.current?.focus();
  };

  const commitEdit = () => {
    if (committing.current || saving || cancelling.current) return;
    const next = draft.trim();
    if (!next) {
      setRenameError('Chat title cannot be empty.');
      titleInput.current?.focus();
      return;
    }
    if (next === (state.title ?? '').trim()) {
      cancelEdit();
      return;
    }
    committing.current = true;
    setSaving(true);
    setRenameError('');
    post({ type: 'renameChat', title: next });
  };

  return (
    <header>
      <div class="header-inner">
        {editing ? (
          <div class="header-title-edit">
            <input
              ref={titleInput}
              type="text"
              class="title-edit"
              aria-label="Chat title"
              maxLength={200}
              disabled={saving}
              value={draft}
              onInput={(event) => setDraft((event.target as HTMLInputElement).value)}
              onKeyDown={(event) => {
                if (event.isComposing) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitEdit();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelEdit();
                }
              }}
              onBlur={() => {
                if (!cancelling.current && !committing.current && !saving) commitEdit();
              }}
            />
            {renameError && (
              <span class="warning" role="alert">
                {renameError}
              </span>
            )}
          </div>
        ) : (
          <div class="header-title-group">
            {state.parentSessionID && (
              <button
                type="button"
                class="chip parent-link"
                title="Return to parent conversation"
                onClick={() => post({ type: 'openChat', sessionID: state.parentSessionID! })}
              >
                {'\u2190'} Parent
              </button>
            )}
            <button
              type="button"
              class="title-button"
              title={state.sessionID && ready && !isAway(state) ? `${state.title ?? 'New chat'} (click to rename)` : state.title}
              disabled={!state.sessionID || !ready || isAway(state)}
              onClick={beginEdit}
            >
              <h1>{shownTitle}</h1>
            </button>
            {state.sessionID && (
              <button
                ref={editButton}
                class="icon"
                aria-label="Rename chat"
                title="Rename chat"
                disabled={!ready || isAway(state)}
                onClick={beginEdit}
              >
                <PencilIcon />
              </button>
            )}
          </div>
        )}
        {state.sessionID && (
          state.changes && state.changes.files > 0 ? (
            <button
              type="button"
              class="header-changes"
              aria-label={
                `${state.changes.scope === 'session' ? 'Session' : state.changes.scope === 'loaded' ? 'Loaded turns' : 'Latest turn'} changes: ` +
                `+${state.changes.added} \u2212${state.changes.removed} across ${state.changes.files} file${state.changes.files === 1 ? '' : 's'}. Click to review.`
              }
              title={
                `${state.changes.scope === 'session' ? 'Session changes' : state.changes.scope === 'loaded' ? 'Loaded turns changes' : 'Latest turn changes'} ` +
                `(${state.changes.files} file${state.changes.files === 1 ? '' : 's'}, as recorded by OpenCode). Click to review.`
              }
              onClick={() => post({ type: 'showChanges' })}
            >
              <span class="diff-added">+{state.changes.added}</span>
              <span class="diff-removed">{'\u2212'}{state.changes.removed}</span>
            </button>
          ) : (
            <button
              type="button"
              class="header-changes muted"
              aria-label={
                state.changesAttributionNote
                  ? state.changesAttributionNote
                  : state.changesUnavailable
                    ? 'Session changes unavailable. Click to open Changes.'
                    : state.changes
                      ? 'No file changes recorded by OpenCode. Click to open Changes.'
                      : 'Review session changes'
              }
              title={
                state.changesAttributionNote
                  ? state.changesAttributionNote
                  : state.changesUnavailable
                    ? 'Session changes could not be read from OpenCode. Click to open Changes and retry.'
                    : state.changes
                      ? 'No file changes recorded by OpenCode for this session. Click to open Changes.'
                      : 'Review session changes recorded by OpenCode.'
              }
              onClick={() => post({ type: 'showChanges' })}
            >
              Changes
            </button>
          )
        )}
        <BookmarkNavigator
          state={state}
          wide={wide}
          dockedOpen={detailTab === 'bookmarks'}
          onToggleDocked={() => onToggleDetail('bookmarks')}
        />
        <RecentChats state={state} />
        <button class="icon" aria-label="New chat" title="New chat" disabled={!ready} onClick={() => post({ type: 'startNewChat' })}>
          <PlusIcon />
        </button>
        <button class="icon" aria-label="Settings" title="Settings" onClick={() => post({ type: 'openSettings' })}>
          <GearIcon />
        </button>
      </div>
    </header>
  );
}

function Composer({
  state,
  input,
  editing,
  onEdited,
  wide,
  detailTab,
  onToggleDetail,
}: {
  state: ViewState;
  input: { current: HTMLTextAreaElement | null };
  /** The scheduled prompt to change, chosen on its card or from the list. */
  editing: string;
  onEdited: () => void;
  wide: boolean;
  detailTab?: DetailTab;
  onToggleDetail: (tab: DetailTab) => void;
}) {
  const [scheduling, setScheduling] = useState(false);
  const [text, setText] = useState(vscode.getState()?.draft ?? '');
  const { selection, busy, attachments } = state;
  const ready = state.connection.status === 'ready';
  const mentionAt = useRef(0);

  // The session id lets VS Code restore this tab after a window reload.
  useEffect(() => vscode.setState({ draft: text, sessionID: state.sessionID }), [text, state.sessionID]);
  // The host keeps a copy so the text can follow the chat to another view.
  useEffect(() => post({ type: 'draftChanged', text }), [text]);
  useLayoutEffect(() => {
    const box = input.current;
    if (!box) return;
    box.rows = 1;
    box.rows = Math.min(10, Math.max(2, Math.round(box.scrollHeight / 19)));
  }, [text]);
  useEffect(() => {
    const restore = (event: MessageEvent<HostMessage>) => {
      const message = event.data;
      if (message.type === 'setDraft') setText(message.text);
      else if (message.type === 'draft') {
        // A message that was not sent goes back in front of whatever was typed since.
        setText((current) => (current ? `${message.text}\n${current}` : message.text));
      } else if (message.type === 'typed') {
        const box = input.current;
        const at = Math.min(mentionAt.current, box?.value.length ?? 0);
        box?.setRangeText(message.text, at, at, 'end');
        if (box) setText(box.value);
      }
    };
    window.addEventListener('message', restore);
    return () => window.removeEventListener('message', restore);
  }, []);

  const [choice, setChoice] = useState(0);
  const [dismissed, setDismissed] = useState('');
  const matches = dismissed === text ? [] : slashMatches(text, state.slash ?? []);
  const chosen = Math.min(choice, matches.length - 1);
  useEffect(() => setChoice(0), [text]);
  useEffect(() => document.getElementById(`slash-${chosen}`)?.scrollIntoView({ block: 'nearest' }), [chosen]);
  /** Puts the pick in the box, or attaches the skill. Nothing is sent until the message is. */
  const pick = (entry: SlashEntry) => {
    if (entry.kind === 'skill') {
      post({ type: 'addSkill', id: entry.id! });
      setText('');
    } else setText(`/${entry.name} `);
    input.current?.focus();
  };

  const entry = editing ? state.scheduled?.find((candidate) => candidate.id === editing) : undefined;
  const sendable = ready && !state.blocked && !!(text.trim() || attachments.length);
  const send = () => {
    if (!ready || state.blocked || (!text.trim() && !attachments.length)) return;
    post({ type: 'send', text, delivery: 'queue' });
    setText('');
  };

  return (
    <div
      class="composer"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        for (const file of event.dataTransfer?.files ?? []) attachFile(file);
      }}
    >
      <div class="box">
      {attachments.length > 0 && (
        <div class="draft-files" role="group" aria-label="Files to send">
          {attachments.map((entry) => (
            <Attachments key={entry.id} itemID={entry.id} files={[entry]} onRemove={() => post({ type: 'removeAttachment', id: entry.id })} />
          ))}
        </div>
      )}
      {matches.length > 0 && (
        <div class="slash">
          <div role="listbox" aria-label="Commands and skills" id="slash-list">
            {matches.map((entry, index) => (
              <div
                key={`${entry.kind}:${entry.name}`}
                id={`slash-${index}`}
                role="option"
                aria-selected={index === chosen}
                class={index === chosen ? 'option selected' : 'option'}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pick(entry)}
              >
                <b>/{entry.name}</b>
                <small>{entry.kind === 'skill' ? 'skill' : entry.kind === 'action' ? 'Ignition' : 'command'}</small>
                <span class="muted">{entry.description}</span>
              </div>
            ))}
          </div>
          {matches.some((entry) => entry.kind === 'command') && (
            <div class="muted note">Commands come from OpenCode and this project's setup. They can run shell commands and change the agent or model.</div>
          )}
        </div>
      )}
      <textarea
        ref={input}
        aria-controls={matches.length ? 'slash-list' : undefined}
        aria-activedescendant={matches.length ? `slash-${chosen}` : undefined}
        value={text}
        rows={2}
        aria-label="Message"
        placeholder={
          isAway(state)
            ? 'This chat continues in another folder. What you type here is kept but cannot be sent.'
            : !busy
              ? 'Ask OpenCode... (@ adds a file)'
              : 'Queue a follow-up...'
        }
        onInput={(event) => setText((event.target as HTMLTextAreaElement).value)}
        onKeyDown={(event) => {
          if (matches.length && !event.isComposing) {
            const entry = matches[chosen];
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setChoice((chosen + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length);
              return;
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              setDismissed(text);
              return;
            }
            // Enter on a name typed in full runs it rather than completing it again.
            const complete = entry.kind !== 'skill' && text === `/${entry.name}`;
            if ((event.key === 'Tab' && !event.shiftKey) || (event.key === 'Enter' && !event.shiftKey && !complete)) {
              event.preventDefault();
              pick(entry);
              return;
            }
          }
          if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
            event.preventDefault();
            send();
          } else if (event.key === 'Escape' && busy && !event.isComposing && !event.defaultPrevented) {
            post({ type: 'stop' });
          } else if (event.key === '@') {
            const before = text.slice(0, (event.target as HTMLTextAreaElement).selectionStart);
            if (!before || /\s$/.test(before)) {
              event.preventDefault();
              mentionAt.current = before.length;
              post({ type: 'mention' });
            }
          }
        }}
        onPaste={(event) => {
          const files = [...(event.clipboardData?.files ?? [])];
          if (!files.length) return;
          event.preventDefault();
          files.forEach(attachFile);
        }}
      />
      <div class="toolbar">
        <button class="chip" aria-label="Add context" title="Add context" onClick={() => post({ type: 'attach' })}>
          +
        </button>
        <button
          class="chip"
          aria-label="Commands and skills"
          title="Commands and skills"
          disabled={!!text}
          onClick={() => (setDismissed(''), setText('/'), input.current?.focus())}
        >
          /
        </button>
        <button
          class="chip agent"
          disabled={!ready || busy}
          title={`Configured agent: ${selection.agent ?? 'none'}`}
          onClick={() => post({ type: 'pickAgent' })}
        >
          <small>Agent:</small> <span>{selection.agent ?? 'agent'}</span>
        </button>
        <button
          class="chip model"
          disabled={!ready || busy}
          title={`Selected model: ${selection.modelDetail ?? selection.model ?? 'none'}${selection.source ? `\nSource: ${selection.source}` : ''}`}
          onClick={() => post({ type: 'pickModel' })}
        >
          <small>Model:</small> <b>{selection.modelName ?? selection.model ?? 'no model'}</b>
          {selection.source && <small>({selection.source})</small>}
        </button>
        {selection.hasVariants && (
          <button
            class="chip"
            disabled={!ready || busy}
            title={`Reasoning effort: ${selection.variant ?? 'default (model/provider default)'}`}
            onClick={() => post({ type: 'pickVariant' })}
          >
            <small>Reasoning:</small> <span>{selection.variant ?? 'default'}</span>
          </button>
        )}
        <span class="spacer" />
        <SubagentInspector
          state={state}
          ready={ready}
          wide={wide}
          dockedOpen={detailTab === 'agents'}
          onToggleDocked={() => onToggleDetail('agents')}
        />
        <InactivityControl state={state} />
        <Context state={state} />
        <span class="send-group">
          <RecoveryToggle state={state} />
          <button
            class="chip schedule"
            aria-label="Schedule prompt"
            title={state.sessionID ? 'Schedule prompt...' : 'Schedule the first prompt in a new chat'}
            disabled={!ready || !!state.blocked || !selection.model || selection.model === 'loading...' || selection.model === 'models unavailable'}
            onClick={() => setScheduling(true)}
          >
            <ClockIcon />
          </button>
          {busy && (
            <button class="composer-act" aria-label="Stop" title="Stop (Escape)" onClick={() => post({ type: 'stop' })}>
              <StopIcon />
            </button>
          )}
          {(!busy || text.trim() || attachments.length > 0) && (
            <button
              class="primary composer-act"
              disabled={!sendable}
              aria-label={busy ? 'Queue follow-up' : 'Send message'}
              title={busy ? 'Queue follow-up (Enter)' : 'Send message (Enter)'}
              onClick={() => send()}
            >
              <ArrowUpIcon />
            </button>
          )}
        </span>
      </div>
      </div>
      {selection.warnings.map((warning) => (
        <div class="warning">{warning}</div>
      ))}
      {(scheduling || entry) && (
        <ScheduleDialog
          key={entry?.id ?? 'new'}
          state={state}
          entry={entry}
          draft={text}
          onClose={(scheduled) => {
            // A draft that was scheduled leaves the box, so it is not also sent by hand.
            if (!entry && scheduled === text) setText('');
            setScheduling(false);
            onEdited();
            input.current?.focus();
          }}
        />
      )}
    </div>
  );
}

/** What the running response is doing, as far as this tab can tell. */
function Activity({ state, items }: { state: ViewState; items: ItemView[] }) {
  // Counted from the message being answered, so reopening the tab does not start the clock again.
  const sent = [...items].reverse().find((item) => item.kind === 'user');
  const mounted = useRef(Date.now());
  const started = sent?.kind === 'user' && sent.at ? sent.at : mounted.current;
  const [now, setNow] = useState(Date.now());
  const waiting = state.permissions.length ? 'Waiting for your approval' : state.forms.length ? 'Waiting for your answer' : undefined;
  useEffect(() => {
    if (waiting) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);
  const seconds = Math.max(0, Math.round((now - started) / 1000));
  const last = items[items.length - 1];
  const parts = last?.kind === 'assistant' && !last.done ? last.parts : [];
  const tool = [...parts].reverse().find((part) => part.type === 'tool' && (part.status === 'running' || part.status === 'pending'));
  const retryText = state.retry
    ? [
        state.retry.at !== undefined && state.retry.at > now
          ? `Retrying in ${Math.max(1, Math.ceil((state.retry.at - now) / 1000))}s`
          : 'Retrying',
        state.retry.attempt !== undefined ? `attempt ${state.retry.attempt}` : undefined,
        state.retry.reason,
      ]
        .filter(Boolean)
        .join(' · ')
    : undefined;
  const phase =
    waiting ??
    retryText ??
    (state.continuingAfterRestart
      ? 'Resuming active turn'
      : tool?.type === 'tool'
        ? `Running ${tool.name}`
        : parts[parts.length - 1]?.type === 'text'
          ? 'Writing the response'
          : parts[parts.length - 1]?.type === 'reasoning'
            ? 'Thinking'
            : 'Working');
  const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
  return (
    <div class={`working ${waiting ? 'waiting' : state.retry ? 'retrying' : ''}`}>
      {/* Only the phase is announced; a counting clock would never stop talking. */}
      <span role="status">{retryText ? phase : `${phase}...`}</span>
      {!waiting && (
        <span aria-hidden="true" title="Since your last message">
          {elapsed}
        </span>
      )}
    </div>
  );
}

/**
 * The requests waiting on the user, one at a time. All stay mounted, so typed answers survive moving
 * between them.
 */
function Requests({ state }: { state: ViewState }) {
  const cards = [
    ...state.permissions.map((request) => ({ id: request.id, card: <PermissionCard request={request} /> })),
    ...state.forms.map((form) => ({ id: form.id, card: <FormCard form={form} /> })),
  ];
  const [chosen, setChosen] = useState('');
  const at = Math.max(
    0,
    cards.findIndex((entry) => entry.id === chosen),
  );
  const current = cards[at]?.id;
  // A card that has just appeared where another was does not take the click meant for that one.
  const [settled, setSettled] = useState('');
  useEffect(() => {
    if (!current) return;
    const timer = setTimeout(() => setSettled(current), 400);
    return () => clearTimeout(timer);
  }, [current]);
  if (!cards.length) return null;
  return (
    <div class="requests">
      {cards.length > 1 && (
        <div class="stepper">
          <span>
            {at + 1} of {cards.length} waiting
          </span>
          <button class="link" disabled={at === 0} onClick={() => setChosen(cards[at - 1].id)}>
            Previous
          </button>
          <button class="link" disabled={at === cards.length - 1} onClick={() => setChosen(cards[at + 1].id)}>
            Next
          </button>
        </div>
      )}
      {cards.map((entry) => (
        <div key={entry.id} hidden={entry.id !== current} inert={entry.id !== settled}>
          {entry.card}
        </div>
      ))}
    </div>
  );
}

/** What sits between the conversation and the box. Only the request cards scroll away. */
function Pending({
  state,
  items,
  error,
  onEdit,
}: {
  state: ViewState;
  items: ItemView[];
  error: string;
  onEdit: (id: string) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const ordered = orderPendingItems(state.queued, state.scheduled, now);
  const hasScheduled = ordered.some((entry) => entry.kind === 'scheduled');
  const recoveryWaitingAt = state.recovery?.waiting?.at;
  useEffect(() => {
    if (!hasScheduled) return;
    return startScheduleClock(() => setNow(Date.now()), document, window);
  }, [hasScheduled]);
  useEffect(() => {
    if (recoveryWaitingAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [recoveryWaitingAt]);

  const inboxCount = ordered.filter((item) => item.kind === 'inbox').length;

  return (
    <div class="pending">
      {state.compacting ? (
        <div class="working">
          <span role="status">Compacting the conversation...</span>
        </div>
      ) : (
        state.busy && <Activity state={state} items={items} />
      )}
      <RecoveryStatus state={state} now={now} />
      <Requests state={state} />
      {ordered.length > 0 && (
        <div class="pending-list" aria-label="Pending messages">
          {ordered.map((pending) => {
            if (pending.kind === 'scheduled') {
              return (
                <ScheduledPendingCard
                  key={`sched:${pending.id}`}
                  entry={pending.item}
                  now={now}
                  onEdit={onEdit}
                />
              );
            }
            const entry = pending.item;
            return (
              <div class={`queued ${entry.delivery === 'steer' ? 'is-steer' : 'is-queue'}`} key={entry.id}>
                <span
                  class={`tag ${entry.delivery === 'steer' ? 'steer' : 'queue'}`}
                  title={entry.delivery === 'steer' ? 'Read at the next execution boundary.' : 'Queued to send after the current turn finishes.'}
                >
                  {entry.delivery === 'steer' ? 'Steer · next boundary' : 'Queued · after turn'}
                  {inboxCount > 1 && ` · #${pending.inboxIndex + 1}`}
                </span>
                <PendingPreview text={entry.text} />
                {entry.files > 0 && (
                  <span>
                    +{entry.files} file{entry.files > 1 ? 's' : ''}
                  </span>
                )}
                {entry.delivery === 'queue' && !isAway(state) && (
                  <button class="link" onClick={() => post({ type: 'promoteQueued', id: entry.id })}>
                    Steer now
                  </button>
                )}
                <button
                  type="button"
                  class="pending-edit"
                  aria-label="Edit pending message"
                  title="Edit pending message"
                  onClick={() => post({ type: 'removeQueued', id: entry.id, restore: true })}
                >
                  <PencilIcon />
                </button>
                <button aria-label="Cancel pending message" title="Cancel pending message" onClick={() => post({ type: 'removeQueued', id: entry.id })}>
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}
      {error && (
        <div class="notice error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

function App() {
  const [state, setState] = useState<ViewState>(EMPTY);
  const [items, setItems] = useState<ItemView[]>([]);
  const [error, setError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [away, setAway] = useState(false);
  const [editing, setEditing] = useState('');
  const [prefs, setPrefs] = useState<Prefs>({ width: 'adaptive', density: 'comfortable', codeWrap: 'auto' });
  /** The message that was at the top, and where it stood, while earlier ones are being fetched. */
  const anchor = useRef<{ node: Element; top: number; height: number } | undefined>(undefined);

  /** Follows new text near the bottom; offers a way back once well above it. */
  const measure = () => {
    const box = scroller.current!;
    const below = box.scrollHeight - box.scrollTop - box.clientHeight;
    follow.current = below < 40;
    setAway(below > 120);
  };

  // The message box lies over the end of the conversation, which leaves that much room below its last line.
  useLayoutEffect(() => {
    const box = scroller.current!;
    const fit = () => {
      const top = dock.current!.querySelector('.pending')!.getBoundingClientRect().top;
      const area = stage.current!.getBoundingClientRect();
      stage.current!.style.setProperty('--dock', `${Math.max(0, Math.round(area.bottom - top))}px`);
      stage.current!.style.setProperty('--bar', `${box.offsetWidth - box.clientWidth}px`);
      if (follow.current) box.scrollTop = box.scrollHeight;
      setAway(box.scrollHeight - box.scrollTop - box.clientHeight > 120);
    };
    fit();
    const sizes = new ResizeObserver(fit);
    [box, ...dock.current!.querySelectorAll('.pending, .composer')].forEach((element) => sizes.observe(element));
    return () => sizes.disconnect();
  }, []);

  const loadEarlier = () => {
    const box = scroller.current!;
    const node = box.querySelector('.user, .assistant, .notice, .failure');
    anchor.current = node ? { node, top: node.getBoundingClientRect().top, height: box.scrollHeight } : undefined;
    post({ type: 'loadEarlier' });
  };

  const jumpToLatest = () => {
    const box = scroller.current!;
    box.scrollTop = box.scrollHeight;
    follow.current = true;
    setAway(false);
    input.current?.focus();
  };

  useEffect(() => {
    const listen = (event: MessageEvent<HostMessage>) => {
      const message = event.data;
      if (message.type === 'state') setState(message.state);
      else if (message.type === 'transcript') {
        setItems(message.items);
      } else if (message.type === 'item') {
        setItems((current) => {
          const index = current.findIndex((item) => item.id === message.item.id);
          if (index < 0) return [...current, message.item];
          const next = [...current];
          next[index] = message.item;
          return next;
        });
      } else if (message.type === 'append') {
        setItems((current) => current.map((item) => applyAppend(item, message)));
      } else if (message.type === 'error') setError(message.text);
      else if (message.type === 'focus') input.current?.focus();
      else if (message.type === 'prefs') setPrefs(message.prefs);
      else if (message.type === 'editScheduled') setEditing(message.id);
    };
    window.addEventListener('message', listen);
    post({ type: 'ready' });
    return () => window.removeEventListener('message', listen);
  }, []);

  useLayoutEffect(() => {
    const box = scroller.current;
    const held = anchor.current;
    // A recovery line at the top can merge into an earlier one; then the height added above is used instead.
    const moved = !held || !box ? 0 : held.node.isConnected ? held.node.getBoundingClientRect().top - held.top : box.scrollHeight - held.height;
    if (box && held && held.node !== box.querySelector('.user, .assistant, .notice, .failure')) {
      // Older messages went in above, so what was being read stays where it was.
      box.scrollTop += moved;
      follow.current = false;
      anchor.current = undefined;
    } else if (box && follow.current) box.scrollTop = box.scrollHeight;
    // Text arriving below does not scroll anything, so the distance is measured here too.
    if (box) setAway(box.scrollHeight - box.scrollTop - box.clientHeight > 120);
  }, [items, state.permissions.length, state.forms.length, state.queued.length]);

  // A focus request can arrive before this view is listening, so a new view starts in the box.
  useEffect(() => input.current?.focus(), []);

  useEffect(() => {
    if (state.busy) setError('');
  }, [state.busy]);

  const shown = presentTurns(items);
  // A response gets one footer, under its last step, once it has stopped.
  const copyable = (index: number) => {
    const item = shown[index];
    if (item.kind !== 'assistant') return false;
    const rest = shown.slice(index + 1);
    const nextUser = rest.findIndex((other) => other.kind === 'user');
    const sameTurn = nextUser < 0 ? rest : rest.slice(0, nextUser);
    if (sameTurn.some((other) => other.kind === 'assistant')) return false;
    return nextUser >= 0 || !state.busy;
  };

  const mainRef = useRef<HTMLElement>(null);
  const [wide, setWide] = useState(false);
  const [detailTab, setDetailTab] = useState<DetailTab | undefined>(undefined);
  const toggleDetail = (tab: DetailTab) => setDetailTab((cur) => (cur === tab ? undefined : tab));

  useEffect(() => {
    const el = mainRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const check = () => setWide(el.clientWidth >= DETAIL_PANEL_MIN_WIDTH);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!state.sessionID) setDetailTab(undefined);
  }, [state.sessionID]);

  const { status, message } = state.connection;
  const modelReady =
    !!state.selection.model &&
    state.selection.model !== 'models unavailable' &&
    state.selection.model !== 'loading...';

  return (
    <main ref={mainRef} class={`width-${prefs.width} density-${prefs.density} wrap-${prefs.codeWrap}`}>
      <div class="chat-workspace">
        <div class="chat-main">
          <Header state={state} wide={wide} detailTab={detailTab} onToggleDetail={toggleDetail} />
          <Connection state={state} />
          <VersionNote state={state} />
          <Blocked state={state} />
          <div class="chat-stage" ref={stage}>
          <div
            class="transcript"
            ref={scroller}
            onScroll={measure}
            tabIndex={0}
            aria-label="Conversation"
          >
            {state.hasEarlier && (
              <button class="link" onClick={loadEarlier}>
                Load earlier messages
              </button>
            )}
            {!items.length && !state.blocked && (
              <div class="empty">
                <h2>Ignition</h2>
                {status === 'noWorkspace' ? (
                  <>
                    <p>Open a workspace folder to start or resume OpenCode conversations.</p>
                    <p class="muted">{message || 'Chats, file context, and permissions belong to a workspace folder.'}</p>
                    <div class="row">
                      <button class="primary" onClick={() => post({ type: 'retry' })}>
                        {message ? 'Choose Folder' : 'Open Folder'}
                      </button>
                      <button onClick={() => post({ type: 'openSettings' })}>Settings</button>
                    </div>
                  </>
                ) : status === 'connecting' ? (
                  <>
                    <p>Connecting to OpenCode...</p>
                    <p class="muted">Checking the local OpenCode service and available models.</p>
                  </>
                ) : status === 'error' ? (
                  <>
                    <p>OpenCode is not connected.</p>
                    <p class="muted">
                      {message || 'Make sure OpenCode is installed and running, or check your executable path and providers in Settings.'}
                    </p>
                    <div class="row">
                      <button class="primary" onClick={() => post({ type: 'retry' })}>
                        Retry
                      </button>
                      <button onClick={() => post({ type: 'openSettings' })}>Settings</button>
                      <button onClick={() => post({ type: 'showLog' })}>View Log</button>
                    </div>
                  </>
                ) : !modelReady ? (
                  <>
                    <p>No model is currently available.</p>
                    <p class="muted">
                      Configure a provider in OpenCode or choose an enabled model to start a conversation.
                    </p>
                    <div class="row">
                      <button class="primary" onClick={() => post({ type: 'pickModel' })}>
                        Choose model
                      </button>
                      <button onClick={() => post({ type: 'openSettings' })}>Settings</button>
                    </div>
                  </>
                ) : (
                  <>
                    <p>Put that fuel to work.</p>
                    <p class="muted">Type a message, add context with + or @, or right-click a selection in the editor.</p>
                    <p class="muted">
                      Your message will use {state.selection.agent ?? 'no agent'} with {state.selection.model}.
                    </p>
                    <div class="row">
                      <button onClick={() => post({ type: 'attach' })}>Add context</button>
                      <button onClick={() => post({ type: 'pickModel' })}>Choose model</button>
                      <button onClick={() => post({ type: 'openSettings' })}>Settings</button>
                    </div>
                  </>
                )}
              </div>
            )}
        {shown.map((item, index) => {
          if (item.kind !== 'assistant') return <Message key={item.id} item={item} busy={state.busy} />;
          // Consecutive steps are drawn as one reply, from the first of them.
          if (shown[index - 1]?.kind === 'assistant') return null;
          const steps: (ItemView & { kind: 'assistant' })[] = [];
          for (let at = index; shown[at]?.kind === 'assistant'; at++) steps.push(shown[at] as ItemView & { kind: 'assistant' });
          const end = index + steps.length - 1;
          const footer = copyable(end);
          const running = state.busy && end === shown.length - 1;
          let asked = index;
          while (asked >= 0 && shown[asked].kind !== 'user') asked--;
          return (
            <Response
              key={item.id}
              steps={steps}
              footer={footer}
              // Not offered when the start of the response has not been loaded.
              took={(() => {
                if (!footer || asked < 0) return undefined;
                const askedItem = shown[asked];
                return responseDuration(shown.slice(asked + 1, end + 2), askedItem.kind === 'user' ? askedItem.at : undefined);
              })()}
              busy={state.busy}
              running={running}
              // Only the last turn's changes are known, so only its reply offers them.
              changes={footer && end === shown.length - 1 ? state.changedFiles : undefined}
              bookmarks={new Set((state.bookmarks ?? []).map((b) => b.key))}
              canBookmark={!!state.sessionID}
            />
          );
        })}
      </div>
      <div class="chat-dock" ref={dock}>
      {away && (
        <div class="jump">
          <button onClick={jumpToLatest}>↓ Jump to latest</button>
        </div>
      )}
      <Pending state={state} items={items} error={error} onEdit={setEditing} />
      <Composer
        state={state}
        input={input}
        editing={editing}
        onEdited={() => setEditing('')}
        wide={wide}
        detailTab={detailTab}
        onToggleDetail={toggleDetail}
      />
      </div>
          </div>
        </div>
        {wide && detailTab && state.sessionID && (
          <DetailPanel state={state} tab={detailTab} onClose={() => setDetailTab(undefined)} />
        )}
      </div>
    </main>
  );
}

render(<App />, document.getElementById('root')!);
