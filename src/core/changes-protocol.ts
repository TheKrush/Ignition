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

export type ChangesMessage = { type: 'state'; state: ChangesSnapshot };

export type ChangesRequest =
  | { type: 'ready' }
  | { type: 'refresh' }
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
  if (msg.type === 'openPatch' && typeof msg.file === 'string' && msg.file.length > 0) {
    return { type: 'openPatch', file: msg.file };
  }
  return undefined;
}
