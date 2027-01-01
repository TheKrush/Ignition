// Which attachments the chat can show as pictures, and the bytes it may hand to the webview for that.
// The bytes come from the message OpenCode stored, never from a path or an address.
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_TOTAL, MAX_DATA_URL } from './protocol';

export interface AttachmentView {
  name: string;
  mime?: string;
  /** A file known by its address, which the editor can open. */
  opens?: boolean;
}

/** Plain raster types. SVG is a document that can carry scripts and links, so it stays a file. */
const PREVIEWABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export const previewable = (mime: unknown): mime is string => typeof mime === 'string' && PREVIEWABLE.has(mime.toLowerCase());

/** Text that can be shown as a read-only document. */
export const readable = (mime: unknown): boolean => typeof mime === 'string' && /^(text\/|application\/([\w.-]+\+)?(json|xml|yaml)$)/i.test(mime);

const PICTURES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/** What the message box says about a file waiting there. A picture chosen from disk is recognized by its name. */
export function draftView(entry: { name: string; uri: string }): AttachmentView {
  if (!entry.uri || entry.uri.startsWith('data:')) return attachmentView(entry);
  const mime = PICTURES[/\.(\w+)$/.exec(entry.name)?.[1].toLowerCase() ?? ''];
  return { name: entry.name, ...(mime ? { mime } : {}), opens: true };
}

/** The type and content of a base64 data URL. */
export function dataParts(uri: string): { mime?: string; data: string } {
  const comma = uri.indexOf(',');
  return { mime: /^data:([^;,]+);base64$/i.exec(uri.slice(0, Math.min(comma, 200)))?.[1], data: uri.slice(comma + 1) };
}

/** What the transcript says about a stored file. Its content is left out. */
export function attachmentView(file: Record<string, any>): AttachmentView {
  const mime = typeof file.mime === 'string' ? file.mime : /^data:([^;,]+)[;,]/.exec(String(file.uri ?? '').slice(0, 200))?.[1];
  return { name: String(file.name ?? mime ?? 'attachment'), ...(mime ? { mime } : {}) };
}

/** One data URL per file, in order, or null for a file that is not a picture, not stored inline or over the limits. */
export function previewUrls(files: unknown): (string | null)[] {
  if (!Array.isArray(files)) return [];
  let total = 0;
  return files.slice(0, MAX_ATTACHMENTS).map((file) => {
    if (!previewable(file?.mime) || typeof file.data !== 'string' || !file.data) return null;
    const size = file.data.length + file.mime.length + 13;
    if (size > MAX_DATA_URL || total + size > MAX_ATTACHMENT_TOTAL) return null;
    total += size;
    return `data:${file.mime.toLowerCase()};base64,${file.data}`;
  });
}
