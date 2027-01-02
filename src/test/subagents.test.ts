import assert from 'node:assert/strict';
import test from 'node:test';
import { readyHub, until } from './fakes';

test('Hub.subagents orders waiting > running > completed/failed/unknown and preserves actual model attribution', async () => {
  const { hub, client, posted } = await readyHub({
    permissions: [{ id: 'perm_1', sessionID: 'sub_wait', action: 'bash', resource: 'npm test', status: 'pending' }],
  });

  // The running child's individual lookup and the parent-filtered list must agree.
  const get = client.session.get;
  client.session.get = async (input: any) =>
    input.sessionID === 'sub_run' ? { id: 'sub_run', parentID: 'ses_1' } : get(input);

  client.session.list = async (input: any) => {
    if (input?.parentID === 'ses_1') {
      return {
        data: [
          {
            id: 'sub_done',
            parentID: 'ses_1',
            title: 'Inspect repo',
            agent: 'explore',
            model: { providerID: 'openrouter', id: 'glm-5.3' },
            outcome: 'succeeded',
            time: { created: 1000, busy: 1000, idle: 5000 },
          },
          {
            id: 'sub_run',
            parentID: 'ses_1',
            title: 'Run tests',
            model: { providerID: 'opencode', id: 'mimo' },
            time: { created: 2000, busy: 2500 },
          },
          {
            id: 'sub_wait',
            parentID: 'ses_1',
            title: 'Review edit',
            time: { created: 1500 },
          },
          {
            id: 'sub_unknown',
            parentID: 'ses_1',
            title: '',
            time: { created: 500 },
          },
        ],
        cursor: {},
      };
    }
    return { data: [], cursor: {} };
  };

  hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'sub_run' } });

  const chat = hub.createChat((m) => posted.push(m));
  await chat.open('ses_1');
  await chat.handle({ type: 'listSubagents' });

  const subMsg = [...posted].reverse().find((m) => m.type === 'subagents');
  assert.ok(subMsg && subMsg.type === 'subagents');
  assert.equal(subMsg.sessionID, 'ses_1');
  assert.deepEqual(
    subMsg.items.map((i: any) => ({ id: i.id, status: i.status, model: i.model, waiting: i.waiting })),
    [
      { id: 'sub_wait', status: 'waiting', model: undefined, waiting: 'permission' },
      { id: 'sub_run', status: 'running', model: 'MiMo', waiting: undefined },
      { id: 'sub_done', status: 'completed', model: 'openrouter/glm-5.3', waiting: undefined },
      { id: 'sub_unknown', status: 'unknown', model: undefined, waiting: undefined },
    ],
  );
  // Parent is idle while child runs/waits, yet runningAgents and waitingAgents reflect children.
  assert.equal(chat.state().busy, false);
  assert.equal(chat.state().agentsRunning, 1);
  assert.equal(chat.state().agentsWaiting, 1);
  hub.dispose();
});

test('Hub.subagents maps failed and interrupted terminal outcomes independently', async () => {
  const { hub, client, posted } = await readyHub();
  client.session.list = async (input: any) => {
    if (input?.parentID === 'ses_1') {
      return {
        data: [
          {
            id: 'sub_fail',
            parentID: 'ses_1',
            title: 'Failing child',
            agent: 'reviewer',
            model: { providerID: 'openrouter', id: 'glm-5.3' },
            outcome: 'failed',
            time: { created: 1000, busy: 1000, idle: 4000 },
          },
          {
            id: 'sub_int',
            parentID: 'ses_1',
            title: 'Interrupted child',
            agent: 'explorer',
            outcome: 'interrupted',
            time: { created: 1000, busy: 1000, idle: 3000 },
          },
          {
            id: 'sub_ok',
            parentID: 'ses_1',
            title: 'Completed child',
            outcome: 'succeeded',
            time: { created: 1000, busy: 1000, idle: 2000 },
          },
        ],
        cursor: {},
      };
    }
    return { data: [], cursor: {} };
  };

  const chat = hub.createChat((m) => posted.push(m));
  await chat.open('ses_1');
  await chat.handle({ type: 'listSubagents' });
  const subMsg = [...posted].reverse().find((m) => m.type === 'subagents');
  assert.ok(subMsg && subMsg.type === 'subagents');
  assert.deepEqual(
    subMsg.items.map((i: any) => ({ id: i.id, status: i.status, agent: i.agent })),
    [
      { id: 'sub_fail', status: 'failed', agent: 'reviewer' },
      { id: 'sub_int', status: 'interrupted', agent: 'explorer' },
      { id: 'sub_ok', status: 'completed', agent: undefined },
    ],
  );
  hub.dispose();
});

test('a session OpenCode does not name as a child of the chat is not taken for one', async () => {
  const { hub, client } = await readyHub();
  client.session.list = async () => ({ data: [{ id: 'ses_other', title: 'Someone else' }, { id: 'sub_1', parentID: 'ses_1', title: 'Mine' }], cursor: {} });
  assert.deepEqual((await hub.subagents('ses_1')).map((item) => item.id), ['sub_1']);
  // Otherwise what was allowed for this chat would be answered for that one too.
  assert.equal(hub.belongsTo('ses_other', 'ses_1'), false);
  hub.dispose();
});

test('subagents that were already running are placed under their chat after a reload, however deep', async () => {
  const { hub, client } = await readyHub();
  const parents: Record<string, string | undefined> = { sub_deep: 'sub_1', sub_1: 'ses_1', sub_late: 'ses_1' };
  const { get } = client.session;
  Object.assign(client.session, {
    active: async () => ({ sub_deep: {} }),
    get: async (input: { sessionID: string }) =>
      input.sessionID in parents
        ? { id: input.sessionID, parentID: parents[input.sessionID], location: { directory: '/work' } }
        : get(input),
  });
  // A connection knows nothing but what OpenCode answers now: no event has named any parent.
  await hub.onReady(client);
  const chat = hub.createChat(() => {});
  await chat.open('ses_1');
  assert.equal(hub.runningFor('ses_1'), true);
  assert.equal(chat.state().agentsRunning, 1);

  hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'sub_late' } });
  await until(() => chat.state().agentsRunning === 2);
  hub.dispose();
});

test('child session exposes parentSessionID and openChat routes through onOpenChat', async () => {
  const { hub, client, chat } = await readyHub();
  const baseGet = client.session.get;
  client.session.get = async (input: any) => {
    if (input?.sessionID === 'sub_1') {
      return { id: 'sub_1', parentID: 'ses_1', title: 'Child task', agent: 'plan', location: { directory: '/work' } };
    }
    return baseGet(input);
  };

  const opened: string[] = [];
  chat.onOpenChat = async (id) => {
    opened.push(id);
  };
  await chat.open('sub_1');
  assert.equal(chat.state().parentSessionID, 'ses_1');

  await chat.handle({ type: 'openChat', sessionID: 'ses_1' });
  assert.deepEqual(opened, ['ses_1']);

  hub.onStatus('error', 'lost');
  const disconnectedMsgs: any[] = [];
  const chat2 = hub.createChat((m) => disconnectedMsgs.push(m));
  await chat2.handle({ type: 'listSubagents' });
  const empty = disconnectedMsgs.find((m) => m.type === 'subagents');
  assert.deepEqual(empty, { type: 'subagents', sessionID: '', items: [] });
  hub.dispose();
});

test('the agents button counts new failures until the list is shown', async () => {
  const { hub, client } = await readyHub();
  const child = (id: string, outcome: string, idle: number) => ({ id, parentID: 'ses_1', title: id, outcome, time: { created: 1, busy: 1, idle } });
  let children = [child('sub_old', 'failed', 1000)];
  client.session.list = async (input: any) => ({ data: input?.parentID === 'ses_1' ? children : [], cursor: {} });
  const chat = hub.createChat(() => {});
  await chat.open('ses_1');
  await until(() => chat.state().agentsTotal === 1);
  // It failed before this view was opened.
  assert.equal(chat.state().agentsFailed, 0);
  assert.equal(chat.state().agentsDone, false);

  hub.onEvent({ type: 'session.created', data: { sessionID: 'sub_new', parentID: 'ses_1' } });
  hub.onEvent({ type: 'session.execution.started', data: { sessionID: 'sub_new' } });
  await until(() => chat.state().agentsRunning === 1);
  children = [...children, child('sub_new', 'failed', Date.now() + 1000)];
  hub.onEvent({ type: 'session.execution.failed', data: { sessionID: 'sub_new' } });
  await until(() => chat.state().agentsFailed === 1);

  children[1].time.idle = Date.now() - 1;
  await chat.handle({ type: 'listSubagents' });
  assert.equal(chat.state().agentsFailed, 0);
  children = [child('sub_ok', 'succeeded', 1000)];
  await chat.handle({ type: 'listSubagents' });
  assert.equal(chat.state().agentsDone, true);
  hub.dispose();
});
