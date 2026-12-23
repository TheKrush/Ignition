// User folders and pins: stored data is read defensively, and every chat has one predictable place.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createFolder,
  deleteFolder,
  emptyOrganization,
  forget,
  groupChats,
  archivable,
  moveFolder,
  moveToFolder,
  pin,
  readOrganization,
  renameFolder,
  ungroup,
  unpin,
  type ChatRow,
  type Organization,
} from '../core/organize';

const row = (id: string, updated: number, extra: Partial<ChatRow> = {}): ChatRow => ({ id, updated, waiting: false, ...extra });
const listed = (org: Organization, rows: ChatRow[]) =>
  groupChats(org, rows).map((group) => [group.name, group.rows.map((entry) => entry.id)]);
const two = () => createFolder(createFolder(emptyOrganization(), 'a', 'Alpha'), 'b', 'Beta');

test('missing or malformed stored data reads as empty', () => {
  for (const raw of [undefined, null, 'x', 7, true, [], {}, { folders: 'x', folderOf: [], pinned: {} }]) {
    assert.deepEqual(readOrganization(raw), emptyOrganization(), JSON.stringify(raw));
  }
});

test('bad entries, duplicates and assignments to unknown folders are dropped', () => {
  const raw = {
    folders: [
      null,
      'x',
      { id: 1, name: 'n' },
      { id: '', name: 'n' },
      { id: 'blank', name: '  ' },
      { id: 'a', name: '  Alpha  ' },
      { id: 'a', name: 'Again' },
    ],
    folderOf: { s1: 'a', s2: 'gone', s3: 5, s4: 'blank', '': 'a' },
    pinned: ['s1', 's1', '', 3, null, 's2'],
    extra: 'x',
  };
  assert.deepEqual(readOrganization(raw), { folders: [{ id: 'a', name: 'Alpha' }], folderOf: { s1: 'a' }, pinned: ['s1', 's2'] });
});

test('ids that name prototype members are ordinary ids', () => {
  const stored = JSON.parse('{"folders":[{"id":"__proto__","name":"Odd"}],"folderOf":{"__proto__":"__proto__"},"pinned":["constructor"]}');
  const org = readOrganization(stored);
  assert.ok(Object.hasOwn(org.folderOf, '__proto__'));
  assert.equal(Object.getPrototypeOf(org.folderOf), Object.prototype);
  assert.deepEqual(readOrganization(JSON.parse(JSON.stringify(org))), org);
  const rows = [row('__proto__', 3), row('constructor', 2), row('toString', 1)];
  assert.deepEqual(listed(org, rows), [
    ['Pinned', ['constructor']],
    ['Odd', ['__proto__']],
    ['Ungrouped', ['toString']],
    ['Archived', []],
  ]);
  const moved = moveToFolder(two(), '__proto__', 'a');
  assert.ok(Object.hasOwn(moved.folderOf, '__proto__'));
  assert.ok(!Object.hasOwn(ungroup(moved, '__proto__').folderOf, '__proto__'));
  const same = emptyOrganization();
  assert.equal(ungroup(same, 'toString'), same);
  assert.equal(moveToFolder(same, 's', '__proto__'), same);
});

test('folder names are trimmed and capped, and blank ones change nothing', () => {
  const org = two();
  assert.equal(createFolder(org, 'c', '   '), org);
  assert.equal(renameFolder(org, 'a', ''), org);
  assert.equal(createFolder(org, 'a', 'Twice'), org);
  assert.equal(renameFolder(org, 'gone', 'Name'), org);
  assert.equal(renameFolder(org, 'a', '  New  ').folders[0].name, 'New');
  assert.equal(createFolder(org, 'c', 'x'.repeat(80)).folders[2].name, 'x'.repeat(60));
  assert.equal(renameFolder(org, 'a', `${'x'.repeat(59)} y`).folders[0].name, 'x'.repeat(59));
  assert.equal(renameFolder(org, 'a', `${'x'.repeat(59)}\u{1f600}y`).folders[0].name, `${'x'.repeat(59)}\u{1f600}`);
});

test('changes return a new organization and leave the old one alone', () => {
  const org = pin(moveToFolder(two(), 's1', 'a'), 's2');
  const before = structuredClone(org);
  for (const next of [
    createFolder(org, 'c', 'Gamma'),
    renameFolder(org, 'a', 'Other'),
    deleteFolder(org, 'a'),
    moveFolder(org, 'a', 1),
    pin(org, 's1'),
    unpin(org, 's2'),
    moveToFolder(org, 's2', 'b'),
    ungroup(org, 's1'),
    forget(org, 's2'),
  ]) {
    assert.notEqual(next, org);
    assert.notDeepEqual(next, org);
  }
  assert.deepEqual(org, before);
});

test('folders move one step and stop at either end', () => {
  const org = two();
  const ids = (value: Organization) => value.folders.map((folder) => folder.id);
  assert.deepEqual(ids(moveFolder(org, 'b', -1)), ['b', 'a']);
  assert.deepEqual(ids(moveFolder(org, 'a', 1)), ['b', 'a']);
  assert.equal(moveFolder(org, 'a', -1), org);
  assert.equal(moveFolder(org, 'b', 1), org);
  assert.equal(moveFolder(org, 'gone', 1), org);
});

test('deleting a folder ungroups its chats and keeps the others', () => {
  const org = moveToFolder(moveToFolder(two(), 's1', 'a'), 's2', 'b');
  const next = deleteFolder(org, 'a');
  assert.deepEqual(next.folders, [{ id: 'b', name: 'Beta' }]);
  assert.deepEqual(next.folderOf, { s2: 'b' });
  assert.equal(deleteFolder(org, 'gone'), org);
});

test('unpinning returns a chat to its folder, and moving it to one unpins it', () => {
  const filed = moveToFolder(two(), 's', 'a');
  const pinned = pin(filed, 's');
  assert.equal(pinned.folderOf.s, 'a');
  assert.equal(pin(pinned, 's'), pinned);
  assert.deepEqual(unpin(pinned, 's'), filed);
  const moved = moveToFolder(pinned, 's', 'b');
  assert.deepEqual([moved.pinned, moved.folderOf], [[], { s: 'b' }]);
  assert.equal(moveToFolder(pinned, 's', 'gone'), pinned);
});

test('ungrouping or forgetting a chat clears its folder and pin only', () => {
  const org = pin(moveToFolder(moveToFolder(two(), 's', 'a'), 't', 'a'), 's');
  for (const next of [ungroup(org, 's'), forget(org, 's')]) {
    assert.deepEqual([next.pinned, next.folderOf], [[], { t: 'a' }]);
    assert.equal(ungroup(next, 's'), next);
  }
});

test('groups come in a fixed order, newest first, and each chat has one place', () => {
  const org = pin(pin(moveToFolder(moveToFolder(two(), 'f1', 'b'), 'f2', 'b'), 'p1'), 'p2');
  const rows = [row('f1', 1), row('u1', 2), row('p1', 3), row('f2', 4), row('p2', 5), row('u2', 6), row('z', 7, { archived: true })];
  const given = rows.map((entry) => entry.id);
  assert.deepEqual(listed(org, rows), [
    ['Pinned', ['p2', 'p1']],
    ['Alpha', []],
    ['Beta', ['f2', 'f1']],
    ['Ungrouped', ['u2', 'u1']],
    ['Archived', ['z']],
  ]);
  assert.deepEqual(rows.map((entry) => entry.id), given, 'the rows given are not reordered');
  assert.deepEqual(
    groupChats(org, rows).map((group) => [group.kind, group.id]),
    [
      ['pinned', 'pinned'],
      ['folder', 'a'],
      ['folder', 'b'],
      ['ungrouped', 'ungrouped'],
      ['archived', 'archived'],
    ],
  );
});

test('a waiting chat is also listed under Needs Attention', () => {
  const org = pin(moveToFolder(pin(two(), 'z'), 'f', 'a'), 'p');
  const rows = [
    row('f', 1, { waiting: true }),
    row('p', 2, { waiting: true }),
    row('u', 3, { waiting: true }),
    row('z', 4, { waiting: true, archived: true }),
  ];
  const groups = groupChats(org, rows);
  assert.deepEqual(listed(org, rows), [
    ['Needs Attention', ['z', 'u', 'p', 'f']],
    ['Pinned', ['p']],
    ['Alpha', ['f']],
    ['Beta', []],
    ['Ungrouped', ['u']],
    ['Archived', ['z']],
  ]);
  assert.deepEqual([groups[0].kind, groups[0].id], ['attention', 'attention']);
});

test('the fixed groups are there whenever there is a chat or a folder', () => {
  const none = emptyOrganization();
  assert.deepEqual(listed(none, []), []);
  assert.deepEqual(listed(none, [row('u', 1)]), [
    ['Pinned', []],
    ['Ungrouped', ['u']],
    ['Archived', []],
  ]);
  assert.deepEqual(listed(pin(none, 'elsewhere'), []), []);
  assert.deepEqual(listed(two(), []), [
    ['Pinned', []],
    ['Alpha', []],
    ['Beta', []],
    ['Ungrouped', []],
    ['Archived', []],
  ]);
});

test('a bulk archive offers only old chats nobody has organized or is using', () => {
  const org = pin(moveToFolder(two(), 'filed', 'a'), 'pinned');
  const rows = [
    row('old', 1),
    row('new', 100),
    row('filed', 1),
    row('pinned', 1),
    row('asking', 1, { waiting: true }),
    { ...row('running', 1), busy: true },
    row('gone', 1, { archived: true }),
  ];
  assert.deepEqual(archivable(org, rows, 50).map((entry) => entry.id), ['old']);
});
