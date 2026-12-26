// Dedicated read-only "Session Changes" editor panel, one per sessionID.
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { parseChangesRequest, type ChangesMessage, type ChangesSnapshot } from './core/changes-protocol';
import { safeErrorText } from './core/errors';
import { chatHtml } from './host/html';
import { within } from './host/deadline';
import type { Hub } from './host/hub';
import { changesSnapshot, readInsights, type DiffRange } from './host/insights';
import type { Ui } from './host/ui';

const PANEL = 'ignition.changes';

export function changesPanelTitle(sessionID: string, title?: string): string {
  const clean = title?.trim();
  return clean ? `Changes · ${clean}` : `Changes · ${sessionID.slice(0, 8)}`;
}

export class ChangesReviewManager implements vscode.Disposable {
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private readonly snapshots = new Map<string, ChangesSnapshot>();
  /** What the chat last covered, to read the same again when no tab shows that chat any more. */
  private readonly ranges = new Map<string, DiffRange>();
  private readonly refreshers = new Map<string, () => Promise<void>>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly hub: Hub,
    private readonly ui: Ui,
  ) {}

  open(snapshot: ChangesSnapshot, range: DiffRange, refresh: () => Promise<void>): void {
    const { sessionID } = snapshot;
    if (!sessionID) return;
    this.snapshots.set(sessionID, snapshot);
    this.ranges.set(sessionID, range);
    this.refreshers.set(sessionID, refresh);

    const existing = this.panels.get(sessionID);
    if (existing) {
      existing.title = changesPanelTitle(sessionID, snapshot.title);
      this.post(existing, { type: 'state', state: snapshot });
      existing.reveal();
      return;
    }

    const out = vscode.Uri.joinPath(this.context.extensionUri, 'out');
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const panel = vscode.window.createWebviewPanel(
      PANEL,
      changesPanelTitle(sessionID, snapshot.title),
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        localResourceRoots: [out, media],
      },
    );
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'assets', 'icon.png');
    this.panels.set(sessionID, panel);

    panel.webview.html = chatHtml({
      cspSource: panel.webview.cspSource,
      nonce: randomBytes(16).toString('base64'),
      scriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(out, 'changes.js')).toString(),
      styleUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'changes.css')).toString(),
    });

    const listener = panel.webview.onDidReceiveMessage((raw) => {
      const msg = parseChangesRequest(raw);
      if (!msg) return;
      if (msg.type === 'ready') {
        const latest = this.snapshots.get(sessionID) ?? snapshot;
        this.post(panel, { type: 'state', state: latest });
        return;
      }
      if (msg.type === 'refresh') {
        void this.refreshSession(sessionID);
        return;
      }
      if (msg.type === 'openPatch') {
        const latest = this.snapshots.get(sessionID);
        const entry = latest?.files.find((f) => f.file === msg.file);
        if (entry) {
          void this.ui.showDocument(`${entry.file}.diff`, entry.patch || 'OpenCode recorded no patch for this file.');
        }
      }
    });

    panel.onDidDispose(() => {
      listener.dispose();
      if (this.panels.get(sessionID) === panel) {
        this.panels.delete(sessionID);
        this.snapshots.delete(sessionID);
        this.ranges.delete(sessionID);
        this.refreshers.delete(sessionID);
      }
    });
  }

  update(snapshot: ChangesSnapshot, range?: DiffRange): void {
    const { sessionID } = snapshot;
    if (!sessionID) return;
    const panel = this.panels.get(sessionID);
    if (!panel) return;
    this.snapshots.set(sessionID, snapshot);
    if (range) this.ranges.set(sessionID, range);
    panel.title = changesPanelTitle(sessionID, snapshot.title);
    this.post(panel, { type: 'state', state: snapshot });
  }

  private async refreshSession(sessionID: string): Promise<void> {
    const panel = this.panels.get(sessionID);
    if (!panel) return;
    const prev = this.snapshots.get(sessionID);
    if (prev) {
      const loading: ChangesSnapshot = { ...prev, loading: true, error: undefined };
      this.snapshots.set(sessionID, loading);
      this.post(panel, { type: 'state', state: loading });
    }

    const refresh = this.refreshers.get(sessionID);
    if (refresh) {
      try {
        await refresh();
      } catch (error) {
        this.applyError(sessionID, safeErrorText(error));
        return;
      }
    }

    // If the originating Chat switched to another session, refresh() was a no-op; query OpenCode directly if connected.
    const current = this.snapshots.get(sessionID);
    if (current?.loading) {
      if (!this.hub.client) {
        this.applyError(sessionID, 'Disconnected from OpenCode.');
        return;
      }
      try {
        const { location } = await this.hub.client.session.get({ sessionID }, within());
        if (!this.hub.owns(location?.directory)) {
          this.applyError(sessionID, 'This chat is in another folder now. Open that folder to see its changes.');
          return;
        }
        // The chat may have gone on since it was last shown, so this never claims to be the whole session.
        const range = this.ranges.get(sessionID);
        const insights = await readInsights(this.hub.client, sessionID, undefined, range?.from ? { ...range, partial: true } : undefined);
        this.update(changesSnapshot({ id: sessionID, title: current.title }, insights));
      } catch (error) {
        this.applyError(sessionID, safeErrorText(error));
      }
    }
  }

  private applyError(sessionID: string, error: string): void {
    const prev = this.snapshots.get(sessionID);
    if (!prev) return;
    this.update({
      ...prev,
      loading: false,
      unavailable: true,
      error,
    });
  }

  private post(panel: vscode.WebviewPanel, message: ChangesMessage): void {
    void panel.webview.postMessage(message);
  }

  dispose(): void {
    for (const panel of this.panels.values()) panel.dispose();
    this.panels.clear();
    this.snapshots.clear();
    this.ranges.clear();
    this.refreshers.clear();
  }
}
