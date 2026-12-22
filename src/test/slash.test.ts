import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSlash, slashEntries, slashMatches } from '../core/slash';

const entries = slashEntries(
  [{ name: 'review', description: 'Review the diff' }, { name: 'compact', description: 'Project compact' }, { name: 'bad name' }],
  [{ id: 'skl_1', name: 'deploy', description: 'x'.repeat(500), content: 'secret steps', path: '/somewhere' } as never, { name: 'no-id' }],
);

test('slash entries keep names and descriptions only, and a project cannot take over an action', () => {
  assert.deepEqual(
    entries.map((entry) => `${entry.kind}:${entry.name}`),
    ['action:compact', 'action:new', 'action:model', 'action:agent', 'command:review', 'skill:deploy'],
  );
  const skill = entries.at(-1)!;
  assert.deepEqual(Object.keys(skill).sort(), ['description', 'id', 'kind', 'name']);
  assert.equal(skill.description?.length, 200);
});

test('only a known command or action is taken from a message', () => {
  assert.equal(parseSlash('/review the last commit', entries)?.args, 'the last commit');
  assert.equal(parseSlash('  /new  ', entries)?.entry.kind, 'action');
  assert.equal(parseSlash('/new idea for the parser', entries), undefined);
  assert.equal(parseSlash('/etc/hosts is wrong', entries), undefined);
  assert.equal(parseSlash('/deploy now', entries), undefined, 'a skill is attached, not typed');
  assert.equal(parseSlash('see /review', entries), undefined);
});

test('the list follows a name being typed and closes after it', () => {
  assert.deepEqual(slashMatches('/re', entries).map((entry) => entry.name), ['review']);
  assert.equal(slashMatches('/', entries).length, entries.length);
  assert.deepEqual(slashMatches('/review ', entries), []);
  assert.deepEqual(slashMatches('hello', entries), []);
});

test('a name typed in full is offered ahead of longer ones', () => {
  const listed = slashEntries([{ name: 'test-all' }, { name: 'test' }], []);
  assert.deepEqual(slashMatches('/test', listed).map((entry) => entry.name), ['test', 'test-all']);
});
