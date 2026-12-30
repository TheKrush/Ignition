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
  const minutes = Math.ceil((at - now) / 60_000);
  if (minutes <= 0) return 'due now';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return `in ${[days && `${days}d`, hours && `${hours}h`, !days && minutes % 60 && `${minutes % 60}m`].filter(Boolean).join(' ')}`;
}
