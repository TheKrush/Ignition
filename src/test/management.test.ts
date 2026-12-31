// The settings page's host side: only listed fields leave it, and nothing is changed unasked.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessCompatibility, TESTED_OPENCODE, versionNote } from '../core/compatibility';
import { parseSettingsRequest } from '../core/settings-protocol';
import { Hub } from '../host/hub';
import { Disconnected, Management, releaseReader } from '../host/management';
import type { Ui } from '../host/ui';

const SECRET = 'do-not-forward';
/** Stands in for the installed executable, the npm registry and the running service. */
const OFFLINE = { readInstalled: async () => undefined, readLatest: async () => ({ error: 'offline' }), isLocalServer: async () => true };
const [MAJOR, MINOR, PATCH] = TESTED_OPENCODE.split('.').map(Number);
const near = (minor: number, patch: number) => `${MAJOR}.${MINOR + minor}.${PATCH + patch}`;

function setup(options: { confirm?: boolean; active?: Record<string, unknown>; directory?: string; pick?: string } = {}) {
  const calls: [string, unknown][] = [];
  const questions: string[] = [];
  const store = new Map<string, unknown>();
  const called = (name: string, result: unknown) => async (input?: unknown) => {
    calls.push([name, input]);
    return result;
  };
  const data = (value: unknown) => ({ data: value });
  const client = {
    server: { info: called('server.info', { version: TESTED_OPENCODE, pid: 1, urls: [SECRET] }) },
    integration: {
      list: called(
        'integration.list',
        data([
          { id: 'zed', name: 'Zed', methods: [{ type: 'env', names: [SECRET] }], connections: [] },
          {
            id: 'acme',
            name: 'Acme',
            metadata: { token: SECRET },
            methods: [{ type: 'key' }, { type: 'env', names: ['ACME_KEY'] }],
            connections: [{ type: 'credential', id: SECRET, label: SECRET, method: 'key' }],
          },
          { id: '--server=x', name: 'Odd', methods: [{ type: 'key' }], connections: [] },
        ]),
      ),
    },
    model: {
      list: called(
        'model.list',
        data([
          {
            providerID: 'acme',
            id: 'alias',
            modelID: 'real',
            name: 'Alias',
            enabled: true,
            status: 'active',
            headers: { authorization: SECRET },
            settings: { apiKey: SECRET },
            variants: [{ id: 'high', headers: { a: SECRET } }],
          },
        ]),
      ),
      default: called('model.default', data({ providerID: 'acme', id: 'alias', headers: { a: SECRET } })),
    },
    agent: {
      list: called(
        'agent.list',
        data([
          { id: 'build', mode: 'primary', hidden: false, system: SECRET, request: { headers: { a: SECRET } } },
          { id: 'title', mode: 'primary', hidden: true },
        ]),
      ),
    },
    command: { list: called('command.list', data([{ name: 'review', description: 'Review', template: SECRET }])) },
    skill: {
      list: called('skill.list', data([{ id: 's', name: 'skill', description: 'Does', path: SECRET, content: SECRET }])),
    },
    mcp: {
      list: called(
        'mcp.list',
        data([{ name: 'docs', status: { status: 'failed', error: 'failed: token=abc123secret' } }]),
      ),
    },
    experimental: {
      config: { update: called('config.update', undefined) },
      mcp: { connect: called('mcp.connect', undefined), disconnect: called('mcp.disconnect', undefined) },
    },
    config: {
      get: called('config.get', [
        { type: 'document', path: '/home/x/opencode.json', info: { providers: SECRET } },
        { type: 'directory', path: '/work/.opencode' },
        { type: 'document', info: { username: SECRET } },
      ]),
    },
    location: {
      get: called('location.get', { directory: '/work', project: { id: 'prj' } }),
      reload: called('location.reload', undefined),
    },
    permission: {
      saved: {
        list: called('permission.saved.list', [
          { id: 'psv_1', projectID: 'prj', action: 'shell', resource: 'git *' },
          { id: 'psv_2', projectID: 'other', action: 'shell', resource: 'rm *' },
        ]),
        remove: called('permission.saved.remove', undefined),
      },
    },
    session: { active: called('session.active', options.active ?? {}) },
  };
  const ui = {
    pick: async (request: { items: () => unknown }) => (await request.items(), options.pick),
    confirm: async (message: string) => {
      questions.push(message);
      return options.confirm ?? true;
    },
    get: (key: string) => store.get(key),
    set: (key: string, value: unknown) => void store.set(key, value),
    log: () => {},
  } as unknown as Ui;
  const hub = new Hub(ui, options.directory ?? '/work');
  hub.client = client as never;
  hub.connection = { status: 'ready' };
  const made = (name: string) => calls.filter(([method]) => method === name).map(([, input]) => input);
  return { hub, management: new Management(hub), calls, questions, store, made };
}

test('versions are assessed against the bundled baseline without blocking', () => {
  const state = (version?: string) => assessCompatibility(version, '0.1.0').state;
  assert.equal(state(TESTED_OPENCODE), 'verified');
  assert.equal(state('2.7.0'), 'verified');
  assert.equal(state('2.6.7'), 'older');
  assert.equal(versionNote('2.7.0'), undefined);
  assert.match(assessCompatibility('2.7.0', '1.1.1').body, /ordinary use/);
  assert.equal(state(near(0, 1)), 'sameLine');
  assert.equal(state(near(1, 0)), 'newer');
  assert.equal(state(near(-1, 0)), 'older');
  assert.equal(state('1.4.2'), 'unsupported');
  assert.equal(state(undefined), 'unknown');
  assert.equal(state('local'), 'unknown');
});

test('only known requests with well-formed values are accepted', () => {
  assert.deepEqual(parseSettingsRequest({ type: 'setPref', key: 'density', value: 'compact', extra: 1 }), {
    type: 'setPref',
    key: 'density',
    value: 'compact',
  });
  assert.deepEqual(parseSettingsRequest({ type: 'openConfig', index: 0 }), { type: 'openConfig', index: 0 });
  for (const raw of [
    null,
    'ready',
    { type: 'unknown' },
    { type: 'load', section: 'secrets' },
    { type: 'setPref', key: 'opencodePath', value: '/tmp/x' },
    { type: 'setPref', key: 'constructor', value: 'x' },
    { type: 'setPref', key: 'density', value: 'huge' },
    { type: 'openConfig', index: '0' },
    { type: 'openConfig', index: -1 },
    { type: 'mcp', name: 'docs', connect: 'yes' },
    { type: 'signIn', id: '' },
  ]) {
    assert.equal(parseSettingsRequest(raw), undefined, JSON.stringify(raw));
  }
});

test('display objects carry only listed fields', async () => {
  const { management } = setup();
  const shown = [
    await management.overview('0.1.0', OFFLINE),
    await management.providers(),
    await management.models(),
    await management.agents(),
    await management.mcp(),
    await management.configFiles(),
  ];
  const text = JSON.stringify(shown);
  assert.ok(!text.includes(SECRET), text);
  assert.ok(!text.includes('abc123secret'), text);
  assert.deepEqual((await management.agents()).skills, [{ name: 'skill', description: 'Does' }]);
  assert.deepEqual((await management.agents()).agents.map((agent) => agent.name), ['build']);
});

test('sign-in arguments come only from a listed provider that offers a sign-in', async () => {
  const { management } = setup();
  assert.deepEqual(await management.signInArgs('acme'), ['auth', 'login', 'acme']);
  await assert.rejects(management.signInArgs('zed'));
  await assert.rejects(management.signInArgs('missing'));
  await assert.rejects(management.signInArgs('--server=x'));
});

test('only a listed model can be made a favorite, and a dropped favorite stays visible', async () => {
  const { management, store } = setup();
  await management.models();
  management.toggleFavorite('made/up');
  management.toggleFavorite('acme/alias');
  assert.deepEqual(store.get('favorites'), ['acme/alias']);
  store.set('favorites', ['gone/model']);
  const gone = (await management.models()).find((row) => row.key === 'gone/model');
  assert.equal(gone?.available, false);
  management.toggleFavorite('gone/model');
  assert.deepEqual(store.get('favorites'), []);
});

test('saved permissions are this project only, and revoking asks first', async () => {
  const declined = setup({ confirm: false });
  assert.deepEqual(
    (await declined.management.permissions()).map((rule) => rule.id),
    ['psv_1'],
  );
  assert.deepEqual(declined.made('permission.saved.list'), [{ projectID: 'prj' }]);
  assert.equal(await declined.management.revoke('psv_1'), false);
  assert.equal(declined.made('permission.saved.remove').length, 0);

  const agreed = setup();
  await assert.rejects(agreed.management.revoke('psv_2'));
  assert.equal(await agreed.management.revoke('psv_1'), true);
  assert.deepEqual(agreed.made('permission.saved.remove'), [{ id: 'psv_1' }]);
  assert.match(agreed.questions[0], /shell: git \*/);
  assert.match(agreed.questions[0], /every chat of this project/);
});

test('MCP servers change only when listed and confirmed', async () => {
  const declined = setup({ confirm: false });
  assert.equal(await declined.management.setMcp('docs', true), false);
  assert.equal(declined.made('mcp.connect').length, 0);

  const agreed = setup();
  await assert.rejects(agreed.management.setMcp('other', true));
  assert.equal(await agreed.management.setMcp('docs', false), true);
  assert.deepEqual(agreed.made('mcp.disconnect'), [{ server: 'docs', location: { directory: '/work' } }]);
  assert.match(agreed.questions[0], /other OpenCode clients/);
});

test('a config file is opened only by its position among documents OpenCode reported', async () => {
  const { management } = setup();
  assert.equal(management.configPath(0), undefined);
  await management.configFiles();
  assert.equal(management.configPath(0), '/home/x/opencode.json');
  assert.equal(management.configPath(1), undefined);
  assert.equal(management.configPath(2), undefined);
  assert.equal(management.configPath(9), undefined);
});

test('reload is confirmed, and held back while requests are waiting', async () => {
  const declined = setup({ confirm: false });
  assert.equal(await declined.management.reload(), false);
  assert.equal(declined.made('location.reload').length, 0);

  const waiting = setup();
  waiting.hub.forms = [{ id: 'frm', sessionID: 'ses', title: 't', fields: [] } as never];
  await assert.rejects(waiting.management.reload(), /waiting/);
  waiting.hub.forms = [];
  assert.equal(await waiting.management.reload(), true);
  assert.equal(waiting.made('location.reload').length, 1);
});

test('an update is refused while chats run and otherwise needs agreement', async () => {
  const busy = setup({ active: { ses_1: {} } });
  await assert.rejects(busy.management.confirmUpdate(), /running/);
  assert.equal(busy.questions.length, 0);

  const idle = setup();
  assert.equal(await idle.management.confirmUpdate(), true);
  assert.match(idle.questions[0], /interrupted/);
});

test('without a connection, OpenCode sections say so and the overview still answers', async () => {
  const { hub, management } = setup();
  hub.client = undefined;
  hub.connection = { status: 'error', message: 'OpenCode 1.4.2 is not supported. Ignition needs OpenCode v2.' };
  assert.equal((await management.overview('0.1.0', OFFLINE)).compatibility.state, 'unsupported');
  for (const read of [
    () => management.providers(),
    () => management.models(),
    () => management.agents(),
    () => management.permissions(),
    () => management.mcp(),
    () => management.configFiles(),
  ]) {
    await assert.rejects(read(), Disconnected);
  }
});

test('a chat mentions only an OpenCode newer than what was tested, or one it cannot use', () => {
  assert.equal(versionNote(TESTED_OPENCODE), undefined);
  assert.equal(versionNote(near(0, -1)), undefined);
  assert.equal(versionNote(near(-1, 0)), undefined);
  assert.equal(versionNote(undefined), undefined);
  assert.equal(versionNote(near(0, 1))?.tone, 'info');
  assert.equal(versionNote(near(1, 0))?.tone, 'warning');
  assert.match(versionNote('3.0.0')!.text, /not supported/);
});

test('the newest release is asked for once, and a failed answer is not kept for long', async () => {
  let now = 0;
  let asked = 0;
  let answer: () => Promise<unknown> = async () => ({ ok: false, status: 503 });
  const read = releaseReader((async () => (asked++, answer())) as unknown as typeof fetch, () => now);
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(asked, 1, 'two looks at once share one request');
  assert.ok(first.error && second.error);

  answer = async () => ({ ok: true, json: async () => ({ version: '9.8.7' }) });
  now += 10 * 60_000;
  assert.deepEqual((await read()).version, '9.8.7');
  now += 10 * 60_000;
  await read();
  assert.equal(asked, 2, 'a good answer is kept');
  await read(true);
  assert.equal(asked, 3, 'unless it is asked for again');
});

test('only something that reads as a version is taken from the registry', async () => {
  for (const version of ['<img src=x>', '9.8.7 && calc', 7, undefined]) {
    const read = releaseReader((async () => ({ ok: true, json: async () => ({ version }) })) as unknown as typeof fetch);
    const release = await read();
    assert.equal(release.version, undefined, String(version));
    assert.ok(release.error, String(version));
  }
});

test('an agent model is written only after a confirmed pick of a listed model', async () => {
  const agreed = setup({ pick: 'acme/alias' });
  assert.equal(await agreed.management.setAgentModel('build'), true);
  assert.deepEqual(agreed.made('config.update'), [{ agents: { build: { model: 'acme/alias' } } }]);
  assert.match(agreed.questions.join(' '), /global/);

  const inherit = setup({ pick: 'inherit' });
  await inherit.management.setAgentModel('build');
  assert.deepEqual(inherit.made('config.update'), [{ agents: { build: { model: null } } }]);

  for (const options of [{ pick: 'acme/alias', confirm: false }, { pick: 'made/up' }, {}]) {
    const refused = setup(options);
    assert.equal(await refused.management.setAgentModel('build'), false);
    assert.equal(refused.made('config.update').length, 0);
  }
  await assert.rejects(setup({ pick: 'inherit' }).management.setAgentModel('title'), /no longer lists/);
});

test('the agent model picker marks favorites, and the confirmation names the agent id and its reach', async () => {
  const asked = setup({ pick: 'acme/alias' });
  asked.store.set('favorites', ['acme/alias']);
  let rows: { label: string }[] = [];
  asked.hub.ui.pick = async (request) => {
    rows = await request.items();
    return 'acme/alias';
  };
  await asked.management.setAgentModel('build');
  assert.match(rows[1].label, /star-full/);
  assert.match(asked.questions.join(' '), /\(id: build\).*all projects.*defined only by this project/s);
});
