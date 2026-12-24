// Conversation-specific response bookmarks stored locally in VS Code workspaceState.
// Stored references use OpenCode's stable `${messageID}:${partKey}` identity plus a short preview;
// bookmarks do not duplicate full assistant responses or sync across profiles/machines/CLI clients.

export interface BookmarkEntry {
  /** Stable `${messageID}:${partKey}` response key. */
  key: string;
  /** OpenCode AssistantMessage.id. */
  messageID: string;
  /** Part key within the assistant message (e.g. `text:0`). */
  partKey: string;
  /** Short single-line preview snippet derived from the bookmarked response. */
  preview: string;
  /** Epoch ms of the response (when known) or when bookmarked. */
  at: number;
  /** Epoch ms when the bookmark was saved. */
  savedAt: number;
}

export type BookmarkStore = Record<string, BookmarkEntry[]>;

const MAX_PREVIEW = 120;

export function makeBookmarkPreview(text: string): string {
  const single = text
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/[#>*_`~\[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!single) return 'Assistant response';
  return single.length > MAX_PREVIEW ? `${single.slice(0, MAX_PREVIEW - 1).trimEnd()}\u2026` : single;
}

export function sortBookmarks(entries: readonly BookmarkEntry[]): BookmarkEntry[] {
  return [...entries].sort((a, b) => a.at - b.at || a.savedAt - b.savedAt || a.key.localeCompare(b.key));
}

export function toggleBookmarkEntry(
  entries: readonly BookmarkEntry[],
  entry: BookmarkEntry,
): { items: BookmarkEntry[]; added: boolean } {
  if (entries.some((item) => item.key === entry.key)) {
    return { items: entries.filter((item) => item.key !== entry.key), added: false };
  }
  return { items: sortBookmarks([...entries, entry]), added: true };
}

export function removeBookmarkEntry(entries: readonly BookmarkEntry[], key: string): BookmarkEntry[] {
  return entries.filter((item) => item.key !== key);
}

export function readBookmarkStore(raw: unknown): BookmarkStore {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: BookmarkStore = {};
  for (const [sessionID, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!sessionID || !Array.isArray(value)) continue;
    const valid: BookmarkEntry[] = [];
    const seen = new Set<string>();
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.key === 'string' &&
        typeof rec.messageID === 'string' &&
        typeof rec.partKey === 'string' &&
        typeof rec.preview === 'string' &&
        typeof rec.at === 'number' &&
        Number.isFinite(rec.at) &&
        typeof rec.savedAt === 'number' &&
        Number.isFinite(rec.savedAt) &&
        !seen.has(rec.key)
      ) {
        seen.add(rec.key);
        valid.push({
          key: rec.key,
          messageID: rec.messageID,
          partKey: rec.partKey,
          preview: rec.preview,
          at: rec.at,
          savedAt: rec.savedAt,
        });
      }
    }
    if (valid.length) out[sessionID] = sortBookmarks(valid);
  }
  return out;
}
