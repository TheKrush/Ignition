// The chat list: attention, pins, user folders and archived chats, over a native tree view.
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import * as organize from './core/organize';
import { isActive } from './core/schedule';
import { errorText, type Hub, type SessionSummary } from './host/hub';
import { plain } from './host/ui';

const STORE = 'organization';
const DRAG = 'application/vnd.code.tree.ignition.sessions';

export type Node =
  | { type: 'group'; group: organize.Group<SessionSummary> }
  | { type: 'chat'; row: SessionSummary; groupID: string }
  | { type: 'empty'; groupID: string; text: string }
  | { type: 'more' }
  | { type: 'error' };

function ageOf(updated: number): string {
  const minutes = Math.max(0, Math.round((Date.now() - updated) / 60_000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (60 * 24))}d`;
}

export class Sidebar implements vscode.TreeDataProvider<Node>, vscode.TreeDragAndDropController<Node> {
  readonly dragMimeTypes = [DRAG];
  readonly dropMimeTypes = [DRAG];
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private org: organize.Organization;

  constructor(
    private readonly hub: Hub,
    private readonly memory: vscode.Memento,
    private readonly log: (message: string) => void,
  ) {
    this.org = organize.readOrganization(memory.get(STORE));
  }

  refresh(): void {
    this.changed.fire();
  }

  private save(next: organize.Organization): void {
    if (next === this.org) return;
    this.org = next;
    void this.memory.update(STORE, next);
    this.refresh();
  }

  private async list(): Promise<{ rows: SessionSummary[]; more: boolean }> {
    const listed = await this.hub.sessions([...this.org.pinned, ...Object.keys(this.org.folderOf)]);
    // A chat deleted elsewhere is forgotten, so it does not crowd out ones that still exist.
    if (listed.gone.length) {
      this.org = listed.gone.reduce(organize.forget, this.org);
      void this.memory.update(STORE, this.org);
    }
    return listed;
  }

  async getChildren(element?: Node): Promise<Node[]> {
    if (element) return element.type === 'group' ? this.rows(element.group) : [];
    try {
      const { rows, more } = await this.list();
      const groups = organize.groupChats(this.org, rows);
      const tail: Node[] = more ? [{ type: 'more' }] : [];
      return [...groups.map((group): Node => ({ type: 'group', group })), ...tail];
    } catch (error) {
      this.log(`could not list chats: ${errorText(error)}`);
      // An empty list would read as "no chats", so the failure is a row of its own.
      return [{ type: 'error' }];
    }
  }

  private rows(group: organize.Group<SessionSummary>): Node[] {
    if (!group.rows.length) {
      const text =
        group.kind === 'pinned' ? 'Drag a chat here to pin' : group.kind === 'archived' ? 'No archived chats' : 'Empty. Drag chats here';
      return [{ type: 'empty', groupID: group.id, text }];
    }
    return group.rows.map((row) => ({ type: 'chat', row, groupID: group.id }));
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.type === 'error' || node.type === 'more') {
      const retry = node.type === 'error';
      const item = new vscode.TreeItem(retry ? 'Could not load chats' : 'Load older chats...');
      if (retry) item.description = 'click to retry';
      item.iconPath = new vscode.ThemeIcon(retry ? 'warning' : 'history');
      item.command = { command: retry ? 'ignition.refresh' : 'ignition.loadOlderChats', title: 'Load' };
      return item;
    }
    if (node.type === 'empty') {
      const item = new vscode.TreeItem('');
      item.description = node.text;
      return item;
    }
    if (node.type === 'group') {
      const { group } = node;
      const collapsed = group.kind === 'archived';
      const item = new vscode.TreeItem(
        group.name,
        collapsed ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded,
      );
      // A stable id is what lets VS Code remember which groups are open.
      item.id = `group:${group.id}`;
      item.contextValue = group.kind === 'folder' ? 'ignition.folder' : 'ignition.group';
      if (group.kind === 'folder') item.iconPath = new vscode.ThemeIcon('folder');
      return item;
    }
    const { row } = node;
    const item = new vscode.TreeItem(row.title);
    // A waiting chat appears twice, and each row needs its own id.
    item.id = node.groupID === 'attention' ? `attention:${row.id}` : row.id;
    const pinned = this.org.pinned.includes(row.id);
    item.contextValue = row.archived ? 'ignition.chat.archived' : `ignition.chat${pinned ? '.pinned' : ''}${row.recovery ? '.recovery' : ''}`;
    const state = row.waiting ? 'needs your answer' : row.recovery === 'active' ? 'recovering' : row.busy ? 'running' : ageOf(row.updated);
    const scheduled = this.hub.scheduler?.forSession(row.id).filter(isActive) ?? [];
    const trouble = scheduled.some((entry) => entry.status === 'failed' || entry.status === 'missed');
    const note = trouble ? 'scheduled prompt not sent' : scheduled.length ? `${scheduled.length} scheduled` : '';
    item.description = note ? `${state} · ${note}` : state;
    item.tooltip = `${row.title}\n${new Date(row.updated).toLocaleString()}${row.recovery ? '\nCongestion recovery is on. Right-click to turn it off.' : ''}`;
    item.iconPath = row.waiting
      ? new vscode.ThemeIcon('bell', new vscode.ThemeColor('editorWarning.foreground'))
      : new vscode.ThemeIcon(row.busy || row.recovery === 'active' ? 'loading~spin' : pinned ? 'pinned' : 'comment');
    item.command = { command: 'ignition.openChat', title: 'Open', arguments: [row.id] };
    return item;
  }

  // --- drag and drop ----------------------------------------------------------------

  handleDrag(source: readonly Node[], data: vscode.DataTransfer): void {
    const ids = source.flatMap((node) => (node.type === 'chat' && !node.row.archived ? [node.row.id] : []));
    if (ids.length) data.set(DRAG, new vscode.DataTransferItem(ids));
  }

  handleDrop(target: Node | undefined, data: vscode.DataTransfer): void {
    const ids: unknown = data.get(DRAG)?.value;
    const groupID = target?.type === 'group' ? target.group.id : target && 'groupID' in target ? target.groupID : undefined;
    if (!Array.isArray(ids) || !groupID || groupID === 'attention' || groupID === 'archived') return;
    let next = this.org;
    for (const id of ids as string[]) {
      if (groupID === 'pinned') next = organize.pin(next, id);
      else if (groupID === 'ungrouped') next = organize.ungroup(next, id);
      else next = organize.moveToFolder(next, id, groupID);
    }
    this.save(next);
  }

  // --- commands ---------------------------------------------------------------------

  /** Files a chat that was just created into the folder it was started from. */
  file(sessionID: string, folderID: string): void {
    this.save(organize.moveToFolder(this.org, sessionID, folderID));
  }

  /** Offers old, unorganized chats for archiving. Nothing is deleted, and it can be undone. */
  async archiveOlder(): Promise<void> {
    const age = await vscode.window.showQuickPick(
      [7, 30, 90, 180].map((days) => ({ label: `Not used for ${days} days`, days })),
      { title: 'Archive older chats' },
    );
    if (!age) return;
    let rows: SessionSummary[];
    try {
      rows = await this.hub.allSessions();
    } catch (error) {
      this.log(`could not list chats: ${errorText(error)}`);
      return void vscode.window.showWarningMessage('Ignition: The chats could not all be listed, so nothing was archived.');
    }
    const before = Date.now() - age.days * 86_400_000;
    const found = organize.archivable(this.org, rows, before);
    if (!found.length) return void vscode.window.showInformationMessage('Ignition: No chat matches. Pinned and filed chats are left alone.');
    const chosen = await vscode.window.showQuickPick(
      found.map((row) => ({ label: plain(row.title), description: ageOf(row.updated), id: row.id, picked: true })),
      { title: `Archive these chats? Uncheck any to keep (${found.length})`, canPickMany: true },
    );
    if (!chosen?.length) return;
    // The preview may have been open a while, so each chosen chat is checked again.
    let ids: string[];
    try {
      const still = new Set(organize.archivable(this.org, await this.hub.allSessions(), before).map((row) => row.id));
      ids = chosen.map((entry) => entry.id).filter((id) => still.has(id));
    } catch (error) {
      this.log(`could not recheck chats: ${errorText(error)}`);
      return void vscode.window.showWarningMessage('Ignition: The chats could not be checked again, so nothing was archived.');
    }
    const changed = chosen.map((entry) => entry.id).filter((id) => !ids.includes(id));
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Ignition: Archiving chats', cancellable: true },
      (progress, token) =>
        this.hub.archiveMany(ids, true, (done) => {
          progress.report({ message: `${done} of ${ids.length}`, increment: 100 / ids.length });
          return !token.isCancellationRequested;
        }),
    );
    result.skipped.push(...changed);
    const summary = `Ignition: ${organize.archiveReport('Archived', chosen.length, result)}`;
    if (!result.done.length) return void vscode.window.showWarningMessage(summary);
    // Not awaited: the notification may stay up, and nothing waits on it.
    void vscode.window.showInformationMessage(summary, 'Undo').then(async (answer) => {
      if (!answer) return;
      const undone = await this.hub.archiveMany(result.done, false);
      if (undone.done.length < result.done.length) {
        void vscode.window.showWarningMessage(`Ignition: ${organize.archiveReport('Restored', result.done.length, undone)}`);
      }
    });
  }

  pin(node: Node, pinned: boolean): void {
    if (node.type === 'chat') this.save((pinned ? organize.pin : organize.unpin)(this.org, node.row.id));
  }

  forget(sessionID: string): void {
    this.save(organize.forget(this.org, sessionID));
  }

  private async askName(title: string, value = ''): Promise<string | undefined> {
    return (await vscode.window.showInputBox({ title, value }))?.trim() || undefined;
  }

  async newFolder(): Promise<void> {
    const name = await this.askName('New folder');
    if (name) this.save(organize.createFolder(this.org, randomUUID(), name));
  }

  async renameFolder(node: Node): Promise<void> {
    if (node.type !== 'group') return;
    const name = await this.askName('Rename folder', node.group.name);
    if (name) this.save(organize.renameFolder(this.org, node.group.id, name));
  }

  async deleteFolder(node: Node): Promise<void> {
    if (node.type !== 'group') return;
    const count = Object.values(this.org.folderOf).filter((id) => id === node.group.id).length;
    const answer = await vscode.window.showWarningMessage(
      `Delete folder "${node.group.name}"? No OpenCode conversations are deleted: ${count} ${count === 1 ? 'chat moves' : 'chats move'} to Ungrouped.`,
      { modal: true },
      'Delete Folder',
    );
    if (answer) this.save(organize.deleteFolder(this.org, node.group.id));
  }

  moveFolder(node: Node, delta: -1 | 1): void {
    if (node.type === 'group') this.save(organize.moveFolder(this.org, node.group.id, delta));
  }

  async moveChat(node: Node): Promise<void> {
    if (node.type !== 'chat') return;
    const current = this.org.folderOf[node.row.id];
    const choice = await vscode.window.showQuickPick(
      [
        { label: 'Ungrouped (no folder)', id: '', description: current ? '' : 'current' },
        ...this.org.folders.map(({ id, name }) => ({ label: name, id, description: id === current ? 'current' : '' })),
        { label: '$(add) New folder...', id: undefined, description: '' },
      ],
      { title: `Move "${node.row.title}"` },
    );
    if (!choice) return;
    if (choice.id === '') return this.save(organize.ungroup(this.org, node.row.id));
    if (choice.id) return this.save(organize.moveToFolder(this.org, node.row.id, choice.id));
    const name = await this.askName('New folder');
    if (!name) return;
    const id = randomUUID();
    this.save(organize.moveToFolder(organize.createFolder(this.org, id, name), node.row.id, id));
  }

  /** Searches titles on the server, archived chats included. */
  async search(open: (sessionID: string) => unknown): Promise<void> {
    const picker = vscode.window.createQuickPick<vscode.QuickPickItem & { id: string }>();
    picker.title = 'Search Chats';
    picker.placeholder = 'Type part of a chat title';
    let latest = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async (query: string) => {
      const asked = ++latest;
      picker.busy = true;
      try {
        const rows = await this.hub.searchSessions(query);
        if (asked !== latest) return;
        picker.items = rows.map((row) => ({
          id: row.id,
          label: plain(row.title),
          description: row.archived ? 'archived' : ageOf(row.updated),
          // The server did the matching; the picker must not filter its answer again.
          alwaysShow: true,
        }));
      } catch (error) {
        this.log(`could not search chats: ${errorText(error)}`);
        if (asked === latest) picker.items = [];
        picker.placeholder = 'Search failed. See Ignition: Show Log';
      }
      if (asked === latest) picker.busy = false;
    };
    picker.onDidChangeValue((value) => {
      clearTimeout(timer);
      timer = setTimeout(() => void run(value), 200);
    });
    picker.onDidAccept(() => {
      const chosen = picker.selectedItems[0];
      picker.hide();
      if (chosen) void open(chosen.id);
    });
    picker.onDidHide(() => {
      latest++;
      clearTimeout(timer);
      picker.dispose();
    });
    picker.show();
    await run('');
  }
}
