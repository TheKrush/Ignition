// The Workspace side of the Changes view: what is changed in each repository of the workspace, by anyone.
import { useEffect, useMemo, useState } from 'preact/hooks';
import { diffLines, type ChangesMessage, type ChangesRequest, type WorkspaceArea, type WorkspaceRepository, type WorkspaceSnapshot, type WorkspaceStatus } from '../core/changes-protocol';

type Patch = Extract<ChangesMessage, { type: 'workspacePatch' }>;

interface Row {
  key: string;
  repository: string;
  file: string;
  from?: string;
  area: WorkspaceArea;
  status: WorkspaceStatus;
}

const AREAS: readonly { area: WorkspaceArea; label: string }[] = [
  { area: 'staged', label: 'Staged' },
  { area: 'working', label: 'Not staged' },
];
const SHORT: Record<WorkspaceStatus, string> = { modified: 'M', added: 'A', deleted: 'D', renamed: 'R', copied: 'C', untracked: 'U', conflict: '!' };

const keyOf = (repository: string, area: WorkspaceArea, file: string) => [repository, area, file].join('\0');
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function rowsOf({ id, files }: WorkspaceRepository, area: WorkspaceArea): Row[] {
  return files.flatMap((entry) => {
    const status = entry[area];
    return status ? [{ key: keyOf(id, area, entry.file), repository: id, file: entry.file, area, status, ...(entry.from ? { from: entry.from } : {}) }] : [];
  });
}

function nameOf(file: string): { name: string; dir: string } {
  const slash = file.lastIndexOf('/', file.length - 2);
  return { name: file.slice(slash + 1), dir: slash < 0 ? '' : file.slice(0, slash) };
}

export function WorkspaceChangesView({ workspace, post }: { workspace: WorkspaceSnapshot | undefined; post: (message: ChangesRequest) => void }) {
  const [selected, setSelected] = useState<string>();
  const [patches, setPatches] = useState<ReadonlyMap<string, Patch>>(new Map());

  const changed = useMemo(() => (workspace?.repositories ?? []).filter(({ files, error }) => files.length || error), [workspace]);
  const clean = useMemo(() => (workspace?.repositories ?? []).filter(({ files, error }) => !files.length && !error), [workspace]);
  const rows = useMemo(() => changed.flatMap((repository) => AREAS.flatMap(({ area }) => rowsOf(repository, area))), [changed]);
  const active = rows.find(({ key }) => key === selected) ?? rows[0];

  useEffect(() => {
    const onMessage = ({ data }: MessageEvent<ChangesMessage>) => {
      if (data?.type !== 'workspacePatch') return;
      setPatches((known) => new Map(known).set(keyOf(data.repository, data.area, data.file), data));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Every reading may find the same file changed again, so what is shown of it is asked for again. The
  // last patch stays up until the new one is here.
  const readAt = workspace?.checkedAt;
  useEffect(() => setPatches((known) => new Map([...known].filter(([key]) => key === active?.key))), [readAt]);
  useEffect(() => {
    if (!active) return;
    const { repository, file, area } = active;
    // Holding an arrow key passes many files nobody means to read.
    const timer = setTimeout(() => post({ type: 'workspacePatch', repository, file, area }), 80);
    return () => clearTimeout(timer);
  }, [active?.key, readAt]);
  useEffect(() => document.querySelector('.file-row.selected')?.scrollIntoView({ block: 'nearest' }), [active?.key]);

  const patch = active && patches.get(active.key);
  const lines = useMemo(() => diffLines(patch?.patch ?? ''), [patch]);

  if (!workspace || (workspace.loading && workspace.checkedAt === undefined)) return <section class="state-box">Looking for repositories in this workspace…</section>;
  const { repositories, error, partial, checkedAt } = workspace;

  const move = (by: number) => {
    const at = rows.findIndex(({ key }) => key === active?.key);
    setSelected(rows[Math.min(rows.length - 1, Math.max(0, at + by))]?.key);
  };

  return (
    <>
      <p class="workspace-note">
        Everything not committed in the repositories of this workspace, whoever changed it. This is not a record of what this chat did.
        {checkedAt !== undefined && <span> Read at {new Date(checkedAt).toLocaleTimeString()}.</span>}
        {partial && <span> Not every folder could be searched, so there may be more repositories.</span>}
      </p>
      {error ? (
        <section class="state-box error" role="alert">
          <p class="state-title">{error}</p>
        </section>
      ) : !repositories.length ? (
        <section class="state-box">
          <p class="state-title">No Git repository was found in this workspace.</p>
        </section>
      ) : !changed.length ? (
        <section class="state-box">
          <p class="state-title">Nothing is changed in {repositories.length === 1 ? 'the repository' : `any of the ${repositories.length} repositories`} of this workspace.</p>
          <p class="state-detail">{clean.map(({ name }) => name).join(', ')}</p>
        </section>
      ) : (
        <div class="changes-body">
          <aside class="file-list-pane">
            <div
              class="file-list"
              role="listbox"
              aria-label="Changed files by repository"
              tabIndex={0}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                event.preventDefault();
                move(event.key === 'ArrowDown' ? 1 : -1);
              }}
            >
              {changed.map((repository) => (
                <div key={repository.id} class="repository" role="group" aria-label={repository.name}>
                  <div class="repository-head" title={repository.name}>
                    <span class="repository-name">{repository.name}</span>
                    {repository.branch && <span class="repository-branch">{repository.branch}</span>}
                    {!repository.error && <span class="repository-count">{plural(repository.total, 'file')}</span>}
                  </div>
                  {repository.error && <p class="repository-note error">{repository.error}</p>}
                  {AREAS.map(({ area, label }) => {
                    const entries = rowsOf(repository, area);
                    if (!entries.length) return null;
                    return (
                      <div key={area} role="group" aria-label={label}>
                        <div class="area-head">{label}</div>
                        {entries.map(({ key, file, from, status }) => {
                          const { name, dir } = nameOf(file);
                          const now = key === active?.key;
                          return (
                            <div key={key} role="option" aria-selected={now} class={`file-row${now ? ' selected' : ''}`} title={from ? `${from} → ${file}` : file} onClick={() => setSelected(key)}>
                              <span class={`status-badge ${status}`} title={status}>
                                {SHORT[status]}
                              </span>
                              <div class="file-names">
                                <span class="file-name">{name}</span>
                                {dir && <span class="file-dir">{dir}</span>}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                  {repository.total > repository.files.length && (
                    <p class="repository-note">{repository.total - repository.files.length} more not listed.</p>
                  )}
                </div>
              ))}
            </div>
            {clean.length > 0 && (
              <details class="clean-repositories">
                <summary>{plural(clean.length, 'repository', 'repositories')} without changes</summary>
                <ul>
                  {clean.map(({ id, name }) => (
                    <li key={id}>{name}</li>
                  ))}
                </ul>
              </details>
            )}
          </aside>

          <section class="diff-pane" aria-label="File diff">
            {active && (
              <>
                <div class="diff-header">
                  <div class="diff-file-meta">
                    <span class={`status-badge ${active.status}`}>{active.status}</span>
                    <code class="diff-path" title={`${active.repository}: ${active.file}`}>
                      {active.file}
                    </code>
                    {patch && !patch.more && !patch.error && lines.length > 0 && (
                      <>
                        <span class="diff-added">+{lines.filter(({ kind }) => kind === 'add').length}</span>
                        <span class="diff-removed">
                          {'\u2212'}
                          {lines.filter(({ kind }) => kind === 'del').length}
                        </span>
                      </>
                    )}
                  </div>
                  {active.status !== 'deleted' && !active.file.endsWith('/') && (
                    <button type="button" class="btn" onClick={() => post({ type: 'openWorkspaceFile', repository: active.repository, file: active.file })}>
                      Open file
                    </button>
                  )}
                </div>
                {patch?.more && (
                  <div class="diff-notice" role="status">
                    This change is too large to show whole. Open the file to see the rest.
                  </div>
                )}
                {!patch ? (
                  <div class="state-box">Reading the change…</div>
                ) : patch.error ? (
                  <div class="state-box">{patch.error}</div>
                ) : !lines.length ? (
                  <div class="state-box">Git shows no text for this change.</div>
                ) : (
                  <div class="diff-scroll">
                    <pre class="diff-lines">
                      {lines.map((line, index) => (
                        <div key={index} class={`diff-line ${line.kind}`}>
                          {line.text || ' '}
                        </div>
                      ))}
                    </pre>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      )}
    </>
  );
}
