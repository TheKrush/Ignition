import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanRef, formatRef, modelDetail, resolveSelection, sameRef, type Catalog } from '../core/models';

const MIMO = { providerID: 'opencode', id: 'mimo' };
const QWEN = { providerID: 'lmstudio', id: 'qwen' };

const model = (providerID: string, id: string, extra: Partial<Catalog['models'][number]> = {}) => ({
  providerID,
  providerName: providerID,
  id,
  modelID: id,
  name: id.toUpperCase(),
  variants: [] as string[],
  ...extra,
});

const agent = (id: string, extra: Partial<Catalog['agents'][number]> = {}) => ({
  id,
  name: id,
  mode: 'primary' as const,
  hidden: false,
  ...extra,
});

// The reported setup: default model MiMo, default agent `plan` pinned to Qwen.
const catalog: Catalog = {
  models: [
    model('opencode', 'mimo', { variants: ['low', 'high'] }),
    model('lmstudio', 'qwen'),
    model('opencode', 'fast', { modelID: 'vendor/real-model' }),
  ],
  agents: [agent('plan', { model: QWEN }), agent('free'), agent('mimo-build', { model: MIMO })],
  serverDefault: MIMO,
};

test('a new chat shows the pinned model of the default agent, not the default model', () => {
  const selection = resolveSelection({ catalog });
  assert.deepEqual(selection.model, QWEN);
  assert.equal(selection.source, 'agent');
  assert.equal(selection.agent?.id, 'plan');
});

test('the last used model never overrides a pinned agent', () => {
  const selection = resolveSelection({ catalog, lastModel: MIMO });
  assert.deepEqual(selection.model, QWEN);
});

test('an unpinned agent uses the last used model, then the server default', () => {
  assert.equal(resolveSelection({ catalog, pickedAgent: 'free', lastModel: QWEN }).source, 'recent');
  assert.equal(resolveSelection({ catalog, pickedAgent: 'free' }).source, 'default');
});

test('a pick in this chat wins and survives an agent change', () => {
  const selection = resolveSelection({ catalog, pickedModel: MIMO, pickedAgent: 'plan' });
  assert.deepEqual(selection.model, MIMO);
  assert.equal(selection.source, 'picked');
});

test('changing agent in an existing chat follows the new agent', () => {
  const session = { agent: 'plan', model: QWEN };
  assert.deepEqual(resolveSelection({ catalog, session }).model, QWEN);
  assert.deepEqual(resolveSelection({ catalog, session, pickedAgent: 'mimo-build' }).model, MIMO);
  // An unpinned agent keeps the chat's model.
  assert.deepEqual(resolveSelection({ catalog, session, pickedAgent: 'free', lastModel: MIMO }).model, QWEN);
});

test('a session without a stored model resolves like the server does', () => {
  assert.deepEqual(resolveSelection({ catalog, session: { agent: 'plan' } }).model, QWEN);
});

test('unavailable models are reported instead of silently replaced', () => {
  const broken: Catalog = { ...catalog, agents: [agent('plan', { model: { providerID: 'x', id: 'gone' } })] };
  const selection = resolveSelection({ catalog: broken });
  assert.deepEqual(selection.model, MIMO);
  assert.match(selection.warnings.join(' '), /x\/gone is not available/);
});

test('variants are kept only when the model offers them', () => {
  assert.deepEqual(cleanRef(catalog, { ...MIMO, variant: 'high' }), { ...MIMO, variant: 'high' });
  assert.deepEqual(cleanRef(catalog, { ...MIMO, variant: 'default' }), MIMO);
  assert.deepEqual(cleanRef(catalog, { ...QWEN, variant: 'high' }), QWEN);
  const selection = resolveSelection({ catalog, pickedModel: { ...MIMO, variant: 'ultra' } });
  assert.match(selection.warnings.join(' '), /ultra/);
});

test('refs compare `default` as no variant, and aliases show the upstream id', () => {
  assert.ok(sameRef(MIMO, { ...MIMO, variant: 'default' }));
  assert.ok(!sameRef(MIMO, { ...MIMO, variant: 'high' }));
  assert.equal(formatRef({ ...MIMO, variant: 'high' }), 'opencode/mimo#high');
  assert.equal(modelDetail(catalog, { providerID: 'opencode', id: 'fast' }), 'opencode/fast -> vendor/real-model');
});
