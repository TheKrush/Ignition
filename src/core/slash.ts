// What typing `/` offers: OpenCode's commands and skills, plus a few things Ignition does itself.
export interface SlashEntry {
  name: string;
  description?: string;
  /** A command is run by OpenCode, a skill goes along with the next message, an action is Ignition's own. */
  kind: 'command' | 'skill' | 'action';
  /** The skill to send. */
  id?: string;
}

const ACTIONS: SlashEntry[] = [
  { name: 'compact', description: 'Compact this conversation', kind: 'action' },
  { name: 'new', description: 'Start a new chat', kind: 'action' },
  { name: 'model', description: 'Choose the model', kind: 'action' },
  { name: 'agent', description: 'Choose the agent', kind: 'action' },
];

const MAX_DESCRIPTION = 200;

type Listed = { id?: unknown; name?: unknown; description?: unknown };

/** Only names and descriptions are kept: a skill's text and location stay with OpenCode. */
function read(list: readonly Listed[], kind: 'command' | 'skill'): SlashEntry[] {
  return list.flatMap((item) => {
    if (typeof item?.name !== 'string' || !item.name || /\s/.test(item.name)) return [];
    if (kind === 'skill' && typeof item.id !== 'string') return [];
    const description = typeof item.description === 'string' ? item.description.slice(0, MAX_DESCRIPTION) : undefined;
    return [{ name: item.name, kind, ...(description ? { description } : {}), ...(kind === 'skill' ? { id: String(item.id) } : {}) }];
  });
}

/**
 * Ignition's actions keep their names. Commands come from the project, which may be a repository
 * someone else wrote, and typing `/compact` out of habit must not run its shell steps.
 */
export function slashEntries(commands: readonly Listed[], skills: readonly Listed[]): SlashEntry[] {
  const taken = new Set(ACTIONS.map((entry) => entry.name));
  return [...ACTIONS, ...read(commands, 'command').filter((entry) => !taken.has(entry.name)), ...read(skills, 'skill')];
}

/**
 * The command or action a message asks for. Only a known name counts, so `/etc/hosts is wrong` is
 * still an ordinary message. An action takes no arguments.
 */
export function parseSlash(text: string, entries: readonly SlashEntry[]): { entry: SlashEntry; args: string } | undefined {
  const found = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!found) return undefined;
  const args = found[2]?.trim() ?? '';
  const entry = entries.find((each) => each.name === found[1] && each.kind !== 'skill');
  return entry && !(entry.kind === 'action' && args) ? { entry, args } : undefined;
}

/** What to list while a command name is being typed; nothing once anything follows it. */
export function slashMatches(text: string, entries: readonly SlashEntry[]): SlashEntry[] {
  const found = /^\/(\S*)$/.exec(text);
  if (!found) return [];
  const query = found[1].toLowerCase();
  // A name typed in full comes first, so Enter cannot complete it into a longer one.
  const starts = entries
    .filter((entry) => entry.name.toLowerCase().startsWith(query))
    .sort((a, b) => Number(b.name.toLowerCase() === query) - Number(a.name.toLowerCase() === query));
  return [...starts, ...entries.filter((entry) => !starts.includes(entry) && entry.name.toLowerCase().includes(query))];
}
