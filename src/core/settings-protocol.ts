// What the settings page and its host say to each other. The page only sends ids, indexes and
// enum values, and everything it sends is checked here before the host acts on it.
import type { Compatibility, Tone, UpdateState } from './compatibility';

export const SECTIONS = [
  'overview',
  'appearance',
  'input',
  'providers',
  'models',
  'agents',
  'permissions',
  'mcp',
  'config',
] as const;
export type SectionID = (typeof SECTIONS)[number];

/** The VS Code settings the page may write, with their allowed values. The first is the default. */
export const PREFS = {
  chatWidth: ['adaptive', 'focused', 'full'],
  density: ['comfortable', 'compact'],
  codeWrapDefault: ['auto', 'off', 'on'],
  editorPlacement: ['beside', 'active'],
  /** A boolean setting, shown as a choice. */
  notifications: ['on', 'off'],
} as const;
export type PrefKey = keyof typeof PREFS;

export interface OverviewData {
  version?: string;
  installedVersion?: string;
  latestVersion?: string;
  isLocalServer: boolean;
  updateState?: UpdateState;
  updateLabel?: string;
  updateSummary?: string;
  updateTone?: Tone;
  restartRequired?: boolean;
  updateAvailable?: boolean;
  updateError?: string;
  ignition: string;
  tested: string;
  compatibility: Compatibility;
  connection: string;
  message?: string;
}

export interface PrefsData {
  values: Record<PrefKey, string>;
  opencodePath: string;
  /** Keys whose value comes from workspace settings. */
  overridden: PrefKey[];
}

export interface ProviderRow {
  id: string;
  name: string;
  connected: boolean;
  needsAuth: boolean;
  canSignIn: boolean;
  methods: string[];
}

export interface ModelRow {
  key: string;
  providerID: string;
  id: string;
  /** The id sent upstream; empty for a favorite OpenCode no longer lists. */
  modelID: string;
  name: string;
  variants: string[];
  available: boolean;
  deprecated: boolean;
  favorite: boolean;
  isDefault: boolean;
}

export interface NamedRow {
  name: string;
  description: string;
}

export interface AgentRow extends NamedRow {
  id: string;
  mode: string;
  /** The model the agent pins, as `provider/model`. */
  model?: string;
}

export interface AgentsData {
  agents: AgentRow[];
  commands: NamedRow[];
  skills: NamedRow[];
}

export interface PermissionRow {
  id: string;
  action: string;
  resource: string;
}

export interface McpRow {
  name: string;
  title?: string;
  status: 'connected' | 'pending' | 'disabled' | 'failed' | 'needs_auth';
  error?: string;
}

export interface ConfigRow {
  type: 'document' | 'directory';
  path?: string;
  inWorkspace: boolean;
}

export interface SectionData {
  overview: OverviewData;
  appearance: PrefsData;
  input: PrefsData;
  providers: ProviderRow[];
  models: ModelRow[];
  agents: AgentsData;
  permissions: PermissionRow[];
  mcp: McpRow[];
  config: ConfigRow[];
}

export type SectionResult =
  | { status: 'ready'; data: SectionData[SectionID] }
  | { status: 'error'; message: string }
  | { status: 'disconnected'; message?: string };

export type SettingsMessage =
  | { type: 'header'; workspace?: string; version?: string; tone: Tone }
  | { type: 'section'; section: SectionID; result: SectionResult }
  /** An action has finished, whether or not it changed anything. */
  | { type: 'done'; notice?: { tone: 'info' | 'error'; text: string } }
  /** Something behind the page changed, so what is shown should be read again. */
  | { type: 'changed' };

const PLAIN = [
  'ready',
  'terminal',
  'update',
  'reload',
  'reconnect',
  'restartServer',
  'checkUpdates',
  'showLog',
  'copyDiagnostics',
  'changePath',
  'vscodeSettings',
  'keybindings',
] as const;
type Plain = (typeof PLAIN)[number];

export type SettingsRequest =
  | { type: Plain }
  | { type: 'load'; section: SectionID }
  | { type: 'setPref'; key: PrefKey; value: string }
  | { type: 'signIn'; id: string }
  | { type: 'favorite'; key: string }
  /** Pick the model an agent pins, in OpenCode's own configuration. */
  | { type: 'agentModel'; id: string }
  | { type: 'revoke'; id: string }
  | { type: 'mcp'; name: string; connect: boolean }
  | { type: 'openConfig'; index: number };

const isID = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 500;

/** A copy holding only the known fields, or undefined for anything else. */
export function parseSettingsRequest(raw: unknown): SettingsRequest | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const message = raw as Record<string, unknown>;
  const { type, id, key, value, name, connect, index, section } = message;
  if ((PLAIN as readonly unknown[]).includes(type)) return { type: type as Plain };
  switch (type) {
    case 'load':
      return (SECTIONS as readonly unknown[]).includes(section) ? { type, section: section as SectionID } : undefined;
    case 'setPref': {
      if (typeof key !== 'string' || !Object.hasOwn(PREFS, key)) return undefined;
      const allowed: readonly unknown[] = PREFS[key as PrefKey];
      return allowed.includes(value) ? { type, key: key as PrefKey, value: value as string } : undefined;
    }
    case 'signIn':
    case 'revoke':
    case 'agentModel':
      return isID(id) ? { type, id } : undefined;
    case 'favorite':
      return isID(key) ? { type, key } : undefined;
    case 'mcp':
      return isID(name) && typeof connect === 'boolean' ? { type, name, connect } : undefined;
    case 'openConfig':
      return Number.isInteger(index) && (index as number) >= 0 ? { type, index: index as number } : undefined;
    default:
      return undefined;
  }
}
