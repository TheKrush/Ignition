import assert from 'node:assert/strict';
import test from 'node:test';
import { addRules, covered, readRules } from '../core/session-allow';

const rules = addRules([], '/work', 'ses_1', 'shell', ['git status *']);

test('an allowance covers matching requests of that chat and action only', () => {
  assert.ok(covered(rules, 'ses_1', 'shell', ['git status']));
  assert.ok(covered(rules, 'ses_1', 'shell', ['git status --short']));
  assert.ok(!covered(rules, 'ses_2', 'shell', ['git status']));
  assert.ok(!covered(rules, 'ses_1', 'edit', ['git status']));
  assert.ok(!covered(rules, 'ses_1', 'shell', ['git push']));
  assert.ok(!covered(rules, 'ses_1', 'shell', ['git statusx']));
  // One resource outside it means the user is asked about the whole request.
  assert.ok(!covered(rules, 'ses_1', 'shell', ['git status', 'rm -rf build']));
  assert.ok(!covered(rules, 'ses_1', 'shell', []));
});

test('pattern characters are literal and stored data is checked', () => {
  const literal = addRules([], '/work', 'ses_1', 'read', ['a.(b)']);
  assert.ok(covered(literal, 'ses_1', 'read', ['a.(b)']));
  assert.ok(!covered(literal, 'ses_1', 'read', ['axb']));
  assert.deepEqual(readRules([{ sessionID: 1 }, null, rules[0]]), [rules[0]]);
  assert.equal(addRules(rules, '/work', 'ses_1', 'shell', ['git status *']).length, 1);
  assert.equal(addRules(rules, '/other', 'ses_1', 'shell', ['git status *']).length, 2, 'another folder is another choice');
  const { directory: _, ...unplaced } = rules[0];
  assert.deepEqual(readRules([unplaced]), [], 'one stored without its folder is asked about again');
});
