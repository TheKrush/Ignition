// The "Ignition Settings" tab: one per window. The page renders only; this file checks what it
// asks for and does the VS Code side of it.
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { safeErrorText } from './core/errors';
import {
  parseSettingsRequest,
  PREFS,
  type PrefKey,
  type PrefsData,
  type SectionData,
  type SectionID,
  type SectionResult,
  type SettingsMessage,
  type SettingsRequest,
} from './core/settings-protocol';
import { findOpenCode } from './host/binary';
import { mayHaveArrived } from './host/deadline';
import { chatHtml } from './host/html';
import { Disconnected, Management, type ManagementHost } from './host/management';

const PANEL = 'ignition.settings';

let current: vscode.WebviewPanel | undefined;

const configuration = () => vscode.workspace.getConfiguration('ignition');
const executable = () => configuration().get<string>('opencodePath', '');

function preferences(): PrefsData {
  const config = configuration();
  const keys = Object.keys(PREFS) as PrefKey[];
  const value = (key: PrefKey): string => {
    const set = key === 'notifications' ? (config.get<boolean>(key) === false ? 'off' : 'on') : config.get<string>(key);
    const allowed: readonly string[] = PREFS[key];
    return set && allowed.includes(set) ? set : allowed[0];
  };
  return {
    values: Object.fromEntries(keys.map((key) => [key, value(key)])) as Record<PrefKey, string>,
    opencodePath: executable(),
    overridden: keys.filter((key) => config.inspect(key)?.workspaceValue !== undefined),
  };
}

/** `deps` is the window's hub. */
export function openSettings(context: vscode.ExtensionContext, deps: ManagementHost): void {
  if (current) return current.reveal();

  const out = vscode.Uri.joinPath(context.extensionUri, 'out');
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  const panel = vscode.window.createWebviewPanel(PANEL, 'Ignition Settings', vscode.ViewColumn.Active, {
    enableScripts: true,
    localResourceRoots: [out, media],
  });
  current = panel;
  panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'assets', 'icon.png');

  const management = new Management(deps);
  const ignition = String(context.extension.packageJSON.version);
  const terminals = new Set<vscode.Terminal>();
  const latest = new Map<SectionID, number>();

  const post = (message: SettingsMessage): void => {
    if (current === panel) void panel.webview.postMessage(message);
  };

  const header = async (forceUpdateCheck = false): Promise<void> => {
    const { version, compatibility } = await management.overview(ignition, {
      forceUpdateCheck,
      opencodePath: executable(),
    });
    post({ type: 'header', workspace: vscode.workspace.name, version, tone: compatibility.tone });
  };

  const read = (section: SectionID): Promise<SectionData[SectionID]> | SectionData[SectionID] => {
    switch (section) {
      case 'overview':
        return management.overview(ignition, { opencodePath: executable() });
      case 'appearance':
      case 'input':
        return preferences();
      case 'providers':
        return management.providers();
      case 'models':
        return management.models();
      case 'agents':
        return management.agents();
      case 'permissions':
        return management.permissions();
      case 'mcp':
        return management.mcp();
      case 'config':
        return management.configFiles();
    }
  };

  const load = async (section: SectionID): Promise<void> => {
    const sequence = (latest.get(section) ?? 0) + 1;
    latest.set(section, sequence);
    let result: SectionResult;
    try {
      result = { status: 'ready', data: await read(section) };
    } catch (error) {
      if (error instanceof Disconnected) {
        const message = deps.directory ? deps.connection.message : 'Open a folder to see what OpenCode has for it.';
        result = { status: 'disconnected', message: message && safeErrorText(message) };
      } else {
        deps.ui.log(`settings could not read ${section}: ${safeErrorText(error)}`);
        result = { status: 'error', message: safeErrorText(error) };
      }
    }
    // A read that a newer one has overtaken is dropped.
    if (latest.get(section) === sequence) post({ type: 'section', section, result });
  };

  /** A visible terminal running the OpenCode executable itself: no shell, no typed-in text. */
  const terminal = (name: string, args: string[]): void => {
    const opened = vscode.window.createTerminal({
      name,
      shellPath: findOpenCode(executable()),
      shellArgs: args,
      cwd: deps.directory,
      isTransient: true,
    });
    terminals.add(opened);
    opened.show();
  };

  const run = async (request: Exclude<SettingsRequest, { type: 'ready' | 'load' }>): Promise<string | undefined> => {
    switch (request.type) {
      case 'terminal':
        return void terminal('OpenCode', []);
      case 'update':
        if (await management.confirmUpdate()) terminal('OpenCode: update', ['upgrade']);
        return;
      case 'reload':
        return (await management.reload()) ? 'OpenCode reloaded its workspace locations.' : undefined;
      case 'reconnect':
      case 'restartServer':
        await vscode.commands.executeCommand('ignition.restartServer');
        return;
      case 'checkUpdates': {
        const data = await management.overview(ignition, { forceUpdateCheck: true, opencodePath: executable() });
        post({ type: 'section', section: 'overview', result: { status: 'ready', data } });
        return data.updateError ? `Could not check for updates: ${data.updateError}` : data.updateSummary;
      }
      case 'showLog':
      case 'copyDiagnostics':
        return void (await vscode.commands.executeCommand(`ignition.${request.type}`));
      case 'vscodeSettings':
        return void (await vscode.commands.executeCommand(
          'workbench.action.openSettings',
          `@ext:${context.extension.id}`,
        ));
      case 'keybindings':
        return void (await vscode.commands.executeCommand(
          'workbench.action.openGlobalKeybindings',
          `@ext:${context.extension.id}`,
        ));
      case 'changePath': {
        // Asked here, so a path never comes from the page.
        const value = await vscode.window.showInputBox({
          title: 'OpenCode executable path',
          prompt: 'Full path to the OpenCode v2 executable. Leave empty to find `opencode` on PATH.',
          value: executable(),
          ignoreFocusOut: true,
          validateInput: (text) => {
            if (!text.trim()) return undefined;
            try {
              findOpenCode(text);
              return undefined;
            } catch (error) {
              return safeErrorText(error);
            }
          },
        });
        if (value === undefined) return;
        await configuration().update('opencodePath', value.trim(), vscode.ConfigurationTarget.Global);
        return 'OpenCode path saved.';
      }
      case 'setPref': {
        // Written where it currently takes effect.
        const workspace = configuration().inspect(request.key)?.workspaceValue !== undefined;
        const target = workspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
        const value = request.key === 'notifications' ? request.value === 'on' : request.value;
        return void (await configuration().update(request.key, value, target));
      }
      case 'signIn':
        return void terminal('OpenCode: sign in', await management.signInArgs(request.id));
      case 'favorite':
        return void management.toggleFavorite(request.key);
      case 'agentModel':
        return (await management.setAgentModel(request.id)) ? 'OpenCode accepted the change to its global configuration.' : undefined;
      case 'revoke':
        return (await management.revoke(request.id)) ? 'Saved permission revoked.' : undefined;
      case 'mcp':
        if (!(await management.setMcp(request.name, request.connect))) return;
        return request.connect ? 'OpenCode accepted the connect request.' : 'MCP server disconnected.';
      case 'openConfig': {
        const path = management.configPath(request.index);
        if (!path) throw new Error('That file is no longer listed. Refresh and try again.');
        return void (await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path)));
      }
    }
  };

  const handle = async (request: SettingsRequest): Promise<void> => {
    if (request.type === 'ready') return header();
    if (request.type === 'load') return load(request.section);
    try {
      const text = await run(request);
      post({ type: 'done', notice: text ? { tone: 'info', text } : undefined });
    } catch (error) {
      deps.ui.log(`settings could not ${request.type}: ${safeErrorText(error)}`);
      const unknown = mayHaveArrived(error) ? ' The change may or may not have been applied.' : '';
      post({ type: 'done', notice: { tone: 'error', text: `${safeErrorText(error)}${unknown}` } });
    }
  };

  /** The page reads its section again. */
  const changed = (): void => {
    void header();
    post({ type: 'changed' });
  };

  let client = deps.client;
  let status = deps.connection.status;
  const stop = deps.onDidChangeSessions(() => {
    // Fires for chat activity too; only a change of connection matters here.
    if (deps.client === client && deps.connection.status === status) return;
    client = deps.client;
    status = deps.connection.status;
    changed();
  });

  const subscriptions = [
    panel.webview.onDidReceiveMessage((raw: unknown) => {
      const request = parseSettingsRequest(raw);
      if (request) void handle(request);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('ignition')) post({ type: 'changed' });
    }),
    // A finished sign-in or update changes what there is to show.
    vscode.window.onDidCloseTerminal((closed) => {
      if (terminals.delete(closed)) changed();
    }),
  ];
  panel.onDidDispose(() => {
    current = undefined;
    stop();
    subscriptions.forEach((subscription) => subscription.dispose());
  });

  panel.webview.html = chatHtml({
    cspSource: panel.webview.cspSource,
    nonce: randomBytes(16).toString('base64url'),
    scriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(out, 'settings.js')).toString(),
    styleUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'settings.css')).toString(),
  });
}
