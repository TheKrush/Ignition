// Updating OpenCode, for the whole window: the upgrade runs where the user can see it, and what came of
// it is read from the versions afterwards. Nothing here stops or starts a server; "Restart OpenCode
// Server" does that, and asks first.
import * as vscode from 'vscode';
import type { UpdateRun } from './core/compatibility';
import type { OverviewData } from './core/settings-protocol';
import { findOpenCode } from './host/binary';
import type { Management, OverviewOptions } from './host/management';

/** What the status bar shows. Everything else is only said on the settings page. */
const SHOWN: Partial<Record<NonNullable<OverviewData['updateState']>, { icon: string; command: string; warn?: boolean }>> = {
  updating: { icon: 'sync~spin', command: 'ignition.openSettings' },
  restart: { icon: 'debug-restart', command: 'ignition.restartServer', warn: true },
  failed: { icon: 'error', command: 'ignition.openSettings', warn: true },
  uncertain: { icon: 'question', command: 'ignition.openSettings', warn: true },
  available: { icon: 'cloud-download', command: 'ignition.openSettings' },
};

export class OpenCodeUpdates implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('ignition.openCodeUpdate', vscode.StatusBarAlignment.Right);
  private readonly listeners = new Set<() => void>();
  private readonly subscriptions: vscode.Disposable[];
  /** The upgrade that runs, or the last one that ended. */
  private execution?: vscode.TaskExecution;
  /** What ended while an upgrade was being started, as that one may be over before it is known by name. */
  private early?: Map<vscode.TaskExecution, number | undefined>;
  private run?: UpdateRun;
  /** The newest release as last asked for by the user, so that connecting asks the registry nothing. */
  private latest?: string;
  private reads = 0;
  private disposed = false;

  constructor(
    private readonly management: Management,
    private readonly ignition: string,
    private readonly executable: () => string,
    private readonly directory: () => string | undefined,
    private readonly probes: Pick<OverviewOptions, 'readInstalled' | 'readLatest' | 'isLocalServer'> = {},
  ) {
    this.item.name = 'OpenCode update';
    this.subscriptions = [
      vscode.tasks.onDidEndTaskProcess(({ execution, exitCode }) => this.ended(execution, exitCode)),
      // The only word of a task whose process never started. Either event can come first.
      vscode.tasks.onDidEndTask(({ execution }) => this.ended(execution)),
    ];
  }

  private ended(execution: vscode.TaskExecution, exit?: number): void {
    if (this.early) this.early.set(execution, exit ?? this.early.get(execution));
    if (!this.run || !this.execution || execution !== this.execution) return;
    if (this.run.phase === 'ended' && (exit === undefined || this.run.exit !== undefined)) return;
    this.run = { phase: 'ended', ...(exit !== undefined ? { exit } : {}), ...(this.run.before ? { before: this.run.before } : {}) };
    this.changed();
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Versions and what they mean. `quiet`: without asking the release registry. */
  async read({ force = false, quiet = false } = {}): Promise<OverviewData> {
    const read = ++this.reads;
    // Asking for the versions anew puts an old outcome aside.
    if (force && this.run?.phase === 'ended') this.run = undefined;
    const data = await this.management.overview(this.ignition, {
      ...this.probes,
      ...(quiet ? { readLatest: async () => (this.latest ? { version: this.latest } : {}) } : {}),
      forceUpdateCheck: force,
      opencodePath: this.executable(),
      run: () => this.run,
    });
    if (!quiet && data.latestVersion) this.latest = data.latestVersion;
    if (read === this.reads && !this.disposed) this.show(data);
    return data;
  }

  /** Asks, then runs the upgrade as a task of its own: no shell, and its output stays after it ends. */
  async start(): Promise<void> {
    if (this.run?.phase === 'updating') throw new Error('OpenCode is already being updated in a terminal.');
    if (!(await this.management.confirmUpdate())) return;
    const command = findOpenCode(this.executable());
    const before = (await this.read({ quiet: true })).installedVersion;
    if ((this.run as UpdateRun | undefined)?.phase === 'updating') return;
    const directory = this.directory();
    const task = new vscode.Task(
      { type: 'process' },
      vscode.TaskScope.Workspace,
      'OpenCode update',
      'Ignition',
      new vscode.ProcessExecution(command, ['upgrade'], directory ? { cwd: directory } : {}),
    );
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, showReuseMessage: false };
    this.run = { phase: 'updating', ...(before ? { before } : {}) };
    const early = (this.early = new Map());
    try {
      this.execution = undefined;
      this.execution = await vscode.tasks.executeTask(task);
    } catch (error) {
      this.run = undefined;
      throw error;
    } finally {
      this.early = undefined;
      this.changed();
    }
    if (early.has(this.execution)) this.ended(this.execution, early.get(this.execution));
  }

  private changed(): void {
    if (this.disposed) return;
    void this.read({ quiet: true }).catch(() => undefined);
    for (const listener of this.listeners) listener();
  }

  private show(data: OverviewData): void {
    const shown = data.updateState && SHOWN[data.updateState];
    if (!shown) return this.item.hide();
    this.item.text = `$(${shown.icon}) OpenCode: ${data.updateLabel}`;
    this.item.tooltip = [data.updateSummary, data.updateState === 'restart' && 'Select to restart. You are asked first.'].filter(Boolean).join('\n');
    this.item.backgroundColor = shown.warn ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    this.item.command = shown.command;
    this.item.show();
  }

  dispose(): void {
    this.disposed = true;
    this.subscriptions.forEach((subscription) => subscription.dispose());
    this.item.dispose();
    this.listeners.clear();
  }
}
