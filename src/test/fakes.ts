// A scripted OpenCode client and a headless UI for tests.
import { TESTED_OPENCODE } from '../core/compatibility';
import type { HostMessage } from '../core/protocol';
import { Hub } from '../host/hub';
import type { PickRequest, Ui } from '../host/ui';

export interface Call {
  method: string;
  input: any;
}

export function fakeClient(
  options: { permissions?: any[]; forms?: any[]; promptError?: boolean; info?: Record<string, unknown>; models?: any[] } = {},
) {
  const calls: Call[] = [];
  const record = <T>(method: string, result: T) => {
    return async (input?: any): Promise<T> => {
      calls.push({ method, input });
      return result;
    };
  };
  const data = <T>(value: T) => ({ data: value });
  const qwen = { providerID: 'lmstudio', id: 'qwen' };
  const client = {
    model: {
      list: record(
        'model.list',
        data(options.models ?? [
          { providerID: 'opencode', id: 'mimo', modelID: 'mimo', name: 'MiMo', enabled: true, variants: [{ id: 'high' }] },
          { ...qwen, modelID: 'qwen', name: 'Qwen', enabled: true, variants: [] },
        ]),
      ),
      default: record('model.default', data({ providerID: 'opencode', id: 'mimo' })),
    },
    provider: { list: record('provider.list', data([{ id: 'opencode', name: 'OpenCode' }])) },
    plugin: { list: record('plugin.list', data([{ id: 'core' }])) },
    agent: {
      list: record(
        'agent.list',
        data([
          { id: 'plan', name: 'plan', mode: 'primary', hidden: false, model: qwen },
          { id: 'free', name: 'free', mode: 'primary', hidden: false },
        ]),
      ),
    },
    session: {
      create: async (input: any) => {
        calls.push({ method: 'session.create', input });
        return { id: 'ses_1', agent: input.agent, model: input.model, location: { directory: '/work' } };
      },
      prompt: async (input: any) => {
        calls.push({ method: 'session.prompt', input });
        if (options.promptError) throw Object.assign(new Error('rejected'), { _tag: 'InvalidRequestError' });
        return { id: 'msg_1' };
      },
      synthetic: async (input: any) => {
        calls.push({ method: 'session.synthetic', input });
        return {
          id: input.id ?? 'msg_synthetic',
          sessionID: input.sessionID,
          type: 'synthetic',
          payload: { text: input.text, description: input.description, metadata: input.metadata },
          delivery: input.delivery ?? 'steer',
          time: { created: Date.now() },
        };
      },
      switchModel: record('session.switchModel', undefined),
      switchAgent: record('session.switchAgent', undefined),
      active: record('session.active', {}),
      get: async (input: any) => {
        calls.push({ method: 'session.get', input });
        return { id: input?.sessionID ?? 'ses_1', title: 'Chat', agent: 'plan', model: qwen, location: { directory: '/work' }, ...options.info };
      },
      list: record('session.list', data([])),
      interrupt: record('session.interrupt', { interrupted: true }),
      message: {
        get: async (input: any) => {
          calls.push({ method: 'session.message.get', input });
          throw Object.assign(new Error('no such message'), { _tag: 'MessageNotFoundError' });
        },
      },
      inbox: {
        list: record('session.inbox.list', []),
        cancel: record('session.inbox.cancel', undefined),
        update: record('session.inbox.update', undefined),
      },
      form: { list: record('session.form.list', [] as any[]), reply: record('session.form.reply', undefined), cancel: record('session.form.cancel', undefined) },
    },
    message: { list: record('message.list', { data: [], cursor: {} }) },
    permission: {
      list: record('permission.list', [] as any[]),
      request: { list: record('permission.request.list', data(options.permissions ?? [])) },
      reply: record('permission.reply', undefined),
    },
    form: { list: record('form.list', data(options.forms ?? [])) },
  };
  return { client: client as any, calls };
}

/** Waits for something to become true, for work that nothing can be awaited on. */
export async function until(check: () => boolean, ms = 3000): Promise<void> {
  for (const start = Date.now(); !check(); ) {
    if (Date.now() - start > ms) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function fakeUi(picks: Array<string | undefined> = []) {
  const posted: HostMessage[] = [];
  const copied: string[] = [];
  const store = new Map<string, unknown>();
  const ui: Ui = {
    pick: async (request: PickRequest) => {
      await request.items();
      return picks.shift();
    },
    input: async () => undefined,
    showDocument: async () => {},
    confirm: async () => true,
    notify: () => {},
    log: () => {},
    copy: async (text) => void copied.push(text),
    insert: async () => {},
    openFile: async () => {},
    openAttached: async () => {},
    readAttached: async () => undefined,
    openLink: async () => {},
    openFolder: async () => {},
    chooseAttachments: async () => [],
    get: <T>(key: string) => store.get(key) as T | undefined,
    set: (key, value) => void store.set(key, value),
  };
  return { ui, posted, copied, store };
}

export async function readyHub(
  clientOptions?: Parameters<typeof fakeClient>[0],
  picks?: Array<string | undefined>,
  recoveryOptions?: import('../host/congestion-recovery').RecoveryOptions,
) {
  const fake = fakeClient(clientOptions);
  const surface = fakeUi(picks);
  const unattended: string[] = [];
  const hub = new Hub(surface.ui, '/work', (id) => unattended.push(id), recoveryOptions);
  hub.onStatus('ready', TESTED_OPENCODE);
  await hub.onReady(fake.client);
  const chat = hub.createChat((message) => surface.posted.push(message));
  return { hub, chat, ...fake, ...surface, unattended };
}
