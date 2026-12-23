// User folders and pins for the chat list. Pure functions over extension metadata keyed by session id;
// it never holds conversation content.

export interface Folder {
  id: string;
  name: string;
}

export interface Organization {
  folders: Folder[];
  /** Session id to folder id. A pinned chat keeps its entry, so unpinning returns it there. */
  folderOf: Record<string, string>;
  pinned: string[];
}

export interface ChatRow {
  id: string;
  updated: number;
  waiting: boolean;
  archived?: boolean;
}

export interface Group<T> {
  kind: 'attention' | 'pinned' | 'folder' | 'ungrouped' | 'archived';
  id: string;
  name: string;
  rows: T[];
}

const MAX_NAME = 60;

export function emptyOrganization(): Organization {
  return { folders: [], folderOf: {}, pinned: [] };
}

/** The name as it is stored: trimmed and capped, without splitting a character. Empty when blank. */
function cleanName(name: string): string {
  return Array.from(name.trim()).slice(0, MAX_NAME).join('').trimEnd();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isID(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** Only own entries count, so ids like `constructor` or `__proto__` never read from the prototype. */
function assigned(org: Organization, sessionID: string): string | undefined {
  return Object.hasOwn(org.folderOf, sessionID) ? org.folderOf[sessionID] : undefined;
}

function hasFolder(org: Organization, id: string): boolean {
  return org.folders.some((folder) => folder.id === id);
}

function keepAssignments(org: Organization, keep: (sessionID: string, folderID: string) => boolean): Record<string, string> {
  return Object.fromEntries(Object.entries(org.folderOf).filter(([sessionID, folderID]) => keep(sessionID, folderID)));
}

/** Reads stored data, dropping whatever is malformed, repeated or points at a folder that is not there. */
export function readOrganization(raw: unknown): Organization {
  const org = emptyOrganization();
  if (!isRecord(raw)) return org;

  if (Array.isArray(raw.folders)) {
    for (const entry of raw.folders as unknown[]) {
      if (!isRecord(entry) || !isID(entry.id) || typeof entry.name !== 'string') continue;
      const name = cleanName(entry.name);
      if (name && !hasFolder(org, entry.id)) org.folders.push({ id: entry.id, name });
    }
  }

  if (isRecord(raw.folderOf)) {
    const known = new Set(org.folders.map((folder) => folder.id));
    org.folderOf = Object.fromEntries(
      Object.entries(raw.folderOf).filter(
        (entry): entry is [string, string] => isID(entry[0]) && isID(entry[1]) && known.has(entry[1]),
      ),
    );
  }

  if (Array.isArray(raw.pinned)) org.pinned = [...new Set((raw.pinned as unknown[]).filter(isID))];

  return org;
}

export function createFolder(org: Organization, id: string, name: string): Organization {
  const clean = cleanName(name);
  if (!clean || !id || hasFolder(org, id)) return org;
  return { ...org, folders: [...org.folders, { id, name: clean }] };
}

export function renameFolder(org: Organization, id: string, name: string): Organization {
  const clean = cleanName(name);
  if (!clean || !hasFolder(org, id)) return org;
  return { ...org, folders: org.folders.map((folder) => (folder.id === id ? { id, name: clean } : folder)) };
}

/** The folder's chats become ungrouped. */
export function deleteFolder(org: Organization, id: string): Organization {
  if (!hasFolder(org, id)) return org;
  return {
    ...org,
    folders: org.folders.filter((folder) => folder.id !== id),
    folderOf: keepAssignments(org, (_, folderID) => folderID !== id),
  };
}

export function moveFolder(org: Organization, id: string, delta: -1 | 1): Organization {
  const from = org.folders.findIndex((folder) => folder.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= org.folders.length) return org;
  const folders = [...org.folders];
  [folders[from], folders[to]] = [folders[to], folders[from]];
  return { ...org, folders };
}

export function pin(org: Organization, sessionID: string): Organization {
  if (org.pinned.includes(sessionID)) return org;
  return { ...org, pinned: [...org.pinned, sessionID] };
}

export function unpin(org: Organization, sessionID: string): Organization {
  if (!org.pinned.includes(sessionID)) return org;
  return { ...org, pinned: org.pinned.filter((id) => id !== sessionID) };
}

/** Moving a chat into a folder also unpins it, so it shows where it was put. */
export function moveToFolder(org: Organization, sessionID: string, folderID: string): Organization {
  if (!hasFolder(org, folderID)) return org;
  if (assigned(org, sessionID) === folderID && !org.pinned.includes(sessionID)) return org;
  // A computed key makes an own property even for `__proto__`.
  return { ...unpin(org, sessionID), folderOf: { ...org.folderOf, [sessionID]: folderID } };
}

export function ungroup(org: Organization, sessionID: string): Organization {
  const unpinned = unpin(org, sessionID);
  if (assigned(org, sessionID) === undefined) return unpinned;
  return { ...unpinned, folderOf: keepAssignments(org, (id) => id !== sessionID) };
}

/** Drops everything kept about a chat once its deletion is confirmed. */
export function forget(org: Organization, sessionID: string): Organization {
  return ungroup(org, sessionID);
}

/**
 * Chats that a bulk archive may offer: untouched since `before` and not pinned, filed, running,
 * waiting or already archived.
 */
export function archivable<T extends ChatRow & { busy?: boolean }>(org: Organization, rows: T[], before: number): T[] {
  return rows.filter(
    (row) =>
      row.updated < before && !row.archived && !row.busy && !row.waiting && !org.pinned.includes(row.id) && assigned(org, row.id) === undefined,
  );
}

/** What a bulk archive or its undo did, including why any chat was left as it was. */
export function archiveReport(
  verb: 'Archived' | 'Restored',
  total: number,
  result: { done: string[]; failed: string[]; skipped: string[]; stopped?: 'cancelled' | 'disconnected' },
): string {
  return [
    `${verb} ${result.done.length} of ${total} chats.`,
    ...(result.skipped.length ? [`${result.skipped.length} left alone: in use or changed since the preview.`] : []),
    ...(result.failed.length ? [`${result.failed.length} failed; see Ignition: Show Log.`] : []),
    ...(result.stopped === 'disconnected' ? ['Stopped because OpenCode is disconnected.'] : []),
    ...(result.stopped === 'cancelled' ? ['Stopped because you cancelled.'] : []),
  ].join(' ');
}

/**
 * The chat list in display order, newest first within each group. A chat has one place, except that a
 * waiting one is also listed under Needs Attention. With nothing to show and no folders, there are no groups.
 */
export function groupChats<T extends ChatRow>(org: Organization, rows: T[]): Group<T>[] {
  const pins = new Set(org.pinned);
  const inFolder = new Map<string, T[]>(org.folders.map((folder) => [folder.id, []]));
  const attention: T[] = [];
  const pinned: T[] = [];
  const ungrouped: T[] = [];
  const archived: T[] = [];

  for (const row of [...rows].sort((a, b) => b.updated - a.updated)) {
    if (row.waiting) attention.push(row);
    if (row.archived) archived.push(row);
    else if (pins.has(row.id)) pinned.push(row);
    else (inFolder.get(assigned(org, row.id) ?? '') ?? ungrouped).push(row);
  }

  // With any chat or folder, the three fixed groups are always there, so they can be found and dropped on.
  const any = rows.length > 0 || org.folders.length > 0;
  const groups: Group<T>[] = [];
  const add = (kind: Group<T>['kind'], id: string, name: string, list: T[]) => groups.push({ kind, id, name, rows: list });

  if (attention.length) add('attention', 'attention', 'Needs Attention', attention);
  if (any) add('pinned', 'pinned', 'Pinned', pinned);
  for (const folder of org.folders) add('folder', folder.id, folder.name, inFolder.get(folder.id) ?? []);
  if (any) {
    add('ungrouped', 'ungrouped', 'Ungrouped', ungrouped);
    add('archived', 'archived', 'Archived', archived);
  }
  return groups;
}
