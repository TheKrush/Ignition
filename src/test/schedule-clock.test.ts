import assert from 'node:assert/strict';
import test from 'node:test';
import { startScheduleClock, until } from '../webview/schedule-clock';

test('schedule clock refreshes immediately and on interval and restoration, then cleans up', () => {
  let ticks = 0;
  let interval: (() => void) | undefined;
  let visible: (() => void) | undefined;
  let cleared = false;
  const target = {
    addEventListener: (_type: string, fn: () => void) => { visible = fn; },
    removeEventListener: (_type: string, fn: () => void) => { assert.equal(visible, fn); visible = undefined; },
  } as unknown as Document;
  const timers = {
    setInterval: (fn: () => void, delay: number) => { assert.equal(delay, 15_000); interval = fn; return 42; },
    clearInterval: (id: number) => { assert.equal(id, 42); cleared = true; interval = undefined; },
  } as unknown as Window;
  const stop = startScheduleClock(() => ticks++, target, timers);
  assert.equal(ticks, 1);
  interval?.();
  visible?.();
  assert.equal(ticks, 3);
  stop();
  assert.equal(cleared, true);
  assert.equal(visible, undefined);
  assert.equal(interval, undefined);
});

test('first refresh corrects a long-idle countdown and restoration corrects a suspended one', () => {
  const at = 45 * 60_000;
  let clock = 22 * 60_000;
  let displayed = clock;
  let visible: (() => void) | undefined;
  const target = { addEventListener: (_type: string, fn: () => void) => { visible = fn; }, removeEventListener: () => {} } as unknown as Document;
  const timers = { setInterval: () => 1, clearInterval: () => {} } as unknown as Window;
  assert.equal(until(at, displayed), 'in 23m');
  clock = 41 * 60_000;
  const stop = startScheduleClock(() => { displayed = clock; }, target, timers);
  assert.equal(until(at, displayed), 'in 4m');
  clock = 44 * 60_000;
  visible?.();
  assert.equal(until(at, displayed), 'in 1m');
  assert.equal(at, 45 * 60_000);
  stop();
});

test('a clock a few seconds behind does not turn 30 minutes into 31', () => {
  const at = 30 * 60_000;
  assert.equal(until(at, -14_000), 'in 30m');
  assert.equal(until(at, 0), 'in 30m');
  assert.equal(until(at, at - 20_000), 'in 1m');
  assert.equal(until(at, at), 'due now');
});
