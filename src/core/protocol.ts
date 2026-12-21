// Messages between the extension host and the chat webview. The webview only renders:
// it never talks to OpenCode and never sees the server address or password.
import type { Item } from './transcript';

export interface FormFieldView {
  key: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'multiselect' | 'external';
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  placeholder?: string;
  url?: string;
  custom?: boolean;
  options?: { value: string; label: string; description?: string }[];
  default?: string | number | boolean | string[];
  when?: { key: string; op: 'eq' | 'neq'; value: string | number | boolean }[];
}

export interface FormView {
  id: string;
  sessionID: string;
  title: string;
  fields: FormFieldView[];
}

export interface PermissionView {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  message?: string;
  /** Resource patterns that "Always allow" would save. */
  save?: string[];
}

/** An assistant reply's recorded routing, ready to display. */
export interface RouteView {
  label: string;
  /** Set when OpenCode ran something other than what was requested. */
  requested?: string;
}

export type ItemView = Item & { route?: RouteView };

/** Why this chat cannot be used right now, and what the user can do about it. */
export interface BlockedView {
  kind: 'revert' | 'foreign' | 'loadError';
  message: string;
  actions: ('refresh' | 'newChat')[];
}

export interface ViewState {
  connection: { status: 'connecting' | 'ready' | 'error' | 'noWorkspace'; message?: string };
  sessionID?: string;
  busy: boolean;
  selection: {
    agent?: string;
    model?: string;
    modelDetail?: string;
    source?: string;
    variant?: string;
    hasVariants: boolean;
    warnings: string[];
  };
  queued: { id: string; text: string }[];
  attachments: { id: string; name: string }[];
  permissions: PermissionView[];
  forms: FormView[];
  hasEarlier: boolean;
  blocked?: BlockedView;
}

export type HostMessage =
  | { type: 'state'; state: ViewState }
  | { type: 'transcript'; items: ItemView[] }
  | { type: 'item'; item: ItemView }
  | { type: 'draft'; text: string }
  /** Text to insert at the cursor. */
  | { type: 'typed'; text: string }
  | { type: 'error'; text: string }
  | { type: 'focus' };

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'send'; text: string }
  | { type: 'stop' }
  | { type: 'retry' }
  | { type: 'pickAgent' }
  | { type: 'pickModel' }
  | { type: 'pickVariant' }
  | { type: 'attach' }
  | { type: 'mention' }
  | { type: 'attachData'; name: string; dataUrl: string }
  | { type: 'removeAttachment'; id: string }
  | { type: 'removeQueued'; id: string }
  | { type: 'loadEarlier' }
  | { type: 'refreshChat' }
  | { type: 'startNewChat' }
  | { type: 'copy'; text: string }
  | { type: 'copyResponse'; itemID: string }
  | { type: 'insert'; text: string }
  | { type: 'openFile'; path: string }
  | { type: 'openLink'; url: string }
  | { type: 'permissionReply'; sessionID: string; requestID: string; decision: 'once' | 'always' | 'reject' }
  | { type: 'formReply'; sessionID: string; formID: string; answer: Record<string, string | number | boolean | string[]> }
  | { type: 'formCancel'; sessionID: string; formID: string };

/** Largest pasted or dropped file, in data-URL characters (about 8 MiB of content). */
export const MAX_DATA_URL = 11_000_000;
