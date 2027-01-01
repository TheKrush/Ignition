// What the hub and chats need from their surroundings. VS Code implements it in
// `extension.ts`; tests and the live harness implement it without VS Code.
/** Text for a QuickPick row, where `$(name)` would otherwise draw an icon. */
export const plain = (text: string): string => text.replaceAll('$(', '$\u200b(');

export interface PickButton {
  id: string;
  icon: string;
  tooltip: string;
}

export interface PickItem {
  id: string;
  label: string;
  description?: string;
  detail?: string;
  /** A heading row. */
  separator?: boolean;
  /** Stays listed whatever is typed in the search box. */
  alwaysShow?: boolean;
  buttons?: PickButton[];
}

export interface PickRequest {
  title: string;
  placeholder?: string;
  items: () => PickItem[] | Promise<PickItem[]>;
  onButton?: (itemID: string, buttonID: string) => Promise<void>;
  /** Buttons in the title bar. Pressing one closes the picker, and its id is the answer. */
  buttons?: PickButton[];
}

export interface Attachment {
  /** Set for a skill that goes along with the message; it has no `uri`. */
  skill?: string;
  id: string;
  name: string;
  uri: string;
}

export interface Ui {
  /** Opens read-only text, such as a patch. */
  showDocument(title: string, content: string): Promise<void>;
  pick(request: PickRequest): Promise<string | undefined>;
  input(title: string, value: string): Promise<string | undefined>;
  confirm(message: string, action: string): Promise<boolean>;
  notify(message: string): void;
  log(message: string): void;
  copy(text: string): Promise<void>;
  insert(text: string): Promise<void>;
  openFile(path: string): Promise<void>;
  /** Opens a file the user attached, which may be outside the workspace. */
  openAttached(uri: string): Promise<void>;
  /** The content of a file the user attached, as base64, or nothing when it is over the attachment limit. */
  readAttached(uri: string): Promise<string | undefined>;
  openLink(url: string): Promise<void>;
  /** Opens a folder in a window of its own. */
  openFolder(directory: string): Promise<void>;
  /** Offers the editor selection, workspace files and files on disk. */
  chooseAttachments(source: 'menu' | 'mention'): Promise<Omit<Attachment, 'id'>[]>;
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): void;
}
