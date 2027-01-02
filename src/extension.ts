// VS Code glue: the session list in the sidebar and one editor tab per chat.
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import * as vscode from 'vscode';
import { MAX_FILE_BYTES, MAX_TEXT, type Prefs } from './core/protocol';
import { findOpenCode } from './host/binary';
import type { Chat } from './host/chat';
import { isActive, repeatLabel } from './core/schedule';
import { unlinked, visible } from './core/plain';
import { ScheduleStore, type StoredSchedule } from './host/schedule-store';
import { Scheduler } from './host/scheduler';
import { Connection } from './host/connection';
import { ApprovalStore } from './host/approval-store';
import { ApprovalDiagnostics } from './host/approval-diagnostics';
import { showApprovalDiagnostics } from './host/approval-display';
import { configureServiceOwnership, inspectOwnership } from './host/service';
import { folderProblem, isInsideReal, isNetworkPath, resolveInside } from './host/paths';
import { chatHtml } from './host/html';
import { errorText, Hub, KEY, tabActivityState, type TabActivityState } from './host/hub';
import { openSettings } from './settingsPanel';
import { Management } from './host/management';
import { OpenCodeUpdates } from './updates';
import { ChangesReviewManager } from './changesPanel';
import { Sidebar, type Node } from './sidebar';
import { plain, type Attachment, type PickRequest, type Ui } from './host/ui';
import { StepDiagnostics } from './host/step-diagnostics';

const PANEL = 'ignition.chat';
const NEW_TITLE = 'New chat';
type NewAttachment = Omit<Attachment, 'id'>;

/** The last real editor. A focused chat tab leaves `activeTextEditor` undefined. */
let lastEditor: vscode.TextEditor | undefined;
let stopApprovalCapture: (() => Promise<void>) | undefined;
let stopStepCapture: (() => Promise<void>) | undefined;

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
          alwaysShow: item.alwaysShow,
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
    picker.buttons = request.buttons?.map((button) => ({
      iconPath: new vscode.ThemeIcon(button.icon),
      tooltip: button.tooltip,
      id: button.id,
    })) ?? [];
    picker.onDidTriggerButton((button) => finish((button as vscode.QuickInputButton & { id: string }).id));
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
    width: one('chatWidth', ['focused', 'adaptive', 'full'], 'adaptive'),
    density: one('density', ['comfortable', 'compact'], 'comfortable'),
    codeWrap: one('codeWrapDefault', ['off', 'auto', 'on'], 'auto'),
  };
}

/** The step-diagnostics preference, validated at the point of use: anything but true keeps capture off. */
function stepDiagnosticsEnabled(): boolean {
  return vscode.workspace.getConfiguration('ignition').get<boolean>('stepDiagnostics', false) === true;
}

const FOLDER = 'folder';
const SIDE_CHAT = 'sideChat';
const DOCUMENTS = 'ignition-document';
const documents = new Map<string, string>();
let documentCount = 0;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Ignition');
  const log = (message: string) => output.appendLine(`${new Date().toISOString()} ${message}`);
  // With several folders open, which one Ignition works in is the user's choice, never assumed.
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((candidate) => candidate.uri.scheme === 'file');
  const several = folders.length > 1;
  const stored = context.workspaceState.get<string>(FOLDER);
  const folder = several ? folders.find((candidate) => candidate.uri.toString() === stored) : vscode.workspace.workspaceFolders?.[0];
  workspaceFolder = folder?.uri.scheme === 'file' ? folder : undefined;
  // OpenCode matches folders exactly, and terminals record `D:` where VS Code reports `d:`.
  const root =
    folder?.uri.scheme === 'file' ? folder.uri.fsPath.replace(/^[a-z](?=:)/, (drive) => drive.toUpperCase()) : undefined;
  lastEditor = vscode.window.activeTextEditor;

  // Bookmarks belong to chats of this folder. Kept for every window, two folders' windows would overwrite each other's.
  const stateFor = (key: string): vscode.Memento => (key === KEY.bookmarks ? context.workspaceState : context.globalState);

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
    openAttached: async (uri) => {
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.parse(uri), { preview: true, viewColumn: lastEditor?.viewColumn ?? vscode.ViewColumn.One });
    },
    readAttached: async (uri) => {
      const file = vscode.Uri.parse(uri);
      // Measured again: it may have changed since it was attached.
      if ((await vscode.workspace.fs.stat(file)).size > MAX_FILE_BYTES) return undefined;
      return Buffer.from(await vscode.workspace.fs.readFile(file)).toString('base64');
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
    openFolder: async (directory) => {
      const problem = await folderProblem(directory);
      if (problem) return void vscode.window.showWarningMessage(`Ignition: ${problem}`);
      // Reaching a network folder can send credentials to it, so that is never done on one click.
      if (isNetworkPath(directory) && !(await ui.confirm(`Open this network folder?\n\n${visible(directory)}`, 'Open'))) return;
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(directory), { forceNewWindow: true });
    },
    chooseAttachments,
    get: <T>(key: string) => stateFor(key).get<T>(key),
    set: (key, value) => void stateFor(key).update(key, value),
  };

  // --- chat tabs --------------------------------------------------------------------

  const panels = new Map<vscode.WebviewPanel, Chat>();
  let lastPanel: vscode.WebviewPanel | undefined;
  const out = vscode.Uri.joinPath(context.extensionUri, 'out');
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');

  const hub = new Hub(ui, root, (sessionID) => {
    if (!vscode.workspace.getConfiguration('ignition').get<boolean>('notifications', true)) return;
    void vscode.window.showInformationMessage('Ignition: OpenCode is waiting for your answer.', 'Open chat').then((choice) => {
      if (choice) void openChat(sessionID);
    });
  });
  hub.onUnwatchedRecovery = (sessionID, stopped) => {
    if (!vscode.workspace.getConfiguration('ignition').get<boolean>('notifications', true)) return;
    const title = hub.titleOf(sessionID);
    const chat = title ? `"${unlinked(title)}"` : 'A chat without an open tab';
    const answer = stopped
      ? vscode.window.showWarningMessage(`Ignition: ${chat}: ${stopped}`, 'Open chat')
      : vscode.window.showInformationMessage(
          `Ignition: ${chat} keeps recovering from provider congestion without an open tab.`,
          'Open chat',
          'Cancel recovery',
        );
    void answer.then((choice) => {
      if (choice === 'Open chat') void openChat(sessionID);
      else if (choice) void hub.cancelRecovery(sessionID);
    });
  };
  const approvalDirectory = context.storageUri && vscode.Uri.joinPath(context.storageUri, 'approval-diagnostics').fsPath;
  const approvals = new ApprovalDiagnostics(new ApprovalStore(approvalDirectory));
  hub.approvalDiagnostics = approvals;
  const stepDirectory = context.storageUri && vscode.Uri.joinPath(context.storageUri, 'step-diagnostics').fsPath;
  const steps = new StepDiagnostics(stepDirectory, {
    client: () => hub.client,
    setting: stepDiagnosticsEnabled,
  });
  hub.stepDiagnostics = steps;

  // --- scheduled prompts ------------------------------------------------------------

  const scheduleDirectory = context.storageUri && vscode.Uri.joinPath(context.storageUri, 'scheduled-prompts').fsPath;
  const schedules = new ScheduleStore(scheduleDirectory, () => context.workspaceState.get('scheduledPrompts'));
  const scheduler = new Scheduler(hub, schedules, {
    attention: (entry) => {
      if (!vscode.workspace.getConfiguration('ignition').get<boolean>('notifications', true)) return;
      const what = entry.status === 'missed' ? 'was missed and not sent' : 'needs a look';
      void vscode.window.showWarningMessage(`Ignition: A scheduled prompt ${what}.`, 'Open chat').then((choice) => {
        if (choice) void openChat(entry.sessionID);
      });
    },
  });

  const whenLabel = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

  /** Every chat's scheduled prompts in one list, soonest first. */
  const viewScheduled = async (): Promise<void> => {
    scheduler.reload();
    if (scheduler.storageProblem) return void vscode.window.showWarningMessage(`Ignition: ${scheduler.storageProblem}`);
    const entries = scheduler.list().filter(isActive);
    if (!entries.length) {
      return void vscode.window.showInformationMessage('Ignition: No prompts are scheduled. Use the clock button beside Send.');
    }
    const picked = await vscode.window.showQuickPick(
      entries.map((entry) => ({
        label: plain(entry.title),
        description: `${entry.status} · ${entry.repeat ? repeatLabel(entry.repeat) + ' · ' : ''}${entry.status === 'paused' ? 'No dispatch' : whenLabel(entry.at)}`,
        detail: plain(entry.note ?? entry.text.replace(/\s+/g, ' ').slice(0, 200)),
        entry,
      })),
      { title: 'Scheduled Prompts', placeHolder: 'Choose one to open, change or cancel' },
    );
    if (picked) await actOnScheduled(picked.entry);
  };

  const actOnScheduled = async (entry: StoredSchedule): Promise<void> => {
    const waiting = entry.status === 'pending' || entry.status === 'waiting';
    const stopped = entry.status === 'missed' || entry.status === 'failed';
    const unresolved = entry.status === 'sending' && entry.uncertain;
    const actions = [
      { label: 'Open chat', id: 'open' as const },
      ...(entry.uncertain || entry.status === 'sending' || entry.status === 'cancelled' ? [] : [{ label: 'Edit or reschedule', id: 'edit' as const }]),
      ...(!entry.repeat && (entry.status === 'pending' || stopped) ? [{ label: stopped ? 'Retry now' : 'Send now', id: 'sendNow' as const }] : []),
      ...(unresolved || (entry.repeat && stopped && entry.uncertain) ? [{ label: 'Check delivery', id: 'sendNow' as const }] : []),
      ...(entry.repeat && !entry.uncertain && entry.status !== 'sending' ? [
        entry.status === 'paused' ? { label: 'Resume', id: 'resume' as const } : { label: 'Pause', id: 'pause' as const },
        { label: 'Cancel recurrence', id: 'cancel' as const },
      ] : []),
      ...(!entry.repeat && waiting ? [{ label: 'Cancel', id: 'cancel' as const }] : []),
      ...(stopped && (!entry.repeat || entry.uncertain) ? [{ label: 'Dismiss', id: 'dismiss' as const }] : []),
    ];
    const action = await vscode.window.showQuickPick(actions, { title: plain(entry.title) });
    if (!action) return;
    if (action.id === 'open') return void (await openChat(entry.sessionID));
    if (action.id === 'edit') return (await openChat(entry.sessionID)).editScheduled(entry.id);
    const problem = await scheduler[action.id](entry);
    if (problem) void vscode.window.showWarningMessage(`Ignition: ${problem}`);
  };

  if (several && !folder) hub.connection = { status: 'noWorkspace', message: 'Choose which folder Ignition works in.' };

  // A chat can move between a tab and the side bar, so what it posts to is looked up each time.
  const sinks = new Map<Chat, vscode.Webview>();
  const listeners = new Map<Chat, vscode.Disposable>();
  const drafts = new Map<Chat, string>();
  /** Chats whose typed text is to be put into the view they have just moved to. */
  const moved = new Set<Chat>();
  let side: { view: vscode.WebviewView; chat: Chat } | undefined;
  let panelSlot: { view: vscode.WebviewView; chat: Chat } | undefined;
  let forSide: Chat | undefined;
  const tabIconStates = new Map<vscode.WebviewPanel, TabActivityState>();
  const tabIconPair = (name: string) => ({
    light: vscode.Uri.joinPath(context.extensionUri, 'assets', `tab-${name}-light.svg`),
    dark: vscode.Uri.joinPath(context.extensionUri, 'assets', `tab-${name}-dark.svg`),
  });
  const tabIcons: Record<TabActivityState, { light: vscode.Uri; dark: vscode.Uri }> = {
    idle: tabIconPair('idle'),
    running: tabIconPair('running'),
    waiting: tabIconPair('waiting'),
  };
  const refreshTabIcons = () => {
    for (const [panel, chat] of panels) {
      const id = chat.sessionID;
      const waiting = (!!id && hub.waitingFor(id)) || chat.waitingElsewhere;
      const running = chat.state().busy || (!!id && hub.runningFor(id));
      const next = tabActivityState(waiting, running);
      if (tabIconStates.get(panel) === next) continue;
      tabIconStates.set(panel, next);
      panel.iconPath = tabIcons[next];
    }
  };

  const changesReview = new ChangesReviewManager(context, hub, ui);

  const newChat = (): Chat => {
    const chat: Chat = hub.createChat((message) => {
      // A view a chat has just moved to is not listening yet. Text handed back now is kept for it.
      if (message.type === 'draft' && moved.has(chat)) {
        const typed = drafts.get(chat);
        drafts.set(chat, typed ? `${message.text}\n${typed}` : message.text);
        return;
      }
      void sinks.get(chat)?.postMessage(message);
    });
    chat.onShowChanges = (snapshot, range) => changesReview.open(snapshot, range, () => chat.refreshChanges());
    chat.onChangesUpdated = (snapshot, range) => changesReview.update(snapshot, range);
    return chat;
  };

  const disconnect = (chat: Chat) => {
    listeners.get(chat)?.dispose();
    listeners.delete(chat);
    sinks.delete(chat);
  };

  const retire = (chat: Chat) => {
    disconnect(chat);
    drafts.delete(chat);
    moved.delete(chat);
    hub.removeChat(chat);
  };

  const connect = (webview: vscode.Webview, chat: Chat, setTitle: (title: string) => void) => {
    disconnect(chat);
    webview.options = { enableScripts: true, localResourceRoots: [out, media] };
    sinks.set(chat, webview);
    chat.onTitle = (title) => setTitle(title ? (title.length > 40 ? `${title.slice(0, 39)}...` : title) : NEW_TITLE);
    chat.onOpenChat = async (sessionID) => {
      await openChat(sessionID);
    };
    chat.onTitle(chat.title);
    listeners.set(
      chat,
      webview.onDidReceiveMessage((message: unknown) => {
        if (typeof message !== 'object' || message === null) return;
        const { type, text } = message as { type?: unknown; text?: unknown };
        if (type === 'retry') {
          if (root) connection.retry();
          else void vscode.commands.executeCommand(several ? 'ignition.chooseFolder' : 'vscode.openFolder');
          return;
        }
        if (type === 'draftChanged') {
          if (text && side?.chat === chat) lastPanel = undefined;
          // A view that has just taken over says it is empty before it has been given the text.
          if (typeof text === 'string' && text.length <= MAX_TEXT && !moved.has(chat)) drafts.set(chat, text);
          return;
        }
        if (type === 'showLog' || type === 'copyDiagnostics') {
          void vscode.commands.executeCommand(`ignition.${type}`);
          return;
        }
        if (type === 'openSettings') {
          void vscode.commands.executeCommand('ignition.openSettings');
          return;
        }
        if (type === 'ready') void webview.postMessage({ type: 'prefs', prefs: preferences() });
        void chat.handle(message);
        if (type === 'ready' && moved.delete(chat)) void webview.postMessage({ type: 'setDraft', text: drafts.get(chat) ?? '' });
      }),
    );
    webview.html = chatHtml({
      cspSource: webview.cspSource,
      nonce: randomBytes(16).toString('base64url'),
      scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(out, 'webview.js')).toString(),
      styleUri: webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.css')).toString(),
    });
  };

  const attach = (panel: vscode.WebviewPanel, chat = newChat()): Chat => {
    wake();
    panels.set(panel, chat);
    refreshTabIcons();
    lastPanel = panel;
    connect(panel.webview, chat, (title) => (panel.title = title));
    panel.onDidChangeViewState(() => {
      if (panel.active) lastPanel = panel;
    });
    panel.onDidDispose(() => {
      // A chat that moved to the side bar is no longer this tab's to end.
      if (panels.get(panel) === chat) {
        panels.delete(panel);
        tabIconStates.delete(panel);
        retire(chat);
      }
      if (lastPanel === panel) lastPanel = [...panels.keys()].pop();
    });
    return chat;
  };

  const createPanel = (chat?: Chat): [vscode.WebviewPanel, Chat] => {
    const column =
      lastPanel?.viewColumn ??
      (vscode.window.activeTextEditor && vscode.workspace.getConfiguration('ignition').get('editorPlacement') !== 'active'
        ? vscode.ViewColumn.Beside
        : vscode.ViewColumn.Active);
    const panel = vscode.window.createWebviewPanel(PANEL, NEW_TITLE, column, { retainContextWhenHidden: true });
    return [panel, attach(panel, chat)];
  };

  /** Puts a chat in the side bar. One it replaces keeps anything unsent by moving to a tab. */
  const showInSide = (view: vscode.WebviewView, chat: Chat) => {
    const previous = side?.chat;
    side = { view, chat };
    // A view keeps the text it held for its last chat, so it is always told what the new one has.
    if (previous && previous !== chat) moved.add(chat);
    connect(view.webview, chat, (title) => (view.description = title));
    if (!previous || previous === chat) return;
    // Unsent text, files or a message that may not have arrived are kept in a tab.
    if (drafts.get(previous) || previous.state().attachments.length || previous.state().blocked || previous.inFlight) {
      disconnect(previous);
      moved.add(previous);
      createPanel(previous);
    } else retire(previous);
  };

  const sideView: vscode.WebviewViewProvider = {
    async resolveWebviewView(view, resolved) {
      wake();
      const chat = forSide ?? newChat();
      const restore = forSide ? undefined : (resolved.state as { sessionID?: string } | undefined)?.sessionID;
      forSide = undefined;
      showInSide(view, chat);
      view.onDidDispose(() => {
        if (side?.view !== view) return;
        retire(side.chat);
        side = undefined;
      });
      if (restore) await chat.open(restore);
    },
  };

  /** Moves a tab's chat to the side bar, so it is only ever in one place. */
  const moveToSide = async (panel: vscode.WebviewPanel) => {
    const chat = panels.get(panel);
    if (!chat) return;
    panels.delete(panel);
    disconnect(chat);
    moved.add(chat);
    panel.dispose();
    // Commands now mean the side bar's chat, until a tab is focused again.
    lastPanel = undefined;
    if (side) {
      showInSide(side.view, chat);
      side.view.show();
    } else {
      forSide = chat;
      // The view is contributed only once it is wanted: a second view hides the chat list's title buttons.
      await context.workspaceState.update(SIDE_CHAT, true);
      await vscode.commands.executeCommand('setContext', 'ignition.sideChat', true);
      await vscode.commands.executeCommand('ignition.chatView.focus');
    }
  };

  const popOut = () => {
    if (!side) return;
    const { view, chat } = side;
    disconnect(chat);
    moved.add(chat);
    side = undefined;
    createPanel(chat);
    const fresh = newChat();
    moved.add(fresh);
    showInSide(view, fresh);
  };

  const panelChatView: vscode.WebviewViewProvider = {
    async resolveWebviewView(view, resolved) {
      wake();
      const chat = newChat();
      const restore = (resolved.state as { sessionID?: string } | undefined)?.sessionID;
      panelSlot = { view, chat };
      connect(view.webview, chat, (title) => (view.description = title));
      view.onDidDispose(() => {
        if (panelSlot?.view !== view) return;
        retire(panelSlot.chat);
        panelSlot = undefined;
      });
      if (restore) await chat.open(restore);
    },
  };

  /** Shows the view for a session, opening a tab if needed. No id means a new chat. */
  const openChat = async (sessionID?: string): Promise<Chat> => {
    if (sessionID && side?.chat.sessionID === sessionID) {
      side.view.show();
      return side.chat;
    }
    if (sessionID && panelSlot?.chat.sessionID === sessionID) {
      panelSlot.view.show();
      return panelSlot.chat;
    }
    const existing = sessionID ? [...panels].find(([, chat]) => chat.sessionID === sessionID) : undefined;
    if (existing) {
      existing[0].reveal();
      return existing[1];
    }
    const [, chat] = createPanel();
    if (sessionID) await chat.open(sessionID);
    refreshTabIcons();
    return chat;
  };

  /** The chat that commands act on: the last focused tab, the side bar's, the panel's, or a new one. */
  const currentChat = async (): Promise<Chat> => {
    if (lastPanel) {
      lastPanel.reveal();
      return panels.get(lastPanel)!;
    }
    if (side?.view.visible) return side.chat;
    if (panelSlot?.view.visible) return panelSlot.chat;
    return openChat();
  };

  // --- session list -----------------------------------------------------------------

  const sidebar = new Sidebar(hub, context.workspaceState, log);
  hub.onDidChangeSessions(() => sidebar.refresh());
  const view = vscode.window.createTreeView('ignition.sessions', {
    treeDataProvider: sidebar,
    dragAndDropController: sidebar,
    showCollapseAll: true,
  });
  // The list is for one folder, so it says which.
  view.description = folder?.name;

  /**
   * The chat a global command means: the focused tab, or the only candidate. With several and
   * none focused, the user says which, rather than the last one being assumed.
   */
  const targetChat = async (title: string, candidate: (chat: Chat) => boolean): Promise<Chat | undefined> => {
    const entries = [...panels].filter(([, chat]) => candidate(chat)).map(([panel, chat]) => ({ label: panel.title, chat, active: panel.active }));
    if (side && candidate(side.chat)) entries.push({ label: `${side.view.description ?? NEW_TITLE} (side bar)`, chat: side.chat, active: false });
    if (panelSlot && candidate(panelSlot.chat)) entries.push({ label: `${panelSlot.view.description ?? NEW_TITLE} (panel)`, chat: panelSlot.chat, active: false });
    const focused = entries.find((entry) => entry.active);
    if (focused || entries.length <= 1) return (focused ?? entries[0])?.chat;
    const chosen = await vscode.window.showQuickPick(
      entries,
      { title },
    );
    return chosen?.chat;
  };

  const setStatus = (status: string) => void vscode.commands.executeCommand('setContext', 'ignition.status', status);
  const updateBadge = () => {
    const waiting = hub.permissions.length + hub.forms.length;
    view.badge = waiting ? { value: waiting, tooltip: 'OpenCode is waiting for your answer' } : undefined;
  };
  hub.onDidChangeSessions(() => {
    updateBadge();
    refreshTabIcons();
  });
  const updates = new OpenCodeUpdates(
    new Management(hub),
    String(context.extension.packageJSON.version),
    () => vscode.workspace.getConfiguration('ignition').get<string>('opencodePath', ''),
    () => hub.directory,
  );
  // Which server answers changes only with the connection, so only then are the versions read again.
  let wasReady = false;
  hub.onDidChangeSessions(() => {
    const ready = hub.connection.status === 'ready';
    if (ready && !wasReady) void updates.read({ quiet: true }).catch((error) => log(`could not read the OpenCode versions: ${errorText(error)}`));
    wasReady = ready;
  });
  // A turn ending or a connection returning is when a waiting prompt can go.
  hub.onDidChangeSessions(() => void scheduler.tick());
  scheduler.onDidChange(() => sidebar.refresh());

  configureServiceOwnership(context.globalState);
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

  // The extension also loads when VS Code starts, for scheduled prompts. OpenCode is connected to,
  // and so perhaps started, only once something of Ignition's is used or a prompt is still to be sent.
  let woken = false;
  const wake = () => {
    if (!root || woken) return;
    woken = true;
    setStatus('connecting');
    connection.start();
  };
  view.onDidChangeVisibility((event) => {
    if (event.visible) wake();
  });

  const command = (name: string, run: (...args: any[]) => unknown) =>
    vscode.commands.registerCommand(`ignition.${name}`, (...args: any[]) => {
      // Reconnect wakes for itself: a retry right after a start would only cut the first attempt off.
      if (name !== 'reconnect') wake();
      return run(...args);
    });

  // These commands do not wake OpenCode. Serialize operator actions with shutdown and clear.
  let approvalAction: Promise<void> = Promise.resolve();
  stopApprovalCapture = () => {
    approvalAction = approvalAction.then(() => approvals.disable()).catch(() => {});
    return approvalAction;
  };
  const approvalCommand = (name: string, run: () => Promise<void>, serialize = true) => vscode.commands.registerCommand(`ignition.${name}`, () => {
    if (!serialize) return run().catch(() => { void vscode.window.showWarningMessage('Ignition: Approval diagnostics could not complete the operation. Check workspace storage or another capture window.'); });
    approvalAction = approvalAction.then(run).catch(() => {
      void vscode.window.showWarningMessage('Ignition: Approval diagnostics could not complete the operation. Check workspace storage or another capture window.');
    });
    return approvalAction;
  });
  const approvalRead = <T>(read: () => Promise<T>): Promise<T> => {
    const result = approvalAction.then(read);
    approvalAction = result.then(() => undefined, () => undefined);
    return result;
  };

  // Step diagnostics serialize the same way, on their own chain.
  let stepAction: Promise<void> = Promise.resolve();
  stopStepCapture = () => {
    stepAction = stepAction.then(() => steps.disable()).catch(() => {});
    return stepAction;
  };
  const stepCommand = (name: string, run: () => Promise<void>) => vscode.commands.registerCommand(`ignition.${name}`, () => {
    stepAction = stepAction.then(run).catch(() => {
      void vscode.window.showWarningMessage('Ignition: Step diagnostics could not complete the operation. Check workspace storage or another capture window.');
    });
    return stepAction;
  });

  context.subscriptions.push(
    output,
    view,
    approvalCommand('enableApprovalDiagnostics', async () => {
      await approvals.enable();
      hub.diagnostic(() => approvals.queueList(hub.permissions, Date.now(), (sessionID) => !!hub.parents.get(sessionID)));
      ui.notify('Approval diagnostics enabled for this window.');
    }),
    approvalCommand('disableApprovalDiagnostics', async () => { await approvals.disable(); ui.notify('Approval diagnostics disabled.'); }),
    approvalCommand('showApprovalDiagnostics', () => showApprovalDiagnostics({
      chooseView: async () => (await vscode.window.showQuickPick([
        { label: 'Frequency summary', value: 'summary' as const },
        { label: 'Resource frequency pages', value: 'resources' as const },
        { label: 'Proposed persistence frequency pages', value: 'persistence' as const },
        { label: 'Individual observations', value: 'observations' as const },
      ], { title: 'Approval Diagnostics' }))?.value,
      chooseSort: async () => (await vscode.window.showQuickPick([
        { label: 'Most requests', value: 'requests' as const }, { label: 'Most operator choices', value: 'operator' as const },
        { label: 'Most automatic decisions', value: 'automatic' as const }, { label: 'Most observed rejections', value: 'rejected' as const },
        { label: 'Longest observed event waits', value: 'maxWait' as const },
      ], { title: 'Sort frequency groups' }))?.value,
      choosePage: async (max) => {
        const value = await vscode.window.showInputBox({ title: 'Approval diagnostics page', prompt: `Page number (1 to ${max})`, value: '1', validateInput: (input) => /^[1-9]\d{0,3}$/.test(input) && Number(input) <= max ? undefined : `Enter a page from 1 to ${max}.` });
        return value === undefined ? undefined : Number(value);
      },
      summary: async () => approvals.summary(await approvalRead(() => approvals.snapshot())),
      frequencies: async (kind, page, sort) => approvals.frequencies(kind, page, sort, await approvalRead(() => approvals.snapshot())),
      details: async (page) => approvals.details(page, await approvalRead(() => approvals.snapshot())),
      show: (title, content) => ui.showDocument(title, content),
    }), false),
    approvalCommand('clearApprovalDiagnostics', async () => {
      await approvals.clear();
      if (approvals.enabled) hub.diagnostic(() => approvals.queueList(hub.permissions, Date.now(), (sessionID) => !!hub.parents.get(sessionID)));
      ui.notify('Approval diagnostics cleared.');
    }),
    stepCommand('enableStepDiagnostics', async () => { await steps.enable(); ui.notify('Step diagnostics enabled for this window.'); }),
    stepCommand('disableStepDiagnostics', async () => { await steps.disable(); ui.notify('Step diagnostics disabled.'); }),
    stepCommand('clearStepDiagnostics', async () => { await steps.clear(); ui.notify('Step diagnostics cleared.'); }),
    vscode.workspace.registerTextDocumentContentProvider(DOCUMENTS, {
      provideTextDocumentContent: (uri) => documents.get(uri.toString()) ?? 'This view is no longer available.',
    }),
    vscode.workspace.onDidCloseTextDocument((document) => documents.delete(document.uri.toString())),
    vscode.window.registerWebviewPanelSerializer(PANEL, {
      async deserializeWebviewPanel(panel, state: { sessionID?: string } | undefined) {
        const chat = attach(panel);
        if (state?.sessionID) await chat.open(state.sessionID);
        refreshTabIcons();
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
    command('viewScheduledPrompts', viewScheduled),
    // A keybinding passes no row, so the selected one is meant.
    command('renameChat', (node: Node | undefined = view.selection[0]) => node?.type === 'chat' && hub.renameSession(node.row.id, node.row.title)),
    command('deleteChat', async (node: Node | undefined = view.selection[0]) => {
      if (node?.type === 'chat' && (await hub.deleteSession(node.row.id, node.row.title))) sidebar.forget(node.row.id);
    }),
    command('archiveChat', (node: Node) => node.type === 'chat' && hub.setArchived(node.row.id, true)),
    command('stopRecovery', (node?: Node) => (node?.type === 'chat' ? hub.cancelRecovery(node.row.id, true) : undefined)),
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
    command('loadAllChats', () => hub.loadAllSessions()),
    command('archiveOlderChats', () => sidebar.archiveOlder()),
    command('newChatInFolder', (node: Node) => {
      if (node?.type !== 'group' || node.group.kind !== 'folder') return;
      const [, chat] = createPanel();
      const folderID = node.group.id;
      chat.onCreated = (sessionID) => sidebar.file(sessionID, folderID);
    }),
    command('switchSidebarChat', () =>
      sidebar.search(async (sessionID) => {
        await openChat(sessionID);
        const entry = [...panels].find(([, chat]) => chat.sessionID === sessionID);
        if (entry) await moveToSide(entry[0]);
      }),
    ),
    vscode.window.registerWebviewViewProvider('ignition.chatView', sideView, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerWebviewViewProvider('ignition.panelChat', panelChatView, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    command('openInSidebar', async (node?: Node) => {
      // From the chat list the row is opened first; from a tab's title bar it is that tab.
      if (node?.type === 'chat') {
        if (side?.chat.sessionID === node.row.id) return side.view.show();
        await openChat(node.row.id);
      }
      const entry = [...panels].find(([panel, chat]) => (node?.type === 'chat' ? chat.sessionID === node.row.id : panel.active));
      if (entry) await moveToSide(entry[0]);
    }),
    command('popOutChat', () => popOut()),
    command('newSidebarChat', () => side && showInSide(side.view, newChat())),
    command('chooseFolder', async () => {
      const chosen = await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Folder for Ignition to work in' });
      if (!chosen || chosen.uri.toString() === folder?.uri.toString()) return;
      if (chosen.uri.scheme !== 'file') return void vscode.window.showWarningMessage('Ignition: Choose a local folder.');
      const question = `Work in "${chosen.name}"? The window reloads so chats and file access change together.`;
      if (!(await ui.confirm(question, 'Reload Window'))) return;
      await context.workspaceState.update(FOLDER, chosen.uri.toString());
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    }),
    updates,
    command('openSettings', () => openSettings(context, hub, updates)),
    changesReview,
    command('managePermissions', async () => {
      try {
        const safe = (value: string) => value.replaceAll('$(', '$\u200b(');
        const session = hub.sessionRules().map((rule) => ({
          label: rule.action,
          description: safe(rule.resource),
          detail: `For one chat session in ${safe(rule.directory)} (answered by Ignition)`,
          question: `Stop allowing "${rule.action}: ${rule.resource}" for that chat?`,
          remove: async () => hub.removeSessionRule(rule),
        }));
        // Session allowances are Ignition's own, so they can be removed while OpenCode is away.
        const saved = await hub.savedPermissions().catch((error) => {
          if (!session.length) throw error;
          void vscode.window.showWarningMessage(`Ignition: Project rules could not be read: ${errorText(error)}`);
          return [];
        });
        const rules = [
          ...session,
          ...saved.map((rule) => ({
            label: rule.action,
            description: safe(rule.resource),
            detail: 'Saved in OpenCode for this project',
            question: `Remove the rule "${rule.action}: ${rule.resource}"? OpenCode will ask again for matching requests in this project.`,
            remove: () => hub.removeSavedPermission(rule.id),
          })),
        ];
        if (!rules.length) return void vscode.window.showInformationMessage('Ignition: Nothing is being allowed automatically.');
        const chosen = await vscode.window.showQuickPick(rules, {
          title: 'Allowed without asking',
          placeHolder: 'Choose one to remove',
          matchOnDescription: true,
        });
        if (!chosen || !(await ui.confirm(chosen.question, 'Remove Rule'))) return;
        await chosen.remove();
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
    command('reconnect', () => (connection.retry(), wake())),
    command('restartServer', async () => {
      const ownership = await inspectOwnership(connection.currentEndpoint());
      if (ownership.kind !== 'managed') {
        const choice = await vscode.window.showWarningMessage(
          `Ignition cannot safely restart this OpenCode server: ${ownership.reason} Restart it from OpenCode's terminal or service manager, then choose Reconnect.`,
          { modal: true },
          'Reconnect',
          'Open Settings',
        );
        if (choice === 'Reconnect') connection.retry();
        else if (choice === 'Open Settings') void vscode.commands.executeCommand('ignition.openSettings');
        return;
      }

      const activity = hub.serverActivitySummary();
      const details: string[] = [];
      if (activity.connectionStatus !== 'ready') {
        details.push('Full server activity could not be confirmed because the connection is not ready.');
      } else {
        if (activity.activeSessions > 0) details.push(`${activity.activeSessions} active session(s)/subagent(s)`);
        if (activity.pendingRequests > 0) details.push(`${activity.pendingRequests} pending permission/question request(s)`);
        if (activity.queuedMessages > 0) details.push(`${activity.queuedMessages} queued/steering message(s)`);
        if (activity.imminentSchedules > 0) details.push(`${activity.imminentSchedules} scheduled prompt(s) due within 5 minutes`);
        if (activity.recovering > 0) details.push(`${activity.recovering} chat(s) waiting to recover from provider congestion, which a restart ends`);
      }
      const warning = [
        `Restart the OpenCode server (PID ${ownership.info.pid})?`,
        'Restarting may interrupt work across ALL clients connected to this server, not only the current chat. Active turns, native inbox items, and running subagents may not survive a restart; persisted conversation history, bookmarks, and scheduled-prompt records are preserved.',
        details.length ? `Current window state: ${details.join(', ')}.` : 'No active work is reported in this window.',
      ].join('\n\n');

      const confirmed = await vscode.window.showWarningMessage(warning, { modal: true }, 'Restart Server');
      if (confirmed !== 'Restart Server') return;

      try {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Ignition: Restarting OpenCode Server...', cancellable: true },
          async (_progress, token) => {
            const controller = new AbortController();
            const sub = token.onCancellationRequested(() => controller.abort());
            try {
              await connection.restartManaged(controller.signal);
            } finally {
              sub.dispose();
            }
          },
        );
        void vscode.window.showInformationMessage('Ignition: OpenCode server restarted. Chats reconnect on their own.');
      } catch (error) {
        void vscode.window.showErrorMessage(`Ignition: Could not restart OpenCode server: ${errorText(error)}`);
      }
    }),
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
      if (['chatWidth', 'density', 'codeWrapDefault'].some((key) => event.affectsConfiguration(`ignition.${key}`))) {
        for (const webview of sinks.values()) void webview.postMessage({ type: 'prefs', prefs: preferences() });
      }
    }),
    { dispose: () => { scheduler.dispose(); connection.dispose(); hub.dispose(); void stopApprovalCapture?.(); void stopStepCapture?.(); } },
  );

  void vscode.commands.executeCommand('setContext', 'ignition.sideChat', !!context.workspaceState.get(SIDE_CHAT));

  if (root) {
    // Asked before the first pass, which marks what is already too late.
    if (view.visible || scheduler.needsConnection()) wake();
    scheduler.start();
  } else if (several) setStatus('chooseFolder');
}

export function deactivate(): Promise<void> {
  lastEditor = undefined;
  const stopped = Promise.all([
    stopApprovalCapture?.() ?? Promise.resolve(),
    stopStepCapture?.() ?? Promise.resolve(),
  ]).then(() => undefined);
  stopApprovalCapture = undefined;
  stopStepCapture = undefined;
  return stopped;
}
