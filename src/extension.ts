// VS Code glue: the session list in the sidebar and one editor tab per chat.
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import * as vscode from 'vscode';
import { MAX_FILE_BYTES, type Prefs } from './core/protocol';
import { findOpenCode } from './host/binary';
import type { Chat } from './host/chat';
import { Connection } from './host/connection';
import { isInsideReal, resolveInside } from './host/paths';
import { chatHtml } from './host/html';
import { errorText, Hub } from './host/hub';
import { Sidebar, type Node } from './sidebar';
import type { Attachment, PickRequest, Ui } from './host/ui';

const PANEL = 'ignition.chat';
const NEW_TITLE = 'New chat';
type NewAttachment = Omit<Attachment, 'id'>;

/** The last real editor. A focused chat tab leaves `activeTextEditor` undefined. */
let lastEditor: vscode.TextEditor | undefined;

function currentEditor(): vscode.TextEditor | undefined {
  const editor = vscode.window.activeTextEditor ?? lastEditor;
  if (!editor || editor.document.isClosed) return undefined;
  return vscode.window.visibleTextEditors.find((visible) => visible.document === editor.document) ?? editor;
}

function tooLarge(name: string): undefined {
  void vscode.window.showInformationMessage(`Ignition: ${name} is too large to attach (8 MB limit).`);
  return undefined;
}

function textAttachment(name: string, text: string, announce = true): NewAttachment | undefined {
  // Measured first, so something huge is never copied into base64 just to be refused.
  if (text.length > MAX_FILE_BYTES || Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) {
    return announce ? tooLarge(name) : undefined;
  }
  return { name, uri: `data:text/plain;base64,${Buffer.from(text, 'utf8').toString('base64')}` };
}

/** The folder this window's chats belong to. Everything Ignition reads or writes for the user stays inside it. */
let workspaceFolder: vscode.WorkspaceFolder | undefined;

async function insideWorkspace(uri: vscode.Uri): Promise<boolean> {
  return !!workspaceFolder && uri.scheme === 'file' && (await isInsideReal(workspaceFolder.uri.fsPath, uri.fsPath));
}

function outsideNotice(uri: vscode.Uri): void {
  void vscode.window.showInformationMessage(
    `Ignition: ${uri.scheme === 'file' ? uri.fsPath : uri.toString()} is outside this chat's workspace folder${
      workspaceFolder ? ` (${workspaceFolder.name})` : ''
    }. To attach it on purpose, use Add context > File or image from disk.`,
  );
}

async function fileAttachment(uri: vscode.Uri): Promise<NewAttachment | undefined> {
  const name = vscode.workspace.asRelativePath(uri, false);
  const open = vscode.workspace.textDocuments.find((document) => document.uri.toString() === uri.toString());
  // Unsaved edits are what the user sees, so send those.
  if (open?.isDirty) return textAttachment(name, open.getText());
  // OpenCode reads the file itself; one that cannot be measured here is left for it to report.
  const size = await vscode.workspace.fs.stat(uri).then((stat) => stat.size, () => 0);
  return size > MAX_FILE_BYTES ? tooLarge(name) : { name, uri: uri.toString() };
}

async function fileAttachments(uris: readonly vscode.Uri[]): Promise<NewAttachment[]> {
  const found = await Promise.all(uris.map(fileAttachment));
  return found.filter((entry): entry is NewAttachment => !!entry);
}

async function selectionAttachment(announce = false): Promise<NewAttachment | undefined> {
  const editor = currentEditor();
  if (!editor || editor.selection.isEmpty) return undefined;
  if (editor.document.uri.scheme !== 'untitled' && !(await insideWorkspace(editor.document.uri))) {
    if (announce) outsideNotice(editor.document.uri);
    return undefined;
  }
  const { start, end } = editor.selection;
  const name = `${vscode.workspace.asRelativePath(editor.document.uri, false)}:${start.line + 1}-${end.line + 1}`;
  return textAttachment(name, editor.document.getText(editor.selection), announce);
}

async function pickWorkspaceFile(): Promise<NewAttachment[]> {
  if (!workspaceFolder) return [];
  const files = await vscode.workspace.findFiles(
    new vscode.RelativePattern(workspaceFolder, '**/*'),
    '**/{node_modules,.git,out,dist,.venv}/**',
    5000,
  );
  const chosen = await vscode.window.showQuickPick(
    files
      .map((uri) => ({ label: vscode.workspace.asRelativePath(uri, false), uri }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    { title: 'Add a workspace file' },
  );
  return chosen && (await insideWorkspace(chosen.uri)) ? fileAttachments([chosen.uri]) : [];
}

async function chooseAttachments(source: 'menu' | 'mention'): Promise<NewAttachment[]> {
  if (source === 'mention') return pickWorkspaceFile();
  const editor = currentEditor();
  // Listed from what is selected; anything wrong with it is said only if it is chosen.
  const selection = editor && !editor.selection.isEmpty;
  const file = editor && (await insideWorkspace(editor.document.uri)) ? editor.document.uri : undefined;
  const options = [
    ...(selection ? [{ label: '$(selection) Editor selection', description: '', id: 'selection' }] : []),
    ...(file ? [{ label: '$(file) Current file', description: vscode.workspace.asRelativePath(file, false), id: 'current' }] : []),
    { label: '$(search) Workspace file...', description: '', id: 'workspace' },
    { label: '$(folder-opened) File or image from disk...', description: '', id: 'disk' },
  ];
  const chosen = await vscode.window.showQuickPick(options, { title: 'Add context' });
  switch (chosen?.id) {
    case 'selection':
    {
      const attachment = await selectionAttachment(true);
      return attachment ? [attachment] : [];
    }
    case 'current':
      return fileAttachments([file!]);
    case 'workspace':
      return pickWorkspaceFile();
    case 'disk': {
      const uris = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: 'Attach' });
      return fileAttachments(uris ?? []);
    }
    default:
      return [];
  }
}

function showPicker(request: PickRequest): Promise<string | undefined> {
  return new Promise((done) => {
    const picker = vscode.window.createQuickPick<vscode.QuickPickItem & { id: string }>();
    picker.title = request.title;
    picker.placeholder = request.placeholder;
    picker.matchOnDescription = true;
    picker.matchOnDetail = true;
    let settled = false;
    const finish = (value?: string) => {
      if (settled) return;
      settled = true;
      picker.dispose();
      done(value);
    };
    const load = async () => {
      picker.busy = true;
      try {
        const items = await request.items();
        picker.items = items.map((item) => ({
          id: item.id,
          label: item.label,
          description: item.description,
          detail: item.detail,
          kind: item.separator ? vscode.QuickPickItemKind.Separator : vscode.QuickPickItemKind.Default,
          buttons: item.buttons?.map((button) => ({
            iconPath: new vscode.ThemeIcon(button.icon),
            tooltip: button.tooltip,
            id: button.id,
          })),
        }));
      } catch (error) {
        void vscode.window.showErrorMessage(`Ignition: ${errorText(error)}`);
      }
      picker.busy = false;
    };
    picker.onDidTriggerItemButton(async ({ item, button }) => {
      try {
        await request.onButton?.(item.id, (button as vscode.QuickInputButton & { id: string }).id);
        await load();
      } catch (error) {
        void vscode.window.showErrorMessage(`Ignition: ${errorText(error)}`);
      }
    });
    picker.onDidAccept(() => finish(picker.selectedItems[0]?.id));
    picker.onDidHide(() => finish());
    picker.show();
    void load();
  });
}

function preferences(): Prefs {
  const config = vscode.workspace.getConfiguration('ignition');
  const one = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
    const value = config.get<string>(key) as T;
    return allowed.includes(value) ? value : fallback;
  };
  return {
    followUp: one('followUpDelivery', ['steer', 'queue'], 'steer'),
    width: one('chatWidth', ['focused', 'adaptive', 'full'], 'adaptive'),
    density: one('density', ['comfortable', 'compact'], 'comfortable'),
    codeWrap: one('codeWrapDefault', ['off', 'auto', 'on'], 'auto'),
  };
}

const DOCUMENTS = 'ignition-document';
const documents = new Map<string, string>();
let documentCount = 0;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Ignition');
  const log = (message: string) => output.appendLine(`${new Date().toISOString()} ${message}`);
  const folder = vscode.workspace.workspaceFolders?.[0];
  workspaceFolder = folder?.uri.scheme === 'file' ? folder : undefined;
  // OpenCode matches folders exactly, and terminals record `D:` where VS Code reports `d:`.
  const root =
    folder?.uri.scheme === 'file' ? folder.uri.fsPath.replace(/^[a-z](?=:)/, (drive) => drive.toUpperCase()) : undefined;
  lastEditor = vscode.window.activeTextEditor;

  const ui: Ui = {
    pick: showPicker,
    input: async (title, value) => vscode.window.showInputBox({ title, value }),
    showDocument: async (title, content) => {
      const uri = vscode.Uri.from({ scheme: DOCUMENTS, path: `/${title}`, query: String(++documentCount) });
      documents.set(uri.toString(), content);
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: true });
    },
    confirm: async (message, action) =>
      (await vscode.window.showWarningMessage(message, { modal: true }, action)) === action,
    notify: (message) => void vscode.window.showInformationMessage(`Ignition: ${message}`),
    log,
    copy: async (text) => {
      await vscode.env.clipboard.writeText(text);
      vscode.window.setStatusBarMessage('$(check) Copied', 2000);
    },
    insert: async (text) => {
      const editor = currentEditor();
      if (!editor) return void vscode.window.showInformationMessage('Ignition: Open a file to insert the code into.');
      // Only a file of this workspace (or an unsaved new one) is written to, and the user is told which.
      if (editor.document.uri.scheme !== 'untitled' && !(await insideWorkspace(editor.document.uri))) {
        return outsideNotice(editor.document.uri);
      }
      const name = vscode.workspace.asRelativePath(editor.document.uri, false);
      const visible = vscode.window.visibleTextEditors.some((other) => other.document === editor.document);
      const shown = await vscode.window.showTextDocument(editor.document, editor.viewColumn);
      // Replacing a selection, or writing to a file that was not on screen, is asked about first. The
      // question is about the selection that will be written to, now that the file is showing.
      const replaces = !shown.selection.isEmpty;
      if (replaces || !visible) {
        const question = replaces ? `Replace the selected text in ${name}?` : `Insert into ${name}?`;
        if (!(await ui.confirm(question, replaces ? 'Replace' : 'Insert'))) return;
      }
      if (!(await shown.edit((edit) => edit.replace(shown.selection, text)))) {
        return void vscode.window.showWarningMessage(`Ignition: The code could not be inserted into ${name}.`);
      }
      vscode.window.setStatusBarMessage(`$(check) Inserted into ${name}`, 3000);
    },
    openFile: async (path) => {
      if (!root) return;
      const [file, line] = path.split(/:(\d+)$/);
      const target = resolve(root, file);
      const real = await resolveInside(root, target);
      if (!real) {
        return void vscode.window.showInformationMessage('Ignition only opens files inside this workspace.');
      }
      const document = await vscode.workspace.openTextDocument(real);
      const position = new vscode.Position(Math.max(0, Number(line ?? 1) - 1), 0);
      await vscode.window.showTextDocument(document, {
        viewColumn: lastEditor?.viewColumn ?? vscode.ViewColumn.One,
        selection: new vscode.Range(position, position),
      });
    },
    openLink: async (url) => {
      const open = await vscode.window.showInformationMessage(`Open this link?\n\n${url}`, { modal: true }, 'Open');
      if (open) await vscode.env.openExternal(vscode.Uri.parse(url, true));
    },
    chooseAttachments,
    get: <T>(key: string) => context.globalState.get<T>(key),
    set: (key, value) => void context.globalState.update(key, value),
  };

  // --- chat tabs --------------------------------------------------------------------

  const panels = new Map<vscode.WebviewPanel, Chat>();
  let lastPanel: vscode.WebviewPanel | undefined;
  const out = vscode.Uri.joinPath(context.extensionUri, 'out');
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');

  const hub = new Hub(ui, root, (sessionID) => {
    void vscode.window.showInformationMessage('Ignition: OpenCode is waiting for your answer.', 'Open chat').then((choice) => {
      if (choice) void openChat(sessionID);
    });
  });

  const attach = (panel: vscode.WebviewPanel): Chat => {
    const webview = panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: [out, media] };
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'assets', 'icon.png');
    const chat = hub.createChat((message) => void webview.postMessage(message));
    chat.onTitle = (title) => {
      panel.title = title ? (title.length > 40 ? `${title.slice(0, 39)}...` : title) : NEW_TITLE;
    };
    panels.set(panel, chat);
    lastPanel = panel;
    webview.onDidReceiveMessage((message: unknown) => {
      if (typeof message !== 'object' || message === null) return;
      if ((message as { type?: unknown }).type === 'retry') {
        if (root) connection.retry();
        else void vscode.commands.executeCommand('vscode.openFolder');
        return;
      }
      const type = (message as { type?: unknown }).type;
      if (type === 'showLog' || type === 'copyDiagnostics') {
        void vscode.commands.executeCommand(`ignition.${type}`);
        return;
      }
      if (type === 'openSettings') {
        void vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`);
        return;
      }
      if (type === 'ready') void webview.postMessage({ type: 'prefs', prefs: preferences() });
      void chat.handle(message);
    });
    panel.onDidChangeViewState(() => {
      if (panel.active) lastPanel = panel;
    });
    panel.onDidDispose(() => {
      hub.removeChat(chat);
      panels.delete(panel);
      if (lastPanel === panel) lastPanel = [...panels.keys()].pop();
    });
    webview.html = chatHtml({
      cspSource: webview.cspSource,
      nonce: randomBytes(16).toString('base64url'),
      scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(out, 'webview.js')).toString(),
      styleUri: webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.css')).toString(),
    });
    return chat;
  };

  const createPanel = (): [vscode.WebviewPanel, Chat] => {
    const column =
      lastPanel?.viewColumn ?? (vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active);
    const panel = vscode.window.createWebviewPanel(PANEL, NEW_TITLE, column, { retainContextWhenHidden: true });
    return [panel, attach(panel)];
  };

  /** Shows the tab for a session, opening one if needed. No id means a new chat. */
  const openChat = async (sessionID?: string): Promise<Chat> => {
    const existing = sessionID ? [...panels].find(([, chat]) => chat.sessionID === sessionID) : undefined;
    if (existing) {
      existing[0].reveal();
      return existing[1];
    }
    const [, chat] = createPanel();
    if (sessionID) await chat.open(sessionID);
    return chat;
  };

  /** The chat that commands act on: the last focused tab, or a new one. */
  const currentChat = async (): Promise<Chat> => {
    if (!lastPanel) return openChat();
    lastPanel.reveal();
    return panels.get(lastPanel)!;
  };

  // --- session list -----------------------------------------------------------------

  const sidebar = new Sidebar(hub, context.workspaceState, log);
  hub.onDidChangeSessions(() => sidebar.refresh());
  const view = vscode.window.createTreeView('ignition.sessions', {
    treeDataProvider: sidebar,
    dragAndDropController: sidebar,
    showCollapseAll: true,
  });
  // With several folders open, the list has to say which one it is for.
  if ((vscode.workspace.workspaceFolders?.length ?? 0) > 1) view.description = folder?.name;

  /**
   * The chat a global command means: the focused tab, or the only candidate. With several and
   * none focused, the user says which, rather than the last one being assumed.
   */
  const targetChat = async (title: string, candidate: (chat: Chat) => boolean): Promise<Chat | undefined> => {
    const entries = [...panels].filter(([, chat]) => candidate(chat));
    const focused = entries.find(([panel]) => panel.active);
    if (focused || entries.length <= 1) return (focused ?? entries[0])?.[1];
    const chosen = await vscode.window.showQuickPick(
      entries.map(([panel, chat]) => ({ label: panel.title, chat })),
      { title },
    );
    return chosen?.chat;
  };

  const setStatus = (status: string) => void vscode.commands.executeCommand('setContext', 'ignition.status', status);
  const updateBadge = () => {
    const waiting = hub.permissions.length + hub.forms.length;
    view.badge = waiting ? { value: waiting, tooltip: 'OpenCode is waiting for your answer' } : undefined;
  };
  hub.onDidChangeSessions(updateBadge);

  const connection = new Connection(
    () => findOpenCode(vscode.workspace.getConfiguration('ignition').get<string>('opencodePath', '')),
    {
      onStatus: (status, message) => {
        setStatus(status);
        hub.onStatus(status, message);
      },
      onReady: (client) => void hub.onReady(client),
      onEvent: (event) => hub.onEvent(event),
    },
  );

  const command = (name: string, run: (...args: any[]) => unknown) =>
    vscode.commands.registerCommand(`ignition.${name}`, run);

  context.subscriptions.push(
    output,
    view,
    vscode.workspace.registerTextDocumentContentProvider(DOCUMENTS, {
      provideTextDocumentContent: (uri) => documents.get(uri.toString()) ?? 'This view is no longer available.',
    }),
    vscode.workspace.onDidCloseTextDocument((document) => documents.delete(document.uri.toString())),
    vscode.window.registerWebviewPanelSerializer(PANEL, {
      async deserializeWebviewPanel(panel, state: { sessionID?: string } | undefined) {
        const chat = attach(panel);
        if (state?.sessionID) await chat.open(state.sessionID);
      },
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) lastEditor = editor;
    }),
    command('openChat', (sessionID: string) => openChat(sessionID)),
    command('newChat', async () => {
      await openChat();
    }),
    command('focus', async () => {
      const chat = await currentChat();
      void chat.handle({ type: 'ready' });
      chat.focusInput();
    }),
    command('refresh', () => sidebar.refresh()),
    // A keybinding passes no row, so the selected one is meant.
    command('renameChat', (node: Node | undefined = view.selection[0]) => node?.type === 'chat' && hub.renameSession(node.row.id, node.row.title)),
    command('deleteChat', async (node: Node | undefined = view.selection[0]) => {
      if (node?.type === 'chat' && (await hub.deleteSession(node.row.id, node.row.title))) sidebar.forget(node.row.id);
    }),
    command('archiveChat', (node: Node) => node.type === 'chat' && hub.setArchived(node.row.id, true)),
    command('restoreChat', (node: Node) => node.type === 'chat' && hub.setArchived(node.row.id, false)),
    command('pinChat', (node: Node) => sidebar.pin(node, true)),
    command('unpinChat', (node: Node) => sidebar.pin(node, false)),
    command('moveChat', (node: Node) => sidebar.moveChat(node)),
    command('newFolder', () => sidebar.newFolder()),
    command('renameFolder', (node: Node) => sidebar.renameFolder(node)),
    command('deleteFolder', (node: Node) => sidebar.deleteFolder(node)),
    command('moveFolderUp', (node: Node) => sidebar.moveFolder(node, -1)),
    command('moveFolderDown', (node: Node) => sidebar.moveFolder(node, 1)),
    command('searchChats', () => sidebar.search((sessionID) => openChat(sessionID))),
    command('loadOlderChats', () => hub.loadOlderSessions()),
    command('managePermissions', async () => {
      try {
        const rules = await hub.savedPermissions();
        if (!rules.length) {
          return void vscode.window.showInformationMessage('Ignition: No "always allow" rules are saved for this project.');
        }
        const chosen = await vscode.window.showQuickPick(
          // `$(` would be drawn as an icon and hide part of the rule.
          rules.map((rule) => ({ label: rule.action, description: rule.resource.replaceAll('$(', '$\u200b('), rule })),
          { title: 'Saved permissions for this project', placeHolder: 'Choose a rule to remove', matchOnDescription: true },
        );
        if (!chosen) return;
        const question = `Remove the rule "${chosen.rule.action}: ${chosen.rule.resource}"? OpenCode will ask again for matching requests in this project.`;
        if (!(await ui.confirm(question, 'Remove Rule'))) return;
        await hub.removeSavedPermission(chosen.rule.id);
        vscode.window.setStatusBarMessage('$(check) Rule removed', 3000);
      } catch (error) {
        void vscode.window.showWarningMessage(`Ignition: Could not manage saved permissions: ${errorText(error)}`);
      }
    }),
    command('addSelection', async () => {
      const editor = currentEditor();
      if (!editor || editor.selection.isEmpty) {
        return void vscode.window.showInformationMessage('Ignition: Select some text first.');
      }
      const attachment = await selectionAttachment(true);
      if (!attachment) return;
      (await currentChat()).addAttachments([attachment]);
    }),
    command('addFile', async (uri?: vscode.Uri) => {
      const target = uri ?? currentEditor()?.document.uri;
      if (!target || target.scheme !== 'file') return;
      if (!(await insideWorkspace(target))) return outsideNotice(target);
      const attachments = await fileAttachments([target]);
      if (attachments.length) (await currentChat()).addAttachments(attachments);
    }),
    command('stop', async () => (await targetChat('Stop which chat?', (chat) => chat.mayBeRunning))?.stop()),
    command('copyLastResponse', async () =>
      (await targetChat('Copy the last response of which chat?', () => true))?.copyResponse(),
    ),
    command('reconnect', () => connection.retry()),
    command('showLog', () => output.show(true)),
    command('copyDiagnostics', () =>
      ui.copy(
        [
          `Ignition ${context.extension.packageJSON.version}, VS Code ${vscode.version}, ${process.platform}`,
          hub.diagnostics(),
        ].join('\n'),
      ),
    ),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('ignition.opencodePath')) connection.retry();
      if (['chatWidth', 'density', 'codeWrapDefault', 'followUpDelivery'].some((key) => event.affectsConfiguration(`ignition.${key}`))) {
        for (const panel of panels.keys()) void panel.webview.postMessage({ type: 'prefs', prefs: preferences() });
      }
    }),
    { dispose: () => (connection.dispose(), hub.dispose()) },
  );

  if (root) {
    setStatus('connecting');
    connection.start();
  }
}

export function deactivate(): void {
  lastEditor = undefined;
}
