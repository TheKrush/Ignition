/** Refresh displayed schedule labels now, periodically, and after a suspended view returns. */
export function startScheduleClock(refresh: () => void, target: Pick<Document, 'addEventListener' | 'removeEventListener'>, timers: Pick<Window, 'setInterval' | 'clearInterval'>): () => void {
  refresh();
  const timer = timers.setInterval(refresh, 15_000);
  target.addEventListener('visibilitychange', refresh);
  return () => {
    timers.clearInterval(timer);
    target.removeEventListener('visibilitychange', refresh);
  };
}

export function until(at: number, now: number): string {
  if (at <= now) return 'due now';
  // To the nearest minute: the clock here is a few seconds old, which must not turn 30 minutes into 31.
  const minutes = Math.max(1, Math.round((at - now) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return `in ${[days && `${days}d`, hours && `${hours}h`, !days && minutes % 60 && `${minutes % 60}m`].filter(Boolean).join(' ')}`;
}
