// The Settings and Session Changes tabs on a stand-in for VS Code: what the page asks for, and what it gets.
import assert from 'node:assert/strict';
import Module from 'node:module';
import { test } from 'node:test';
import type { ChangesSnapshot } from '../core/changes-protocol';
import { readyHub, until } from './fakes';

const executed: string[] = [];
const opened: { posted: any[]; send: (message: unknown) => void; dispose: () => void }[] = [];
const disposable = { dispose: () => {} };

function createWebviewPanel() {
  const posted: any[] = [];
  let receive = (_message: unknown): void => {};
  let gone = (): void => {};
  opened.push({ posted, send: (message) => receive(message), dispose: () => gone() });
  return {
    webview: {
      html: '',
      cspSource: 'csp',
      asWebviewUri: (uri: unknown) => uri,
      postMessage: async (message: unknown) => void posted.push(message),
      onDidReceiveMessage: (listener: typeof receive) => ((receive = listener), disposable),
    },
    onDidDispose: (listener: typeof gone) => ((gone = listener), disposable),
    reveal: () => {},
    dispose: () => gone(),
  };
}

const vscode = {
  Uri: { joinPath: (...parts: unknown[]) => parts.join('/') },
  ViewColumn: { Active: -1 },
  window: { createWebviewPanel, onDidCloseTerminal: () => disposable },
  workspace: {
    name: 'work',
    getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback, inspect: () => undefined }),
    onDidChangeConfiguration: () => disposable,
  },
  commands: { executeCommand: async (id: string) => void executed.push(id) },
};
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = (request, ...rest) => (request === 'vscode' ? vscode : load(request, ...rest));

const context = { extensionUri: 'ext', extension: { id: 'x', packageJSON: { version: '0.0.0' } } } as never;

test('each recovery button does what it says, and Reconnect never restarts the service', async () => {
  const { openSettings } = await import('../settingsPanel');
  const { hub } = await readyHub();
  openSettings(context, hub);
  const page = opened.at(-1)!;
  for (const type of ['reconnect', 'restartServer', 'showLog', 'copyDiagnostics']) {
    executed.length = 0;
    page.posted.length = 0;
    page.send({ type });
    await until(() => page.posted.some((message) => message.type === 'done'));
    assert.deepEqual(executed, [`ignition.${type}`]);
  }
  page.dispose();
  hub.dispose();
});

test('changes read again after the chat has moved on cover the same turns and never pass for none', async () => {
  const { ChangesReviewManager } = await import('../changesPanel');
  const { hub, client, ui } = await readyHub();
  const asked: any[] = [];
  let answer = async (): Promise<unknown[]> => [];
  client.session.diff = async (input: unknown) => (asked.push(input), answer());
  const manager = new ChangesReviewManager(context, hub, ui);
  const shown: ChangesSnapshot = { sessionID: 'ses_1', loading: false, files: [], added: 0, removed: 0, scope: 'session' };
  const range = { from: 'u1', to: 'u1', directory: '/ignition-no-such-folder', ranFileTools: true };
  // The tab that opened this view shows another chat by now, so its refresh reports nothing.
  manager.open(shown, range, async () => {});
  const page = opened.at(-1)!;
  const refreshed = async () => {
    page.posted.length = 0;
    page.send({ type: 'refresh' });
    await until(() => page.posted.some((message) => message.type === 'state' && !message.state.loading));
    return page.posted.at(-1).state as ChangesSnapshot;
  };

  const unrecorded = await refreshed();
  assert.equal(asked[0].from, 'u1');
  assert.equal(unrecorded.unavailable, true);
  assert.ok(unrecorded.attributionNote);

  answer = async () => [{ file: 'a.ts', status: 'modified', additions: 2, deletions: 1, patch: '' }];
  const found = await refreshed();
  assert.deepEqual([found.added, found.removed, found.unavailable], [2, 1, undefined]);
  assert.equal(found.scope, 'loaded', 'later turns may be missing, so it is not called the whole session');

  answer = async () => Promise.reject(new Error('boom'));
  const failed = await refreshed();
  assert.equal(failed.unavailable, true);
  assert.match(failed.error ?? '', /boom/);

  // Moved since: its files are another folder's, so OpenCode is not asked to compare them from here.
  const get = client.session.get;
  client.session.get = async (input: unknown) => ({ ...(await get(input)), location: { directory: '/other' } });
  asked.length = 0;
  const moved = await refreshed();
  assert.match(moved.error ?? '', /in another folder now/);
  assert.equal(asked.length, 0);
  manager.dispose();
  hub.dispose();
});
