// The connection against a scripted service: no real process, port or registration is touched.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TESTED_OPENCODE } from '../core/compatibility';
import { Connection, type Client, type ConnectionDeps, type Endpoint } from '../host/connection';

const endpoint = (name: string) => ({ url: `http://127.0.0.1/${name}` }) as unknown as Endpoint;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check: () => boolean, ms = 2000) => {
  for (let waited = 0; !check(); waited += 5) {
    if (waited > ms) throw new Error('timed out waiting');
    await wait(5);
  }
};

type Script = {
  info?: (signal: AbortSignal | undefined) => Promise<{ version: string }>;
  subscribe?: (options: { signal: AbortSignal; onActivity?: () => void }) => AsyncIterable<unknown>;
};

function harness(scripts: Script[], options: ConstructorParameters<typeof Connection>[3] = {}) {
  /** What the registration file would lead `discover` to. */
  const registered: { endpoint?: Endpoint; alive?: boolean; restart?: () => Promise<Endpoint> } = {};
  const messages: string[] = [];
  const calls: string[] = [];
  const statuses: string[] = [];
  let made = 0;
  const deps: ConnectionDeps = {
    discover: async () => registered.endpoint,
    safeToStart: async () => !registered.alive,
    start: async () => {
      calls.push('start');
      return endpoint(`e${calls.length}`);
    },
    restart: async () => {
      calls.push('restart');
      return (await registered.restart!())!;
    },
    make: (target) => {
      probed.push(target.url);
      const script = scripts[Math.min(made++, scripts.length - 1)];
      const client = {
        server: {
          info: async (request?: { signal?: AbortSignal }) => {
            calls.push('info');
            return (script.info ?? (async () => ({ version: TESTED_OPENCODE })))(request?.signal);
          },
        },
        event: {
          subscribe: (request: { signal: AbortSignal; onActivity?: () => void }) =>
            (script.subscribe ??
              (async function* (req: { signal: AbortSignal }) {
                await new Promise((resolve) => req.signal.addEventListener('abort', resolve));
              }))(request),
        },
      };
      return client as unknown as Client;
    },
  };
  const probed: string[] = [];
  const connection = new Connection(
    () => 'opencode',
    {
      onStatus: (status, message) => {
        statuses.push(status);
        if (message) messages.push(message);
      },
      onReady: () => void calls.push('ready'),
      onEvent: () => {},
    },
    deps,
    { backoff: [5], infoTimeoutMs: 30, idleMs: 60, ...options },
  );
  return { connection, calls, statuses, messages, registered, probed };
}

/** Runs the connection until `check` holds, and stops it whether or not that happens. */
async function run(connection: Connection, check: () => boolean): Promise<void> {
  connection.start();
  try {
    await until(check);
  } finally {
    connection.dispose();
  }
}

const count = (calls: string[], wanted: string) => calls.filter((call) => call === wanted).length;
const refused = async (): Promise<never> => {
  throw new Error('Transport: fetch failed');
};
const rejected = async (): Promise<never> => {
  throw Object.assign(new Error('Authentication required'), { name: 'UnauthorizedError', _tag: 'UnauthorizedError' });
};

const hang = (signal: AbortSignal | undefined) =>
  new Promise<{ version: string }>((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')));
  });

async function* oneEvent() {
  yield { type: 'server.connected' };
}

/** An event, then a stream that stays open until it is aborted. */
async function* staysOpen(request: { signal: AbortSignal }) {
  yield { type: 'server.connected' };
  await new Promise((resolve) => request.signal.addEventListener('abort', resolve));
}

test('a known service that is slow to answer is waited for and never replaced', async () => {
  const { connection, calls } = harness([
    { subscribe: oneEvent }, // first attach: stream ends at once, so the loop reconnects
    { info: hang },
    { info: hang },
    { subscribe: staysOpen },
  ]);
  connection.start();
  await until(() => calls.filter((call) => call === 'ready').length >= 2);
  connection.dispose();
  assert.equal(calls.filter((call) => call === 'start').length, 1, 'one start, for the first attach only');
});

test('a known service that is gone is looked for again', async () => {
  const refused = async () => {
    throw Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' });
  };
  const { connection, calls } = harness([{ subscribe: oneEvent }, { info: refused }, { info: refused }, {}]);
  connection.start();
  await until(() => calls.filter((call) => call === 'start').length >= 2);
  connection.dispose();
  // One refusal is not enough: the second probe had to fail too before anything was started.
  assert.deepEqual(calls.slice(0, 6), ['start', 'info', 'ready', 'info', 'info', 'start']);
});

test('a single refused connection does not ask for a new service', async () => {
  const refused = async () => {
    throw new Error('Transport: fetch failed');
  };
  const { connection, calls } = harness([{ subscribe: oneEvent }, { info: refused }, { subscribe: staysOpen }]);
  connection.start();
  await until(() => calls.filter((call) => call === 'ready').length >= 2);
  connection.dispose();
  assert.equal(calls.filter((call) => call === 'start').length, 1);
});

test('credentials rejected twice running lead to looking for the service again', async () => {
  const { connection, calls } = harness([{ subscribe: oneEvent }, { info: rejected }, { info: rejected }, {}]);
  await run(connection, () => count(calls, 'start') >= 2);
  assert.deepEqual(calls.slice(0, 6), ['start', 'info', 'ready', 'info', 'info', 'start']);
});

test('one rejected answer does not ask for a new service', async () => {
  const { connection, calls } = harness([{ subscribe: oneEvent }, { info: rejected }, { subscribe: staysOpen }]);
  await run(connection, () => count(calls, 'ready') >= 2);
  assert.equal(count(calls, 'start'), 1);
});

test('refusals separated by a slow answer are not in a row', async () => {
  const { connection, calls } = harness([
    { subscribe: oneEvent },
    { info: refused },
    { info: hang },
    { info: refused },
    { subscribe: staysOpen },
  ]);
  await run(connection, () => count(calls, 'ready') >= 2);
  assert.equal(count(calls, 'start'), 1);
});

test('a refusal at one address does not count against the service found at another', async () => {
  // The replacement is registered as the old address refuses, so the next probe goes to it.
  const replacedOnRefusal = async (): Promise<never> => {
    registered.endpoint = endpoint('new');
    return refused();
  };
  const { connection, calls, registered } = harness([
    { subscribe: oneEvent },
    { info: replacedOnRefusal },
    { info: refused },
    { subscribe: staysOpen },
  ]);
  registered.endpoint = endpoint('old');
  await run(connection, () => count(calls, 'ready') >= 2);
  assert.equal(count(calls, 'start'), 0);
});

test('a slow first answer after starting a service does not start it again', async () => {
  const { connection, calls } = harness([{ info: hang }, { info: hang }, { subscribe: staysOpen }]);
  await run(connection, () => calls.includes('ready'));
  assert.equal(count(calls, 'start'), 1);
});

test('an unsupported registered service is left alone', async () => {
  const { connection, calls, statuses, registered } = harness([{ info: async () => ({ version: '1.9.0' }) }]);
  registered.endpoint = endpoint('old');
  await run(connection, () => statuses.filter((status) => status === 'error').length >= 3);
  assert.ok(!calls.includes('start'));
});

test('a healthy registered service is used without starting one, on first connect and after it is replaced', async () => {
  const { connection, calls, registered, probed } = harness([
    {
      subscribe: async function* () {
        yield { type: 'server.connected' };
        // Replaced while this window was connected to it.
        registered.endpoint = endpoint('replacement');
      },
    },
    { subscribe: staysOpen },
  ]);
  registered.endpoint = endpoint('registered');
  await run(connection, () => count(calls, 'ready') >= 2);
  assert.ok(!calls.includes('start'));
  assert.deepEqual(probed, [endpoint('registered').url, endpoint('replacement').url]);
});

test('a service that never answers info is given up on after the deadline', async () => {
  const { connection, calls, statuses } = harness([{ info: hang }]);
  connection.start();
  await until(() => statuses.includes('error'));
  connection.dispose();
  assert.ok(calls.includes('start'));
});

test('an unsupported OpenCode version is reported, not used', async () => {
  const { connection, calls, statuses } = harness([{ info: async () => ({ version: '1.9.0' }) }]);
  connection.start();
  await until(() => statuses.includes('error'));
  connection.dispose();
  assert.ok(!calls.includes('ready'));
});

test('a silent event stream is dropped and reconnected', async () => {
  let streams = 0;
  const silent = (request: { signal: AbortSignal }) =>
    (async function* () {
      streams++;
      yield { type: 'server.connected' };
      await new Promise((resolve) => request.signal.addEventListener('abort', resolve));
    })();
  const { connection } = harness([{ subscribe: silent }]);
  connection.start();
  await until(() => streams >= 2);
  connection.dispose();
});

test('a quiet stream that keeps pinging is left alone', async () => {
  let streams = 0;
  const pinging = (request: { signal: AbortSignal; onActivity?: () => void }) =>
    (async function* () {
      streams++;
      yield { type: 'server.connected' };
      const beat = setInterval(() => request.onActivity?.(), 15);
      await new Promise((resolve) => request.signal.addEventListener('abort', resolve));
      clearInterval(beat);
    })();
  const { connection } = harness([{ subscribe: pinging }]);
  connection.start();
  await wait(250);
  connection.dispose();
  assert.equal(streams, 1);
});

test('disposing while the service is being started connects nothing', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const calls: string[] = [];
  const connection = new Connection(
    () => 'opencode',
    { onStatus: () => {}, onReady: () => void calls.push('ready'), onEvent: () => {} },
    {
      discover: async () => undefined,
      safeToStart: async () => true,
      start: async () => {
        await gate;
        return endpoint('late');
      },
      restart: async () => endpoint('unused'),
      make: () => {
        calls.push('make');
        return {} as Client;
      },
    },
    { backoff: [5] },
  );
  connection.start();
  await wait(10);
  connection.dispose();
  release();
  await wait(30);
  assert.deepEqual(calls, []);
});

test('while a confirmed restart is under way, no other service is started, and the new one is used', async (t) => {
  // The event stream drops as the old service stops, which would otherwise start one.
  const { connection, calls, registered } = harness([
    { info: async () => (registered.endpoint ? { version: TESTED_OPENCODE } : refused()), subscribe: staysOpen },
  ], { idleMs: 10_000 });
  registered.endpoint = endpoint('old');
  t.after(() => connection.dispose());
  let finish!: (next: Endpoint) => void;
  registered.restart = () => new Promise((resolve) => (finish = resolve));
  connection.start();
  await until(() => calls.includes('ready'));
  const restarted = connection.restartManaged();
  // Asked for again meanwhile: refused, and the loop is still held.
  registered.restart = async () => Promise.reject(new Error('already in progress'));
  await assert.rejects(connection.restartManaged(), /already in progress/);
  registered.endpoint = undefined;
  connection.retry();
  await wait(60);
  assert.equal(count(calls, 'start'), 0);
  registered.endpoint = endpoint('new');
  finish(registered.endpoint);
  await restarted;
  await until(() => count(calls, 'ready') === 2);
  assert.equal(connection.currentEndpoint()?.url, endpoint('new').url);
  assert.equal(count(calls, 'start'), 0);
});

test('a restart that was refused leaves the connection as it is', async (t) => {
  const { connection, calls, registered } = harness([{ subscribe: staysOpen }], { idleMs: 10_000 });
  registered.endpoint = endpoint('old');
  registered.restart = async () => Promise.reject(new Error('not ours'));
  t.after(() => connection.dispose());
  connection.start();
  await until(() => calls.includes('ready'));
  await assert.rejects(connection.restartManaged(), /not ours/);
  await wait(60);
  assert.equal(count(calls, 'ready'), 1, 'every open chat is read again after a reconnect, so there is none');
  assert.equal(count(calls, 'start'), 0);
});

// A failed probe does not show that a service is gone: only the registered process does.
test('a registered process that is not answering is never started over', async () => {
  const { connection, calls, statuses, messages, registered } = harness([{}]);
  registered.alive = true;
  connection.start();
  await until(() => statuses.filter((status) => status === 'error').length >= 3).finally(() => connection.dispose());
  assert.ok(!calls.includes('start'));
  assert.match(messages.join(' '), /will not stop or replace it/);
});

test('refused connections do not start a second service while the registered process is alive', async () => {
  const refused = async () => {
    throw new Error('fetch failed: ECONNREFUSED');
  };
  const { connection, calls, registered } = harness([{ info: refused }]);
  registered.endpoint = endpoint('registered');
  registered.alive = true;
  connection.start();
  await until(() => count(calls, 'info') >= 4).finally(() => connection.dispose());
  assert.ok(!calls.includes('start'));
});
