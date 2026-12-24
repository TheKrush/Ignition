import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanRef, formatRef, modelDetail, modelKey, pickerSections, resolveSelection, sameRef, type Catalog } from '../core/models';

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

test('a model an agent pins that is gone is reported and never replaced', () => {
  const broken: Catalog = { ...catalog, agents: [agent('plan', { model: { providerID: 'x', id: 'gone' } })] };
  const selection = resolveSelection({ catalog: broken, lastModel: MIMO });
  assert.equal(selection.model, undefined);
  assert.deepEqual(selection.unavailable, { providerID: 'x', id: 'gone' });
  assert.match(selection.warnings.join(' '), /x\/gone is not available/);
});

test('a picked model that is gone is reported and never replaced', () => {
  const selection = resolveSelection({ catalog, pickedModel: { providerID: 'x', id: 'gone' }, lastModel: MIMO });
  assert.equal(selection.model, undefined);
  assert.deepEqual(selection.unavailable, { providerID: 'x', id: 'gone' });
});

test('a remembered or default model that is gone is skipped with a warning', () => {
  const selection = resolveSelection({
    catalog: { ...catalog, agents: [agent('free')] },
    lastModel: { providerID: 'x', id: 'gone' },
  });
  assert.deepEqual(selection.model, MIMO);
  assert.match(selection.warnings.join(' '), /x\/gone is not available/);
});

test('the model a chat already uses stays visible even when the catalog lacks it', () => {
  const selection = resolveSelection({ catalog, session: { agent: 'plan', model: { providerID: 'x', id: 'gone' } } });
  assert.deepEqual(selection.model, { providerID: 'x', id: 'gone' });
  assert.equal(selection.source, 'session');
  assert.match(selection.warnings.join(' '), /not in the model list/);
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

test('the picker keeps favorites on top and in their provider group, and lists recents once', () => {
  const sections = pickerSections(catalog, ['lmstudio/qwen'], ['opencode/mimo', 'lmstudio/qwen', 'gone/model']);
  assert.deepEqual(
    sections.map((section) => [section.kind, section.models.map(modelKey)[0]]),
    [
      ['favorite', 'lmstudio/qwen'],
      ['recent', 'opencode/mimo'],
      ...sections.filter((section) => section.kind === 'provider').map((section) => ['provider', modelKey(section.models[0])]),
    ],
  );
  const grouped = sections.filter((section) => section.kind === 'provider').flatMap((section) => section.models.map(modelKey));
  assert.ok(grouped.includes('lmstudio/qwen'));
  assert.ok(!grouped.includes('opencode/mimo'));
});

test('a provider filter shows only that provider, and what is picked is what resolves', () => {
  const sections = pickerSections(catalog, ['lmstudio/qwen'], ['opencode/mimo'], 'lmstudio');
  const listed = sections.flatMap((section) => section.models);
  assert.ok(listed.length);
  assert.ok(listed.every((entry) => entry.providerID === 'lmstudio'));
  const picked = { providerID: listed[0].providerID, id: listed[0].id };
  assert.deepEqual(resolveSelection({ catalog, pickedModel: picked }).model, picked);
});

test('favorites are sorted alphabetically by display name with provider tie-breaker while recents stay in recency order', () => {
  const multi: Catalog = {
    models: [
      model('zprov', 'm1', { name: 'Alpha' }),
      model('aprov', 'm2', { name: 'Alpha' }),
      model('aprov', 'm3', { name: 'Zeta' }),
      model('aprov', 'm4', { name: 'Beta' }),
    ],
    agents: [agent('free')],
  };
  const sections = pickerSections(
    multi,
    ['aprov/m3', 'zprov/m1', 'aprov/m2'],
    ['aprov/m4', 'aprov/m3'],
  );
  const favs = sections.find((s) => s.kind === 'favorite')!.models.map(modelKey);
  assert.deepEqual(favs, ['aprov/m2', 'zprov/m1', 'aprov/m3']);
  const recents = sections.find((s) => s.kind === 'recent')!.models.map(modelKey);
  assert.deepEqual(recents, ['aprov/m4']);
});
