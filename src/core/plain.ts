// Names and paths that OpenCode reports can hold text someone else chose, such as a folder an agent made.

/** The text with control characters and those that reorder or hide it made visible. Joiners stay: names and emoji need them. */
export const visible = (text: string): string =>
  text.replace(/[\p{Cc}\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu, '\ufffd');

/** The same for a notification, where VS Code would turn brackets into a link. */
export const unlinked = (text: string): string => visible(text).replace(/[[\]]/g, ' ');
