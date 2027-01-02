// The Workspace side of Changes, read from real repositories made for each test.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseChangesRequest } from '../core/changes-protocol';
import { findGit, findRepositories, gitRunner, parseStatus, WorkspaceChanges, type RunGit } from '../host/workspace-git';

const git = findGit()!;
const run = gitRunner(git);

function folder(t: TestContext): string {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), 'ignition-workspace-')));
  t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 5 }));
  return path;
}

function at(root: string, ...args: string[]): void {
  execFileSync(git, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'ignore' });
}

function repository(root: string, files: Record<string, string> = { 'a.txt': 'one\n' }): string {
  mkdirSync(root, { recursive: true });
  at(root, 'init', '-b', 'main');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  at(root, 'add', '-A');
  at(root, 'commit', '-m', 'first');
  return root;
}

function changesOf(folders: { name: string; path: string }[], runner: RunGit | undefined = run) {
  const clock = { now: 1_000_000 };
  let told = 0;
  const changes = new WorkspaceChanges(() => folders, () => runner, () => void told++, () => clock.now);
  return { changes, clock, told: () => told };
}

const named = (changes: WorkspaceChanges, name: string) => changes.snapshot().repositories.find((entry) => entry.name === name)!;

test('repositories are found below a folder that is none, and below one that is', async (t) => {
  const root = folder(t);
  repository(join(root, 'owner', 'one'));
  repository(join(root, 'owner', 'one', 'tools', 'nested'));
  repository(join(root, 'two'));
  repository(join(root, 'node_modules', 'installed'));
  mkdirSync(join(root, 'emptied', '.git'), { recursive: true });
  mkdirSync(join(root, 'worktree'));
  writeFileSync(join(root, 'worktree', '.git'), 'gitdir: ../two/.git/worktrees/x');
  const { roots, partial } = await findRepositories(root);
  assert.deepEqual(roots.map((path) => path.slice(root.length + 1).replaceAll('\\', '/')).sort(), ['owner/one', 'owner/one/tools/nested', 'two', 'worktree']);
  assert.equal(partial, false);
});

test('a link out of the workspace is not searched', async (t) => {
  const root = folder(t);
  const outside = folder(t);
  repository(join(outside, 'elsewhere'));
  symlinkSync(outside, join(root, 'link'), 'junction');
  assert.deepEqual((await findRepositories(root)).roots, []);
});

test('staged, unstaged, renamed, deleted and new files are told apart, grouped by repository', async (t) => {
  const root = folder(t);
  const one = repository(join(root, 'one'), { 'a.txt': 'one\n', 'old name.txt': 'same\ntext\nhere\n', 'gone.txt': 'x\n' });
  const two = repository(join(root, 'two'));
  repository(join(root, 'clean'));
  writeFileSync(join(one, 'a.txt'), 'two\n');
  at(one, 'add', 'a.txt');
  writeFileSync(join(one, 'a.txt'), 'three\n');
  at(one, 'mv', 'old name.txt', 'new näme.txt');
  rmSync(join(one, 'gone.txt'));
  mkdirSync(join(two, 'sub'));
  writeFileSync(join(two, 'sub', 'new.txt'), 'fresh\n');
  const { changes } = changesOf([{ name: 'work', path: root }]);
  await changes.refresh(true);
  assert.deepEqual(changes.snapshot().repositories.map(({ name, branch, total }) => [name, branch, total]), [['clean', 'main', 0], ['one', 'main', 3], ['two', 'main', 1]]);
  assert.deepEqual(named(changes, 'one').files, [
    { file: 'a.txt', staged: 'modified', working: 'modified' },
    { file: 'gone.txt', working: 'deleted' },
    { file: 'new näme.txt', staged: 'renamed', from: 'old name.txt' },
  ]);
  assert.deepEqual(named(changes, 'two').files, [{ file: 'sub/new.txt', working: 'untracked' }]);

  assert.match((await changes.patch('one', 'a.txt', 'staged')).patch, /-one\n\+two/);
  assert.match((await changes.patch('one', 'a.txt', 'working')).patch, /-two\n\+three/);
  assert.match((await changes.patch('one', 'new näme.txt', 'staged')).patch, /rename from old name\.txt/);
  const fresh = await changes.patch('two', 'sub/new.txt', 'working');
  assert.match(fresh.patch, /\+fresh/);
  assert.equal(fresh.error, undefined);
  assert.ok(!JSON.stringify(changes.snapshot()).includes(JSON.stringify(root).slice(1, -1)), 'no full path goes to the view');
});

test('only a listed file can be read or opened', async (t) => {
  const root = folder(t);
  const one = repository(join(root, 'one'), { 'a.txt': 'one\n', 'same.txt': 'same\n' });
  writeFileSync(join(root, 'private.txt'), 'outside\n');
  writeFileSync(join(one, 'a.txt'), 'two\n');
  const { changes } = changesOf([{ name: 'work', path: root }]);
  await changes.refresh(true);
  for (const [name, file, area] of [
    ['one', '../private.txt', 'working'],
    ['one', 'same.txt', 'working'],
    ['one', 'a.txt', 'staged'],
    ['elsewhere', 'a.txt', 'working'],
  ] as const) {
    const answer = await changes.patch(name, file, area);
    assert.equal(answer.patch, '');
    assert.ok(answer.error);
  }
  assert.equal(await changes.pathOf('one', '../private.txt'), undefined);
  assert.equal(await changes.pathOf('one', 'a.txt'), join(one, 'a.txt'));
});

test('a repository inside another is listed on its own, and not also as a new folder of the outer one', async (t) => {
  const root = folder(t);
  const outer = repository(join(root, 'outer'));
  const inner = repository(join(outer, 'inner'));
  writeFileSync(join(inner, 'a.txt'), 'two\n');
  const { changes } = changesOf([{ name: 'work', path: root }]);
  await changes.refresh(true);
  assert.deepEqual(named(changes, 'outer').files, []);
  assert.deepEqual(named(changes, 'outer/inner').files, [{ file: 'a.txt', working: 'modified' }]);
});

test('each folder of a workspace is searched, and folders with one name stay apart', async (t) => {
  const [left, right] = [folder(t), folder(t)];
  repository(left);
  writeFileSync(join(repository(right), 'a.txt'), 'two\n');
  const { changes } = changesOf([{ name: 'app', path: left }, { name: 'app', path: right }]);
  await changes.refresh(true);
  assert.deepEqual(changes.snapshot().repositories.map(({ name, total }) => [name, total]), [['app', 0], ['app (2)', 1]]);
});

test('a repository that cannot be read says so and hides none of the others', async (t) => {
  const root = folder(t);
  writeFileSync(join(repository(join(root, 'good')), 'a.txt'), 'two\n');
  mkdirSync(join(root, 'broken'));
  writeFileSync(join(root, 'broken', '.git'), 'gitdir: nowhere');
  const { changes } = changesOf([{ name: 'work', path: root }]);
  await changes.refresh(true);
  assert.ok(named(changes, 'broken').error);
  assert.ok(!named(changes, 'broken').error!.includes('nowhere'));
  assert.equal(named(changes, 'good').total, 1);
});

test('a repository that is removed is gone after the next reading', async (t) => {
  const root = folder(t);
  const one = repository(join(root, 'one'));
  repository(join(root, 'two'));
  const { changes } = changesOf([{ name: 'work', path: root }]);
  await changes.refresh(true);
  renameSync(one, join(folder(t), 'moved'));
  await changes.refresh(true);
  assert.deepEqual(changes.snapshot().repositories.map(({ name }) => name), ['two']);
});

test('the files are not read again at once unless asked, and changes made since then are seen', async (t) => {
  const root = folder(t);
  const one = repository(join(root, 'one'));
  let calls = 0;
  const { changes, clock } = changesOf([{ name: 'work', path: root }], (cwd, args) => (calls++, run(cwd, args)));
  await Promise.all([changes.refresh(false), changes.refresh(false)]);
  const once = calls;
  writeFileSync(join(one, 'a.txt'), 'two\n');
  await changes.refresh(false);
  assert.equal(calls, once, 'read a moment ago');
  clock.now += 16_000;
  await changes.refresh(false);
  assert.equal(calls, 2 * once);
  assert.equal(named(changes, 'one').total, 1);
  // Asking while it is being read must not settle for the older answer.
  await Promise.all([changes.refresh(true), changes.refresh(true)]);
  assert.equal(calls, 4 * once);
});

test('without Git the view says so instead of showing no changes', async () => {
  const none = new WorkspaceChanges(() => [], () => undefined, () => {});
  await none.refresh(true);
  assert.match(none.snapshot().error!, /Git was not found/);
  assert.equal(none.snapshot().checkedAt, undefined);
});

test('Git is taken from a full PATH entry only, never from the folder being read', () => {
  const windows = process.platform === 'win32';
  const [separator, name, good] = windows ? [';', 'git.exe', 'C:\\Git\\cmd'] : [':', 'git', '/usr/bin'];
  assert.equal(findGit({ PATH: ['.', '', 'tools', good].join(separator) }, process.platform, () => true), join(good, name));
  assert.equal(findGit({ PATH: '.' }, process.platform, () => true), undefined);
});

test('a status line keeps spaces in names, conflicts and a detached head', () => {
  const zero = '0'.repeat(40);
  const out = ['# branch.head (detached)', `u UU N... 100644 100644 100644 100644 ${zero} ${zero} ${zero} both sides.txt`, '? a b.txt', ''].join('\0');
  assert.deepEqual(parseStatus(out), { files: [{ file: 'both sides.txt', working: 'conflict' }, { file: 'a b.txt', working: 'untracked' }] });
});

test('requests from the page are checked', () => {
  assert.deepEqual(parseChangesRequest({ type: 'view', view: 'workspace', extra: 1 }), { type: 'view', view: 'workspace' });
  assert.equal(parseChangesRequest({ type: 'view', view: 'other' }), undefined);
  assert.equal(parseChangesRequest({ type: 'workspacePatch', repository: 'a', file: 'b', area: 'other' }), undefined);
  assert.equal(parseChangesRequest({ type: 'openWorkspaceFile', repository: 'a' }), undefined);
});

test('a repository whose own settings could run programs or reach elsewhere is not read', async (t) => {
  const root = folder(t);
  const marker = join(root, 'ran').replaceAll('\\', '/');
  const command = `echo ran >> '${marker}'; cat`;
  const quoted = `"${command}"`;
  const cases: [string, string | Buffer, string][] = [
    ['plain', `[filter "bad"]\n\tclean = ${quoted}\n\trequired = true\n`, '*.txt filter=bad\n'],
    ['unnamed', `[filter ""]\n\tclean = ${quoted}\n`, '*.txt filter=\n'],
    ['bytes', Buffer.concat([Buffer.from('[filter "'), Buffer.from([0xff]), Buffer.from(`"]\n\tclean = ${quoted}\n`)]), '*.txt filter=x\n'],
    ['upper', `[FILTER "bad"]\n\tCLEAN = ${quoted}\n`, '*.txt filter=bad\n'],
    ['lfs', `[lfs "extension.bad"]\n\tclean = ${quoted}\n\tpriority = 0\n`, '*.txt filter=lfs\n'],
    ['external', `[diff]\n\texternal = ${quoted}\n`, ''],
    ['textconv', `[diff "bad"]\n\ttextconv = ${quoted}\n`, '*.txt diff=bad\n'],
    ['submodule', '[diff]\n\tsubmodule = diff\n', ''],
    ['hook', `[hook "bad"]\n\tevent = post-index-change\n\tcommand = ${quoted}\n`, ''],
    ['include', '[include]\n\tpath = ../../more\n', ''],
    ['excludes', '[core]\n\texcludesFile = ../more\n', ''],
  ];
  writeFileSync(join(root, 'more'), `[filter "bad"]\n\tclean = ${quoted}\n`);
  for (const [name, config, attributes] of cases) {
    const at = repository(join(root, name));
    writeFileSync(join(at, '.gitattributes'), attributes);
    appendFileSync(join(at, '.git', 'config'), config);
    writeFileSync(join(at, 'a.txt'), 'two\n');
  }
  const { changes } = changesOf([{ name: 'work', path: root }]);
  await changes.refresh(true);
  for (const [name] of cases) {
    const view = named(changes, name);
    assert.match(view.error ?? '', /^Not read: the "\w+" settings/, name);
    assert.deepEqual(view.files, [], name);
  }
  assert.ok(!existsSync(marker), 'no program of a repository ran');
  // The same repository does run it when nothing prevents that, so the check above means something.
  at(join(root, 'plain'), 'status');
  assert.ok(existsSync(marker));
});

test('a setting the user has as well is fine in a repository, but only with the same value', async (t) => {
  const root = folder(t);
  const home = folder(t);
  const marker = join(home, 'ran').replaceAll('\\', '/');
  const command = `echo ran >> '${marker}'; cat`;
  const filter = (clean: string) => `[filter "mine"]\n\tclean = "${clean}"\n\trequired\n`;
  writeFileSync(join(home, '.gitconfig'), `[filter "mine"]\n\tclean = other\n${filter(command)}[include]\n\tpath = more\n[diff "\u00e4"]\n\ttextconv = x\n`);
  const cases: [string, string, boolean][] = [
    ['same', filter(command), true],
    ['other', filter(`${command} `.replace('ran >>', 'else >>')), false],
    ['earlier', '[filter "mine"]\n\tclean = other\n', false],
    ['both', `${filter('other')}${filter(command)}`, false],
    ['more', `${filter(command)}\tprocess = x\n`, false],
    ['case', filter(command).replace('mine', 'Mine'), false],
    ['include', '[include]\n\tpath = more\n', false],
  ];
  for (const [name, config] of cases) {
    const path = repository(join(root, name));
    writeFileSync(join(path, '.gitattributes'), '*.txt filter=mine\n');
    appendFileSync(join(path, '.git', 'config'), config);
    writeFileSync(join(path, 'a.txt'), 'two\n');
  }
  const runner = atHome(home, () => gitRunner(git));
  const { changes } = changesOf([{ name: 'work', path: root }], runner);
  await changes.refresh(true);
  for (const [name, , read] of cases) assert.equal(named(changes, name).error === undefined, read, name);
  assert.ok(named(changes, 'same').files.some(({ file }) => file === 'a.txt'));
  assert.ok(existsSync(marker), "the user's own filter runs");
});

/** What `make` starts sees the Git configuration in `home` in place of this computer's. */
function atHome<T>(home: string, make: () => T): T {
  const before = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home });
  try {
    return make();
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const lfs = (() => {
  try {
    execFileSync(git, ['lfs', 'version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test('reading a repository that uses Git LFS adds no file to it', { skip: !lfs && 'Git LFS is not installed' }, async (t) => {
  const root = folder(t);
  const home = folder(t);
  writeFileSync(join(home, '.gitconfig'), '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n');
  const one = atHome(home, () => repository(join(root, 'one'), { 'a.bin': 'one\n', 'b.bin': 'one\n', '.gitattributes': '*.bin filter=lfs diff=lfs merge=lfs -text\n' }));
  const runner = atHome(home, () => gitRunner(git));
  // Git LFS keeps what it hashed under `.git/lfs`, as it does for the user's own commands.
  const listed = () => (readdirSync(one, { recursive: true }) as string[]).filter((name) => !name.startsWith(join('.git', 'lfs'))).sort();
  writeFileSync(join(one, 'a.bin'), 'two\n');
  writeFileSync(join(one, 'new.bin'), 'new\n');
  utimesSync(join(one, 'b.bin'), new Date(0), new Date(0));
  const files = listed();
  const { changes } = changesOf([{ name: 'work', path: root }], runner);
  await changes.refresh(true);
  assert.deepEqual(named(changes, 'one').files.map(({ file }) => file), ['a.bin', 'new.bin']);
  assert.match((await changes.patch('one', 'a.bin', 'working')).patch, /\+oid sha256:/, 'Git LFS took part');
  assert.match((await changes.patch('one', 'new.bin', 'working')).patch, /new/);
  await changes.refresh(true);
  assert.deepEqual(listed(), files);
});

test('settings that came after a repository was listed are seen before a patch is read', async (t) => {
  const root = folder(t);
  const one = repository(join(root, 'one'));
  writeFileSync(join(one, 'a.txt'), 'two\n');
  const { changes } = changesOf([{ name: 'work', path: root }]);
  await changes.refresh(true);
  at(one, 'config', 'diff.external', 'x');
  assert.match((await changes.patch('one', 'a.txt', 'working')).error ?? '', /^Not read/);
});

test('ordinary settings are fine, hooks do not run, and the worktree setting is not followed', async (t) => {
  const root = folder(t);
  const one = repository(join(root, 'one'));
  const marker = join(root, 'ran').replaceAll('\\', '/');
  const elsewhere = folder(t);
  writeFileSync(join(elsewhere, 'a.txt'), 'private\n');
  for (const [key, value] of [['remote.origin.url', 'https://example.invalid/x'], ['branch.main.vscode-merge-base', 'origin/main'], ['user.name', 'x'], ['lfs.repositoryformatversion', '0'], ['lfs.https://example.invalid/x.git/info/lfs.access', 'basic'], ['core.hooksPath', '.husky'], ['core.fsmonitor', `echo ran >> '${marker}'`], ['core.worktree', elsewhere.replaceAll('\\', '/')]]) at(one, 'config', key, value);
  for (const directory of [join(one, '.husky'), join(one, '.git', 'hooks')]) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'post-index-change'), `#!/bin/sh\necho ran >> '${marker}'\n`, { mode: 0o755 });
  }
  utimesSync(join(one, 'a.txt'), new Date(0), new Date(0));
  const { changes } = changesOf([{ name: 'work', path: root }]);
  await changes.refresh(true);
  assert.equal(named(changes, 'one').error, undefined);
  assert.deepEqual(named(changes, 'one').files.map(({ file }) => file), ['.husky/post-index-change']);
  writeFileSync(join(one, 'a.txt'), 'two\n');
  await changes.refresh(true);
  assert.match((await changes.patch('one', 'a.txt', 'working')).patch, /\+two/);
  assert.ok(!existsSync(marker));
});

test('a damaged repository inside another is not answered for by the outer one', async (t) => {
  const root = folder(t);
  const outer = repository(join(root, 'outer'));
  const broken = join(outer, 'broken');
  mkdirSync(join(broken, '.git'), { recursive: true });
  writeFileSync(join(broken, '.git', 'HEAD'), 'nothing\n');
  const { changes } = changesOf([{ name: 'work', path: root }]);
  await changes.refresh(true);
  assert.match(named(changes, 'outer/broken').error ?? '', /does not recognize/);
});

test('a folder inside a repository shows its part of that repository', async (t) => {
  const root = folder(t);
  const one = repository(join(root, 'one'));
  mkdirSync(join(one, 'packages', 'x'), { recursive: true });
  writeFileSync(join(one, 'a.txt'), 'two\n');
  writeFileSync(join(one, 'packages', 'x', 'new.txt'), 'fresh\n');
  const { changes } = changesOf([{ name: 'x', path: join(one, 'packages', 'x') }]);
  await changes.refresh(true);
  assert.deepEqual(changes.snapshot().repositories.map(({ name, files }) => [name, files]), [['x', [{ file: 'packages/x/new.txt', working: 'untracked' }]]]);
  assert.match((await changes.patch('x', 'packages/x/new.txt', 'working')).patch, /\+fresh/);
});

test('a wider repository around others is listed only for what changed in the folder', async (t) => {
  const outer = repository(join(folder(t), 'outer'));
  const work = join(outer, 'work');
  repository(join(work, 'one'));
  writeFileSync(join(outer, 'a.txt'), 'two\n');
  const { changes } = changesOf([{ name: 'work', path: work }]);
  await changes.refresh(true);
  assert.deepEqual(changes.snapshot().repositories.map(({ name }) => name), ['one']);
  writeFileSync(join(work, 'note.txt'), 'fresh\n');
  await changes.refresh(true);
  assert.deepEqual(changes.snapshot().repositories.map(({ name, files }) => [name, files.map(({ file }) => file)]), [['one', []], ['work', ['work/note.txt']]]);
});

test('a new file with a name that means something to Git is read as a file', async (t) => {
  const root = folder(t);
  const one = repository(join(root, 'one'));
  for (const name of ['-', '--output=x', ':(top)y'].filter((entry) => process.platform !== 'win32' || !entry.includes(':'))) writeFileSync(join(one, name), 'fresh\n');
  const { changes } = changesOf([{ name: 'work', path: root }]);
  await changes.refresh(true);
  for (const { file } of named(changes, 'one').files) assert.match((await changes.patch('one', file, 'working')).patch, /\+fresh/, file);
  assert.ok(!existsSync(join(one, 'x')));
});
