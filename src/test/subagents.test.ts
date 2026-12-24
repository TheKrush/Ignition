import assert from 'node:assert/strict';
import test from 'node:test';
import { parseMessage } from '../host/validate';
import { readyHub } from './fakes';

test('validate accepts listSubagents webview request', () => {
  assert.deepEqual(parseMessage({ type: 'listSubagents' }), { message: { type: 'listSubagents' } });
});

test('Hub.subagents orders waiting > running > completed/failed/unknown and preserves actual model attribution', async () => {
  const { hub, client, posted } = await readyHub({
    permissions: [{ id: 'perm_1', sessionID: 'sub_wait', action: 'bash', resource: 'npm test', status: 'pending' }],
  });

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
});
