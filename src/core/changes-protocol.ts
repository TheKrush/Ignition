// Messages between the host and the dedicated "Session Changes" webview.
import type { DiffScope } from './protocol';

export interface ChangesFile {
  file: string;
  status: 'added' | 'deleted' | 'modified';
  additions: number;
  deletions: number;
  patch: string;
  more?: boolean;
}

export interface ChangesSnapshot {
  sessionID: string;
  title?: string;
  loading: boolean;
  files: ChangesFile[];
  added: number;
  removed: number;
  scope?: DiffScope;
  unavailable?: boolean;
  attributionNote?: string;
  error?: string;
}

export type WorkspaceStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'conflict';
export type WorkspaceArea = 'staged' | 'working';

export interface WorkspaceFile {
  file: string;
  /** Set when a renamed or copied file had another name. */
  from?: string;
  staged?: WorkspaceStatus;
  working?: WorkspaceStatus;
}

export interface WorkspaceRepository {
  /** Its name, which is also what the host knows it by. Never a full path. */
  id: string;
  name: string;
  branch?: string;
  files: WorkspaceFile[];
  /** How many files are changed, of which `files` may be the first. */
  total: number;
  error?: string;
}

/** What is changed in the repositories of the workspace. It says nothing of who or which chat changed it. */
export interface WorkspaceSnapshot {
  loading: boolean;
  repositories: WorkspaceRepository[];
  checkedAt?: number;
  /** Not every folder could be searched. */
  partial?: boolean;
  error?: string;
}

export type ChangesView = 'session' | 'workspace';

export type ChangesMessage =
  | { type: 'state'; state: ChangesSnapshot }
  | { type: 'workspace'; workspace: WorkspaceSnapshot }
  | { type: 'workspacePatch'; repository: string; file: string; area: WorkspaceArea; patch: string; more?: boolean; error?: string };

export type ChangesRequest =
  | { type: 'ready' }
  | { type: 'refresh' }
  /** Which view is shown: only the one being looked at is kept up to date. */
  | { type: 'view'; view: ChangesView }
  | { type: 'workspacePatch'; repository: string; file: string; area: WorkspaceArea }
  | { type: 'openWorkspaceFile'; repository: string; file: string }
  | { type: 'openPatch'; file: string };

export interface DiffLine {
  text: string;
  kind: 'hunk' | 'add' | 'del' | 'meta' | 'context';
}

/** The lines of a unified diff. Inside a hunk only the first character says what a line is: `---` there is a removed `--`. */
export function diffLines(patch: string): DiffLine[] {
  const lines = patch.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  let inHunk = false;
  return lines.map((text) => {
    if (text.startsWith('@@')) {
      inHunk = true;
      return { text, kind: 'hunk' };
    }
    if (text && !' +-\\'.includes(text[0])) inHunk = false;
    if (!inHunk || text.startsWith('\\')) return { text, kind: 'meta' };
    return { text, kind: text.startsWith('+') ? 'add' : text.startsWith('-') ? 'del' : 'context' };
  });
}

export function parseChangesRequest(raw: unknown): ChangesRequest | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const msg = raw as Record<string, unknown>;
  if (msg.type === 'ready' || msg.type === 'refresh') return { type: msg.type };
  if (msg.type === 'view' && (msg.view === 'session' || msg.view === 'workspace')) return { type: 'view', view: msg.view };
  const { repository, file, area } = msg;
  if (typeof repository === 'string' && typeof file === 'string' && repository && file) {
    if (msg.type === 'workspacePatch' && (area === 'staged' || area === 'working')) return { type: 'workspacePatch', repository, file, area };
    if (msg.type === 'openWorkspaceFile') return { type: 'openWorkspaceFile', repository, file };
  }
  if (msg.type === 'openPatch' && typeof msg.file === 'string' && msg.file.length > 0) {
    return { type: 'openPatch', file: msg.file };
  }
  return undefined;
}
