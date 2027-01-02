// Dedicated read-only Changes webview: what OpenCode recorded for a session, and what is changed in the workspace.
import { render } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { diffLines, type ChangesFile, type ChangesMessage, type ChangesRequest, type ChangesSnapshot, type ChangesView, type WorkspaceSnapshot } from '../core/changes-protocol';
import type { DiffScope } from '../core/protocol';
import { WorkspaceChangesView } from './workspace-changes';

declare function acquireVsCodeApi(): {
  postMessage(message: ChangesRequest): void;
  getState(): { selected?: string; view?: ChangesView } | undefined;
  setState(state: { selected?: string; view?: ChangesView }): void;
};

const api = acquireVsCodeApi();
const post = (message: ChangesRequest) => api.postMessage(message);

function splitPath(filePath: string): { name: string; dir: string } {
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  if (slash < 0) return { name: filePath, dir: '' };
  return { name: filePath.slice(slash + 1), dir: filePath.slice(0, slash) };
}

function scopeLabel(scope: DiffScope | undefined): string {
  if (scope === 'session') return 'Session';
  if (scope === 'loaded') return 'Loaded turns';
  return 'Latest turn';
}

function scopeTitle(scope: DiffScope | undefined): string {
  if (scope === 'session') return 'Covers all recorded turns in this session (as recorded by OpenCode).';
  if (scope === 'loaded') return 'Covers the loaded turns in this session; load earlier messages to include older turns.';
  return 'Covers the latest turn (as recorded by OpenCode).';
}

function statusShort(status: ChangesFile['status']): string {
  if (status === 'added') return 'A';
  if (status === 'deleted') return 'D';
  return 'M';
}

function App() {
  const [state, setState] = useState<ChangesSnapshot | undefined>(undefined);
  const [selected, setSelected] = useState<string | undefined>(() => api.getState()?.selected);
  const [chosen, setChosen] = useState<ChangesView | undefined>(() => api.getState()?.view);
  const [workspace, setWorkspace] = useState<WorkspaceSnapshot>();
  // Where OpenCode records nothing for a session, the workspace is the one view with something in it.
  const view: ChangesView = chosen ?? (state?.attributionNote ? 'workspace' : 'session');

  useEffect(() => {
    const onMessage = (event: MessageEvent<ChangesMessage>) => {
      const msg = event.data;
      if (msg?.type === 'workspace') setWorkspace(msg.workspace);
      if (msg?.type !== 'state') return;
      setState(msg.state);
      setSelected((prev) => {
        if (prev && msg.state.files.some((f) => f.file === prev)) return prev;
        return msg.state.files[0]?.file;
      });
    };
    window.addEventListener('message', onMessage);
    api.postMessage({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    api.setState({ selected, view: chosen });
  }, [selected, chosen]);

  const ready = !!state;
  useEffect(() => {
    if (ready) post({ type: 'view', view });
  }, [ready, view]);

  const activeFile = useMemo(
    () => state?.files.find((f) => f.file === selected) ?? state?.files[0],
    [state, selected],
  );

  const patchLines = useMemo(() => diffLines(activeFile?.patch ?? ''), [activeFile]);

  const selectByOffset = (delta: number) => {
    if (!state?.files.length) return;
    const idx = Math.max(
      0,
      state.files.findIndex((f) => f.file === activeFile?.file),
    );
    const nextIdx = Math.min(state.files.length - 1, Math.max(0, idx + delta));
    setSelected(state.files[nextIdx]?.file);
  };

  if (!state) {
    return (
      <main class="changes-shell">
        <div class="state-box">Loading session changes…</div>
      </main>
    );
  }

  const busy = view === 'session' ? state.loading : !!workspace?.loading;
  const title = state.title?.trim() || `Session ${state.sessionID.slice(0, 8)}`;

  return (
    <main class="changes-shell">
      <header class="changes-header">
        <div class="header-main">
          <div class="title-block">
            <h1>{title}</h1>
            <div class="views" role="tablist" aria-label="Which changes">
              <button type="button" role="tab" aria-selected={view === 'session'} title="What OpenCode recorded this chat changing" onClick={() => setChosen('session')}>
                Session
              </button>
              <button type="button" role="tab" aria-selected={view === 'workspace'} title="What is changed in the repositories of this workspace, whoever changed it" onClick={() => setChosen('workspace')}>
                Workspace
              </button>
            </div>
            <span class="scope-pill" title={view === 'session' ? scopeTitle(state.scope) : 'The files as they are now, compared by Git.'}>
              {view === 'session' ? scopeLabel(state.scope) : 'Any source'} · Read-only
            </span>
          </div>
          <div class="summary-block">
            {view === 'session' && !state.unavailable && (
              <div class="totals" aria-label={`Total changes: +${state.added} \u2212${state.removed} across ${state.files.length} files`}>
                <span class="diff-added">+{state.added}</span>
                <span class="diff-removed">{'\u2212'}{state.removed}</span>
                <span class="file-count">
                  {state.files.length} file{state.files.length === 1 ? '' : 's'}
                </span>
              </div>
            )}
            <button
              type="button"
              class="btn"
              disabled={busy}
              onClick={() => post({ type: 'refresh' })}
            >
              {busy ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </div>
      </header>

      {view === 'workspace' ? (
        <WorkspaceChangesView workspace={workspace} post={post} />
      ) : state.attributionNote ? (
        <section class="state-box" role="status">
          <p class="state-title">Session-level diff attribution is unavailable in this workspace.</p>
          <p class="state-detail">{state.attributionNote}</p>
          <button type="button" class="btn" disabled={state.loading} onClick={() => api.postMessage({ type: 'refresh' })}>
            Refresh
          </button>
        </section>
      ) : state.unavailable || state.error ? (
        <section class="state-box error" role="alert">
          <p class="state-title">Session changes are currently unavailable.</p>
          {state.error && <p class="state-detail">{state.error}</p>}
          <button type="button" class="btn" disabled={state.loading} onClick={() => api.postMessage({ type: 'refresh' })}>
            Retry
          </button>
        </section>
      ) : state.loading && state.files.length === 0 ? (
        <section class="state-box">Loading session changes…</section>
      ) : state.files.length === 0 ? (
        <section class="state-box">
          <p class="state-title">No file changes recorded by OpenCode.</p>
          <p class="state-detail">This view shows only changes attributed to this session, not unrelated workspace edits.</p>
        </section>
      ) : (
        <div class="changes-body">
          <aside class="file-list-pane" aria-label="Changed files">
            <ul
              class="file-list"
              role="listbox"
              aria-label="Changed files"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  selectByOffset(1);
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  selectByOffset(-1);
                }
              }}
            >
              {state.files.map((entry) => {
                const { name, dir } = splitPath(entry.file);
                const isSelected = entry.file === activeFile?.file;
                return (
                  <li
                    key={entry.file}
                    role="option"
                    aria-selected={isSelected}
                    class={`file-row${isSelected ? ' selected' : ''}`}
                    title={entry.file}
                    onClick={() => setSelected(entry.file)}
                  >
                    <span class={`status-badge ${entry.status}`} title={entry.status}>
                      {statusShort(entry.status)}
                    </span>
                    <div class="file-names">
                      <span class="file-name">{name}</span>
                      {dir && <span class="file-dir">{dir}</span>}
                    </div>
                    <div class="file-counts">
                      <span class="diff-added">+{entry.additions}</span>
                      <span class="diff-removed">{'\u2212'}{entry.deletions}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          </aside>

          <section class="diff-pane" aria-label="File diff">
            {activeFile && (
              <>
                <div class="diff-header">
                  <div class="diff-file-meta">
                    <span class={`status-badge ${activeFile.status}`}>{activeFile.status}</span>
                    <code class="diff-path" title={activeFile.file}>
                      {activeFile.file}
                    </code>
                    <span class="diff-added">+{activeFile.additions}</span>
                    <span class="diff-removed">{'\u2212'}{activeFile.deletions}</span>
                  </div>
                  <button
                    type="button"
                    class="btn"
                    onClick={() => api.postMessage({ type: 'openPatch', file: activeFile.file })}
                  >
                    Open patch
                  </button>
                </div>

                {activeFile.more && (
                  <div class="diff-notice" role="status">
                    OpenCode truncated this patch. Line counts reflect OpenCode&apos;s recorded summary.
                  </div>
                )}

                {patchLines.length === 0 ? (
                  <div class="state-box">OpenCode recorded no textual patch for this file.</div>
                ) : (
                  <div class="diff-scroll">
                    <pre class="diff-lines">
                      {patchLines.map((line, i) => (
                        <div key={i} class={`diff-line ${line.kind}`}>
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
    </main>
  );
}

render(<App />, document.getElementById('root')!);
