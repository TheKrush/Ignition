// What is changed in the repositories of the workspace, read with git and never written. This is the state
// of the files, whoever changed them: nothing here knows or claims which chat a change came from.
//
// OpenCode's own `vcs` calls are not used. The first answer for a folder is empty before OpenCode has
// loaded it, which reads as "no changes", and asking makes it load that folder's whole configuration.
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import type { WorkspaceArea, WorkspaceFile, WorkspaceRepository, WorkspaceSnapshot, WorkspaceStatus } from '../core/changes-protocol';
import { safeErrorText } from '../core/errors';
import { resolveInside } from './paths';

/** How far below a workspace folder a repository is looked for, and below another repository. */
const DEPTH = 4;
const DEPTH_INSIDE = 2;
const MAX_FOLDERS = 8000;
const MAX_REPOSITORIES = 200;
/** What is shown of one repository, so that a generated folder cannot fill the view. */
const MAX_FILES = 500;
const MAX_FILES_IN_ALL = 3000;
const MAX_PATCH = 512 * 1024;
const READS_AT_ONCE = 6;
const SEARCHES_AT_ONCE = 16;
const TIMEOUT_MS = 20_000;
/** Found repositories are looked for again after this long, or when the user asks. */
const KNOWN_FOR_MS = 60_000;
/** An update nobody asked for does not read the files again sooner than this, or than ten times what reading took. */
const QUIET_MS = 15_000;

/** Installed or generated folders, which hold many others and no repository being worked on. */
const SKIPPED = new Set(
  ['node_modules', 'bower_components', 'vendor', 'dist', 'out', 'build', 'bin', 'obj', 'target', 'coverage', '__pycache__', 'venv', 'Binaries', 'Intermediate', 'Saved', 'DerivedDataCache'].map((name) => name.toLowerCase()),
);

export type RunGit = (cwd: string, args: readonly string[]) => Promise<{ code: number; out: string; error: string; cut: boolean }>;

export interface Found {
  roots: string[];
  /** Some folders were left out, so there may be more. */
  partial: boolean;
}

/** Repositories at or below `folder`, nearest first. Links and junctions are not followed out of it. */
export async function findRepositories(folder: string): Promise<Found> {
  const roots: string[] = [];
  let partial = false;
  let seen = 0;
  let level: { path: string; left: number }[] = [{ path: folder, left: DEPTH }];
  while (level.length) {
    const next: typeof level = [];
    for (let at = 0; at < level.length; at += SEARCHES_AT_ONCE) {
      const batch = level.slice(at, at + SEARCHES_AT_ONCE);
      const read = await Promise.all(batch.map(({ path }) => readdir(path, { withFileTypes: true }).catch(() => undefined)));
      for (const [index, entries] of read.entries()) {
        const { path, left } = batch[index];
        if (!entries) {
          partial = true;
          continue;
        }
        // A worktree or submodule has a `.git` file in place of the folder. An emptied folder is no repository.
        const marker = entries.find((entry) => entry.name === '.git');
        const repository = !!marker && (!marker.isDirectory() || existsSync(join(path, '.git', 'HEAD')));
        if (repository) {
          if (roots.length >= MAX_REPOSITORIES) return { roots, partial: true };
          roots.push(path);
        }
        const below = repository ? Math.min(left, DEPTH_INSIDE) : left;
        if (!below) continue;
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name.startsWith('.') || SKIPPED.has(entry.name.toLowerCase())) continue;
          if (++seen > MAX_FOLDERS) {
            partial = true;
            break;
          }
          next.push({ path: join(path, entry.name), left: below - 1 });
        }
      }
    }
    level = next;
  }
  return { roots, partial };
}

/** The git on the PATH, by its full path: Windows would otherwise prefer one lying in the repository. */
export function findGit(env: NodeJS.ProcessEnv = process.env, platform = process.platform, exists: (path: string) => boolean = existsSync): string | undefined {
  const name = platform === 'win32' ? 'git.exe' : 'git';
  return (env.PATH ?? env.Path ?? '')
    .split(delimiter)
    .filter((directory) => isAbsolute(directory))
    .map((directory) => join(directory, name))
    .find(exists);
}

// Nothing here needs hooks or a file monitor, and both can be programs. `core.worktree` could send git to other
// folders than the one that was found.
const ALWAYS = ['--no-pager', '--literal-pathspecs', '--work-tree=.', ...['core.fsmonitor=false', 'core.quotepath=false', 'diff.autoRefreshIndex=false'].flatMap((setting) => ['-c', setting])];

export function gitRunner(command: string): RunGit {
  // A variable such as GIT_DIR would point every call at one other repository.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  Object.assign(clean, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C' });
  // Git LFS creates this folder when it is missing and puts its hooks there, so it is one that cannot exist.
  const always = [...ALWAYS, '-c', `core.hooksPath=${join(command, 'no-hooks')}`];
  return (cwd, args) =>
    new Promise((resolve) => {
      // A damaged repository must not be answered for by one further up.
      const env = { ...clean, GIT_CEILING_DIRECTORIES: dirname(cwd) };
      execFile(command, [...always, ...args], { cwd, env, timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, out, stderr) => {
        const failure = error as (Error & { code?: number | string; killed?: boolean }) | null;
        const cut = failure?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        const reason = cut ? '' : failure?.killed ? 'Git took too long to answer.' : typeof failure?.code === 'string' ? 'The repository could not be read.' : stderr;
        resolve({ code: !failure ? 0 : typeof failure.code === 'number' ? failure.code : -1, out, error: reason, cut });
      });
    });
}

/**
 * Settings a repository may bring along. Others can name programs that `git status` and `git diff` run, or files
 * elsewhere, and there are more ways to do that than can be turned off one by one. So a repository with a setting
 * that is not known to be harmless here is not read, unless the user's own configuration has the very same one.
 * Programs for fetching, merging or signing are never used.
 */
const HARMLESS = new RegExp(
  `^(?:${[
    '(?:advice|alias|author|branch|checkout|color|commit|committer|credential|feature|fetch|gc|gitflow|gpg|gui|http|index|init|log|maintenance|merge|pack|pull|push|rebase|remote|rerere|submodule|tag|url|user)\\..+',
    'core\\.(?:abbrev|autocrlf|bare|checkstat|commentchar|commitgraph|compression|editor|eol|filemode|fscache|fsmonitor|hidedotfiles|hookspath|ignorecase|logallrefupdates|longpaths|multipackindex|pager|precomposeunicode|preloadindex|quotepath|repositoryformatversion|safecrlf|sharedrepository|sparsecheckout|sparsecheckoutcone|sshcommand|symlinks|trustctime|untrackedcache|whitespace|worktree)',
    'diff\\.(?:algorithm|autorefreshindex|colormoved|context|indentheuristic|interhunkcontext|renamelimit|renames|tool)',
    'extensions\\.(?:compatobjectformat|objectformat|partialclone|preciousobjects|refstorage|relativeworktrees|worktreeconfig)',
    'lfs\\.(?:(?:.+\\.)?(?:access|locksverify)|concurrenttransfers|fetchexclude|fetchinclude|fetchrecent.*|pushurl|repositoryformatversion|url)',
  ].join('|')})$`,
  's',
);

/** Why a repository is not read, if it is not. */
async function refusal(run: RunGit, root: string): Promise<string | undefined> {
  const { code, out, error, cut } = await run(root, ['config', '--list', '--no-includes', '--show-scope', '-z']);
  if (code !== 0 || cut) return complaint(error, root);
  const parts = out.split('\0');
  // What holds without the repository, by name: a later value takes the place of an earlier one.
  const own = new Map<string, string>();
  const brought: [name: string, setting: string][] = [];
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const [scope, setting] = [parts[index], parts[index + 1]];
    const name = setting.split('\n', 1)[0];
    if (scope === 'system' || scope === 'global') own.set(name, setting);
    else if (scope !== 'command' && !HARMLESS.test(name)) brought.push([name, setting]);
  }
  for (const [name, setting] of brought) {
    // `git lfs install --local` repeats what the user has anyway. An included path starts at the file that
    // names it, so the same words mean another file, and bytes that are no text cannot be compared.
    if (own.get(name) === setting && !/^include(?:if)?\./.test(name) && !setting.includes('\ufffd')) continue;
    return `Not read: the "${name.split('.')[0].slice(0, 40)}" settings in this repository's own Git configuration could run programs or use files elsewhere.`;
  }
  return undefined;
}

/** The repository that holds `folder` somewhere below its top, if there is one. */
export function repositoryAround(folder: string): string | undefined {
  for (let at = dirname(folder), last = folder; at !== last; last = at, at = dirname(at)) {
    const marker = join(at, '.git');
    if (existsSync(join(marker, 'HEAD')) || statSync(marker, { throwIfNoEntry: false })?.isFile()) return at;
  }
  return undefined;
}

const LETTERS: Record<string, WorkspaceStatus> = { M: 'modified', T: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied' };

/** Reads `git status --porcelain=v2 -z --branch`. */
export function parseStatus(out: string): { branch?: string; files: WorkspaceFile[] } {
  const files: WorkspaceFile[] = [];
  let branch: string | undefined;
  const records = out.split('\0');
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    const kind = record[0];
    if (kind === '#') {
      const head = /^# branch\.head (.+)$/.exec(record);
      if (head && head[1] !== '(detached)') branch = head[1];
    } else if (kind === '?') {
      files.push({ file: record.slice(2), working: 'untracked' });
    } else if (kind === '1' || kind === '2' || kind === 'u') {
      // The path comes after a fixed number of fields, and may hold spaces itself.
      const fields = { 1: 8, 2: 9, u: 10 }[kind];
      const parts = record.split(' ');
      const file = parts.slice(fields).join(' ');
      if (!file) continue;
      if (kind === 'u') {
        files.push({ file, working: 'conflict' });
        continue;
      }
      const [staged, working] = [LETTERS[parts[1][0]], LETTERS[parts[1][1]]];
      const from = kind === '2' ? records[++index] : undefined;
      files.push({ file, ...(staged ? { staged } : {}), ...(working ? { working } : {}), ...(from ? { from } : {}) });
    }
  }
  return { ...(branch ? { branch } : {}), files };
}

/** What Git said, without where on this computer it said it of. */
function complaint(text: string, root: string): string {
  const line = text.trim().split(/\r?\n/)[0].replace(/^(fatal|error): /, '');
  if (/dubious ownership/.test(line)) return 'This repository belongs to another user of this computer, so Git does not read it. Run "git status" there to see how to allow it.';
  if (/^not a git repository/.test(line)) return 'Git does not recognize this as a repository.';
  const bare = [root, root.replaceAll('\\', '/')].reduce((rest, path) => rest.replaceAll(path, '.'), line);
  // A linked worktree or an included file is somewhere else again.
  return bare && !/(?:^|[^\w.])(?:[a-z]:)?[\\/]/i.test(bare) ? safeErrorText(bare) : 'Git could not read this repository.';
}

export interface Patch {
  patch: string;
  more?: boolean;
  error?: string;
}

interface Root {
  id: string;
  name: string;
  root: string;
  /** The part of the repository that is in the workspace, when that is not all of it. */
  part?: string;
}

interface Known {
  root: string;
  view: WorkspaceRepository;
}

/** The workspace's repositories as last read, shared by every Changes view of this window. */
export class WorkspaceChanges {
  private repositories = new Map<string, Known>();
  private found?: { at: number; partial: boolean; roots: Root[] };
  private reading?: Promise<void>;
  private again = false;
  private checkedAt?: number;
  private took = 0;
  private problem?: string;

  constructor(
    private readonly folders: () => readonly { name: string; path: string }[],
    private readonly run: () => RunGit | undefined,
    private readonly onChange: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  snapshot(): WorkspaceSnapshot {
    return {
      loading: !!this.reading,
      repositories: [...this.repositories.values()].map(({ view }) => view),
      ...(this.found?.partial ? { partial: true } : {}),
      ...(this.checkedAt !== undefined ? { checkedAt: this.checkedAt } : {}),
      ...(this.problem ? { error: this.problem } : {}),
    };
  }

  /** Reads everything again. `asked`: the user wants it now; otherwise a recent reading is kept. */
  async refresh(asked: boolean): Promise<void> {
    if (this.reading) {
      // What is being read may be older than what the user wants to see.
      this.again ||= asked;
      return this.reading;
    }
    if (!asked && this.checkedAt !== undefined && this.now() - this.checkedAt < Math.max(QUIET_MS, 10 * this.took)) return;
    this.reading = (async () => {
      do {
        const search = asked || this.again;
        this.again = false;
        await this.read(search).catch(() => {
          this.problem = 'The workspace could not be read.';
        });
      } while (this.again);
    })();
    this.onChange();
    await this.reading;
    this.reading = undefined;
    this.onChange();
  }

  private async search(): Promise<void> {
    const folders = this.folders();
    const searched = await Promise.all(folders.map(({ path }) => findRepositories(path)));
    const byRoot = new Map<string, Root>();
    const names = new Set<string>();
    for (const [index, { roots }] of searched.entries()) {
      const { path } = folders[index];
      const around = roots.includes(path) ? undefined : repositoryAround(path);
      for (const root of around ? [around, ...roots] : roots) {
        const part = root === around ? relative(root, path).replaceAll('\\', '/') : undefined;
        const id = part ? `${root}\0${part}` : root;
        const below = part ? '' : relative(path, root).replaceAll('\\', '/');
        const name = !below ? folders[index].name || basename(root) : folders.length > 1 ? `${folders[index].name}/${below}` : below;
        // One workspace folder can lie inside another.
        if (byRoot.has(id)) continue;
        // Two workspace folders can have one name, and the name is how the view asks for a repository.
        let own = name;
        for (let count = 2; names.has(own); count++) own = `${name} (${count})`;
        names.add(own);
        byRoot.set(id, { id, name: own, root, ...(part ? { part } : {}) });
      }
    }
    this.found = { at: this.now(), partial: searched.some(({ partial }) => partial), roots: [...byRoot.values()] };
  }

  private async read(search: boolean): Promise<void> {
    const started = this.now();
    const run = this.run();
    this.problem = run ? undefined : 'Git was not found on this computer, so the repositories here cannot be read.';
    if (!run) return;
    if (search || !this.found || this.now() - this.found.at > KNOWN_FOR_MS) await this.search();
    const roots = [...this.found!.roots].sort((a, b) => a.name.localeCompare(b.name));
    const inside = new Set(roots.map(({ root }) => root));
    const next = new Map<string, Known>();
    for (let at = 0; at < roots.length; at += READS_AT_ONCE) {
      await Promise.all(
        roots.slice(at, at + READS_AT_ONCE).map(async ({ id, name, root, part }) => {
          next.set(id, { root, view: { id: name, name, ...(await this.status(run, root, part, inside)) } });
        }),
      );
    }
    // A folder that holds repositories can lie in a wider one, such as a home folder kept in Git. That one is
    // listed for what changed here, and for nothing else.
    const shown = roots.filter(({ id, part }) => !part || roots.length === 1 || next.get(id)!.view.total || next.get(id)!.view.error);
    let left = MAX_FILES_IN_ALL;
    for (const { id } of shown) {
      const { view } = next.get(id)!;
      view.files = view.files.slice(0, left);
      left -= view.files.length;
    }
    this.repositories = new Map(shown.map(({ id, name }) => [name, next.get(id)!]));
    this.checkedAt = this.now();
    this.took = this.checkedAt - started;
  }

  private async status(run: RunGit, root: string, part: string | undefined, inside: ReadonlySet<string>): Promise<Omit<WorkspaceRepository, 'id' | 'name'>> {
    const refused = await refusal(run, root);
    if (refused) return { files: [], total: 0, error: refused };
    const args = (untracked: string) => ['status', '--porcelain=v2', '-z', '--branch', '--ignore-submodules=dirty', `--untracked-files=${untracked}`, ...(part ? ['--', part] : [])];
    let answer = await run(root, args('all'));
    // Too many new files to list one by one, so their folders are listed.
    if (answer.cut) answer = await run(root, args('normal'));
    if (answer.code !== 0 || answer.cut) return { files: [], total: 0, error: complaint(answer.error, root) };
    const { branch, files } = parseStatus(answer.out);
    // Another repository in this one is listed on its own.
    const own = files.filter(({ file, working }) => working !== 'untracked' || !file.endsWith('/') || !inside.has(join(root, file.slice(0, -1))));
    return { ...(branch ? { branch } : {}), files: own.slice(0, MAX_FILES), total: own.length };
  }

  /** The patch of one listed file. Only what the last reading listed can be asked for. */
  async patch(repository: string, file: string, area: WorkspaceArea): Promise<Patch> {
    const known = this.repositories.get(repository);
    const entry = known?.view.files.find((candidate) => candidate.file === file);
    const status = entry?.[area];
    const run = this.run();
    if (!known || !entry || !status || !run) return { patch: '', error: 'This file is no longer listed as changed. Refresh to see what is.' };
    // Its settings may have changed since it was listed.
    const refused = await refusal(run, known.root);
    if (refused) return { patch: '', error: refused };
    const plain = ['--ignore-submodules=dirty', '--submodule=short', '--no-ext-diff', '--no-textconv', '--no-color'];
    let answer: Awaited<ReturnType<RunGit>>;
    if (status === 'untracked') {
      if (file.endsWith('/')) return { patch: '', error: 'This is a new folder with too many files to list here.' };
      // A link could lead out of the repository.
      if (!(await resolveInside(known.root, file))) return { patch: '', error: 'This file is a link out of the repository, or is gone.' };
      answer = await run(known.root, ['diff', '--no-index', ...plain, '--', '/dev/null', file === '-' ? './-' : file]);
      // Comparing any two different files ends with 1.
      if (answer.code === 1 && !answer.error.trim().startsWith('error')) answer.code = 0;
    } else {
      const paths = entry.from ? [entry.from, file] : [file];
      answer = await run(known.root, ['diff', ...plain, '-M', ...(area === 'staged' ? ['--cached'] : []), '--', ...paths]);
    }
    if (answer.code !== 0 && !answer.cut) return { patch: '', error: complaint(answer.error, known.root) };
    const more = answer.cut || answer.out.length > MAX_PATCH;
    return { patch: answer.out.slice(0, MAX_PATCH), ...(more ? { more } : {}) };
  }

  /** Where a listed file is, when it is really inside its repository. */
  async pathOf(repository: string, file: string): Promise<string | undefined> {
    const known = this.repositories.get(repository);
    if (!known?.view.files.some((entry) => entry.file === file)) return undefined;
    return resolveInside(known.root, file);
  }
}
