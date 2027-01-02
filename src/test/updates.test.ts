// Updating OpenCode, on a stand-in for VS Code: what is said of an upgrade is what the versions show.
import assert from 'node:assert/strict';
import Module from 'node:module';
import { test } from 'node:test';
import { assessUpdateStatus, type UpdateRun } from '../core/compatibility';
import { Management } from '../host/management';
import { readyHub, until } from './fakes';

const executed: any[] = [];
const items: any[] = [];
let ended = (_event: unknown): void => {};
let gone = (_event: unknown): void => {};
let whileStarting = (_execution: unknown): void => {};
const vscode = {
  StatusBarAlignment: { Right: 2 },
  TaskScope: { Workspace: 2 },
  TaskRevealKind: { Always: 1 },
  TaskPanelKind: { Dedicated: 2 },
  ThemeColor: class { constructor(readonly id: string) {} },
  ProcessExecution: class { constructor(readonly process: string, readonly args: string[], readonly options: unknown) {} },
  Task: class { presentationOptions: any; constructor(readonly definition: unknown, readonly scope: unknown, readonly name: string, readonly source: string, readonly execution: any) {} },
  window: {
    createStatusBarItem: () => {
      const item = { shown: false, show: () => void (item.shown = true), hide: () => void (item.shown = false), dispose: () => {} } as any;
      items.push(item);
      return item;
    },
  },
  tasks: {
    onDidEndTaskProcess: (listener: typeof ended) => ((ended = listener), { dispose: () => {} }),
    onDidEndTask: (listener: typeof gone) => ((gone = listener), { dispose: () => {} }),
    executeTask: async (task: any) => {
      const execution = { task };
      executed.push(execution);
      whileStarting(execution);
      return execution;
    },
  },
};
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = (request, ...rest) => (request === 'vscode' ? vscode : load(request, ...rest));

async function window(running = '2.7.0') {
  const { OpenCodeUpdates } = await import('../updates');
  const { hub, client, ui } = await readyHub();
  const now = { running, installed: '2.7.0' as string | undefined, latest: '2.8.0', asked: 0 };
  client.server = { info: async () => ({ version: now.running }) };
  client.session.active = async () => ({});
  ui.confirm = async () => true;
  const updates = new OpenCodeUpdates(new Management(hub), '1.1.1', () => process.execPath, () => 'D:/work', {
    readInstalled: async () => now.installed,
    readLatest: async () => (now.asked++, { version: now.latest }),
    isLocalServer: async () => true,
  });
  let told = 0;
  updates.onDidChange(() => void told++);
  const finish = async (exitCode: number | undefined) => {
    const before = told;
    ended({ execution: executed.at(-1), exitCode });
    await until(() => told > before);
    return updates.read({ quiet: true });
  };
  return { updates, now, client, ui, finish, item: items.at(-1), hub };
}

test('an upgrade is a visible task, and is installed only once the version says so', async () => {
  const { updates, now, finish, item, hub } = await window();
  await updates.start();
  const { task } = executed.at(-1);
  assert.deepEqual([task.execution.process, task.execution.args], [process.execPath, ['upgrade']]);
  assert.equal(task.presentationOptions.reveal, vscode.TaskRevealKind.Always);
  assert.equal((await updates.read({ quiet: true })).updateState, 'updating');
  assert.match(item.text, /Updating/);
  await assert.rejects(updates.start(), /already being updated/);

  now.installed = '2.8.0';
  const installed = await finish(0);
  assert.equal(installed.updateState, 'restart');
  assert.equal(item.command, 'ignition.restartServer');
  now.running = '2.8.0';
  assert.equal((await updates.read({ quiet: true })).updateState, 'applied');
  assert.equal(item.shown, false);
  updates.dispose();
  hub.dispose();
});

test('a failed, closed or unreadable upgrade is never called done', async () => {
  const { updates, now, finish, item, hub } = await window();
  await updates.start();
  const failed = await finish(3);
  assert.equal(failed.updateState, 'failed');
  assert.match(failed.updateSummary!, /code 3/);
  assert.equal(item.command, 'ignition.openSettings');

  await updates.start();
  assert.equal((await finish(undefined)).updateState, 'uncertain');
  await updates.start();
  assert.equal((await finish(0)).updateState, 'uncertain', 'the version did not change');
  await updates.start();
  now.installed = undefined;
  assert.equal((await finish(0)).updateState, 'uncertain', 'the version cannot be read');
  // Asking anew puts the outcome aside.
  assert.equal((await updates.read({ force: true })).updateState, 'installedUnknown');
  updates.dispose();
  hub.dispose();
});

test('no upgrade starts while OpenCode works, or when refused, and another task ending means nothing', async () => {
  const { updates, client, ui, hub } = await window();
  const count = executed.length;
  client.session.active = async () => ({ ses_1: {} });
  await assert.rejects(updates.start(), /running chat/);
  client.session.active = async () => ({});
  ui.confirm = async () => false;
  await updates.start();
  assert.equal(executed.length, count);
  ui.confirm = async () => true;
  await updates.start();
  ended({ execution: {}, exitCode: 0 });
  assert.equal((await updates.read({ quiet: true })).updateState, 'updating');
  updates.dispose();
  hub.dispose();
});

test('connecting asks the release registry nothing', async () => {
  const { updates, now, item, hub } = await window();
  assert.equal((await updates.read({ quiet: true })).updateState, 'unknown');
  assert.equal(now.asked, 0);
  assert.equal(item.shown, false);
  assert.equal((await updates.read()).updateState, 'available');
  assert.equal((await updates.read({ quiet: true })).updateState, 'available');
  assert.equal(now.asked, 1);
  updates.dispose();
  hub.dispose();
});

test('versions that are missing or reversed are not read as up to date or as a reason to restart', () => {
  const at = (running?: string, installed?: string, latest?: string, run?: UpdateRun, isLocalServer = true) => assessUpdateStatus({ running, installed, latest, isLocalServer, run });
  assert.equal(at('2.7.0', undefined, '2.7.0').state, 'installedUnknown');
  assert.equal(at('2.8.0', '2.7.0', '2.7.0').restartRequired, false);
  assert.equal(at('2.7.0', undefined, '2.8.0', undefined, false).state, 'available');
  assert.equal(at('2.7.0', '2.7.0', '2.7.0', { phase: 'ended', exit: 0, before: '2.7.0' }).state, 'current');
  // The terminal was closed after the work was done.
  assert.equal(at('2.7.0', '2.8.0', '2.8.0', { phase: 'ended', before: '2.7.0' }).state, 'restart');
  const both = at('2.7.0', '2.8.0', '2.8.0', { phase: 'ended', exit: 1, before: '2.7.0' });
  assert.equal(both.state, 'failed');
  assert.equal(both.restartRequired, true);
});

test('an upgrade that is over at once, or whose process never starts, does not stay "updating"', async () => {
  const { updates, hub } = await window();
  const state = async () => (await updates.read({ quiet: true })).updateState;
  whileStarting = (execution) => ended({ execution, exitCode: 5 });
  await updates.start();
  assert.equal(await state(), 'failed');
  whileStarting = () => {};

  await updates.start();
  gone({ execution: executed.at(-1) });
  assert.equal(await state(), 'uncertain');
  // The code can also come after.
  ended({ execution: executed.at(-1), exitCode: 5 });
  assert.equal(await state(), 'failed');
  updates.dispose();
  hub.dispose();
});
