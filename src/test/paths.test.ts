import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isInside, isInsideReal } from '../host/paths';

test('only paths strictly below the folder are inside it', () => {
  const root = process.platform === 'win32' ? 'C:\\work' : '/work';
  const other = process.platform === 'win32' ? 'D:\\work\\a.ts' : '/elsewhere/a.ts';
  assert.ok(isInside(root, join(root, 'src', 'a.ts')));
  assert.ok(isInside(root, 'src/a.ts'));
  assert.ok(!isInside(root, root));
  assert.ok(!isInside(root, join(root, '..', 'secret.txt')));
  assert.ok(!isInside(root, '../secret.txt'));
  assert.ok(!isInside(root, other));
  assert.ok(!isInside(root, `${root}-other${process.platform === 'win32' ? '\\' : '/'}a.ts`));
});

test('a link inside the folder cannot lead outside it', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'ignition-paths-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'x');
  writeFileSync(join(root, 'plain.txt'), 'x');
  try {
    symlinkSync(outside, join(root, 'link'), 'junction');
  } catch {
    return; // Links are not available here.
  }
  assert.ok(await isInsideReal(root, join(root, 'plain.txt')));
  assert.ok(!(await isInsideReal(root, join(root, 'link', 'secret.txt'))));
  assert.ok(await isInsideReal(root, join(root, 'missing.txt')), 'a new file is judged by its parent');
  assert.ok(!(await isInsideReal(root, join(root, 'link', 'new.txt'))), 'a new file behind a link is outside');
  assert.ok(!(await isInsideReal(root, join(root, 'link', 'a', 'b.txt'))));
  symlinkSync(join(base, 'gone'), join(root, 'dangling'), 'junction');
  assert.ok(!(await isInsideReal(root, join(root, 'dangling'))), 'a link to nowhere is not inside');
  assert.ok(!(await isInsideReal(root, join(root, 'dangling', 'x.txt'))));
});
