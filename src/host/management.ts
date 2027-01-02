// Reads and changes behind the settings page. Everything returned is a display object built field
// by field: OpenCode's provider, model, agent, skill, integration and config objects can carry
// headers, environment values, file contents and account labels, so none is passed on whole.
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { Service } from '@opencode/client/service';
import { assessCompatibility, assessUpdateStatus, TESTED_OPENCODE, type Compatibility, type UpdateRun } from '../core/compatibility';
import { findOpenCode } from './binary';
import { safeErrorText } from '../core/errors';
import { modelKey } from '../core/models';
import type {
  AgentsData,
  ConfigRow,
  McpRow,
  ModelRow,
  OverviewData,
  PermissionRow,
  ProviderRow,
} from '../core/settings-protocol';
import type { Client } from './connection';
import { PROMPT_TIMEOUT_MS, within } from './deadline';
import { Hub, KEY } from './hub';
import { isInside } from './paths';
import type { Ui } from './ui';
import { plain } from './ui';

/** What is needed from the hub. */
export type ManagementHost = Pick<
  Hub,
  | 'client'
  | 'directory'
  | 'connection'
  | 'permissions'
  | 'forms'
  | 'location'
  | 'savedPermissions'
  | 'removeSavedPermission'
  | 'onDidChangeSessions'
> & { ui: Pick<Ui, 'confirm' | 'get' | 'set' | 'log' | 'pick'> };

export class Disconnected extends Error {
  constructor() {
    super('OpenCode is not connected.');
  }
}

const short = (value: unknown, max = 500): string => (typeof value === 'string' ? value.slice(0, max) : '');
const unique = (values: string[]): string[] => [...new Set(values)];
/** A name on one line, so it cannot lay out a confirmation or a row. */
const oneLine = (value: unknown): string => short(value).replace(/\s+/g, ' ').trim();
const byName = <T extends { name: string }>(a: T, b: T): number => a.name.localeCompare(b.name);

const execFileAsync = promisify(execFile);
const RELEASE_TTL_MS = 6 * 3600_000;
/** Kept briefly, so that coming back online shows without asking the registry on every look. */
const RELEASE_ERROR_TTL_MS = 60_000;
type Release = { version?: string; error?: string };

async function readInstalledCliVersion(opencodePath = ''): Promise<string | undefined> {
  try {
    const cmd = findOpenCode(opencodePath);
    const { stdout } = await execFileAsync(cmd, ['--version'], { timeout: 4000 });
    return /\bv?(\d+\.\d+\.\d+[\w.+-]*)/.exec(stdout)?.[1];
  } catch {
    return undefined;
  }
}

/** Asks the public npm registry for the newest release. Sends nothing but the request, and asks once however many are waiting. */
export function releaseReader(ask: typeof fetch = fetch, now: () => number = Date.now): (force?: boolean) => Promise<Release> {
  let known: (Release & { until: number }) | undefined;
  let asking: Promise<Release> | undefined;
  const read = async (): Promise<Release> => {
    let release: Release;
    try {
      const response = await ask('https://registry.npmjs.org/@opencode/cli/latest', {
        signal: AbortSignal.timeout(5000),
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { version } = (await response.json()) as { version?: unknown };
      // Shown to the user, so only something that reads as a version is taken.
      const valid = typeof version === 'string' && /^\d+\.\d+\.\d+[\w.+-]{0,40}$/.test(version);
      release = valid ? { version } : { error: 'The release registry did not name a version.' };
    } catch {
      release = { error: 'Offline or release registry unavailable.' };
    }
    known = { ...release, until: now() + (release.error ? RELEASE_ERROR_TTL_MS : RELEASE_TTL_MS) };
    return release;
  };
  return async (force = false) => {
    if (!force && known && now() < known.until) return { version: known.version, error: known.error };
    asking ??= read().finally(() => (asking = undefined));
    return asking;
  };
}

const readLatestRelease = releaseReader();

async function discoverIsLocalServer(): Promise<boolean> {
  try {
    const ep = await Service.discover();
    if (!ep?.url) return false;
    const host = new URL(ep.url).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export interface OverviewOptions {
  forceUpdateCheck?: boolean;
  opencodePath?: string;
  /** The upgrade this window started, asked for once the versions are read. */
  run?: () => UpdateRun | undefined;
  readInstalled?: () => Promise<string | undefined>;
  readLatest?: (force?: boolean) => Promise<{ version?: string; error?: string }>;
  isLocalServer?: () => Promise<boolean>;
}

export class Management {
  /** The model keys last listed: the only ones that can be made favorites. */
  private modelKeys = new Set<string>();
  /** The files last listed, so the page can ask for one by position and never by path. */
  private configPaths: (string | undefined)[] = [];

  constructor(private readonly host: ManagementHost) {}

  private client(): Client {
    if (!this.host.client) throw new Disconnected();
    return this.host.client;
  }

  /** The version OpenCode is running, and what Ignition knows about it. */
  async running(ignition: string): Promise<{ version?: string; message?: string; compatibility: Compatibility }> {
    let message = this.host.connection.message && safeErrorText(this.host.connection.message);
    let version: string | undefined;
    if (this.host.client) {
      try {
        version = (await this.host.client.server.info(within())).version;
      } catch (error) {
        message = safeErrorText(error);
      }
    } else {
      // A version the connection refused is still worth naming.
      version = /OpenCode (\d[\w.-]*) is not supported/.exec(message ?? '')?.[1];
    }
    return { version, message, compatibility: assessCompatibility(version, ignition) };
  }

  async overview(ignition: string, options: OverviewOptions = {}): Promise<OverviewData> {
    const { status } = this.host.connection;
    const { version, message, compatibility } = await this.running(ignition);
    const [installedVersion, release, isLocalServer] = await Promise.all([
      (options.readInstalled ?? (() => readInstalledCliVersion(options.opencodePath)))().catch(() => undefined),
      (options.readLatest ?? readLatestRelease)(options.forceUpdateCheck),
      (options.isLocalServer ?? discoverIsLocalServer)().catch(() => false),
    ]);
    const { version: latestVersion, error: updateError } = release;
    const update = assessUpdateStatus({
      running: version,
      installed: installedVersion,
      latest: latestVersion,
      isLocalServer,
      run: options.run?.(),
    });
    return {
      version,
      installedVersion,
      latestVersion,
      isLocalServer,
      updateState: update.state,
      updateLabel: update.label,
      updateSummary: update.summary,
      updateTone: update.tone,
      restartRequired: update.restartRequired,
      updateAvailable: update.updateAvailable,
      ...(updateError ? { updateError } : {}),
      ignition,
      tested: TESTED_OPENCODE,
      compatibility,
      connection: status,
      message,
    };
  }

  // --- providers ----------------------------------------------------------------------

  async providers(): Promise<ProviderRow[]> {
    const response = await this.client().integration.list(this.host.location(), within());
    return response.data
      .map((integration) => ({
        id: integration.id,
        name: integration.name || integration.id,
        connected: integration.connections.length > 0,
        needsAuth:
          integration.experimental?.status?.status === 'needs_auth' ||
          integration.connections.some((connection) => connection.status?.status === 'needs_auth'),
        // An environment variable is set outside OpenCode, so there is nothing to sign in to.
        canSignIn: integration.methods.some((method) => method.type !== 'env'),
        methods: unique(integration.methods.map((method) => method.type)),
      }))
      .sort((a, b) => Number(b.connected) - Number(a.connected) || byName(a, b));
  }

  /** Arguments for the OpenCode sign-in terminal, only for an integration OpenCode lists now. */
  async signInArgs(id: string): Promise<string[]> {
    const row = (await this.providers()).find((candidate) => candidate.id === id);
    // Passed as one argument with no shell; a leading dash would still be read as an option.
    if (!row?.canSignIn || /^-|[\u0000-\u001f]/.test(id)) {
      throw new Error('OpenCode does not offer a terminal sign-in for that provider.');
    }
    return ['auth', 'login', id];
  }

  // --- models -------------------------------------------------------------------------

  private favorites(): string[] {
    return this.host.ui.get<string[]>(KEY.favorites) ?? [];
  }

  async models(): Promise<ModelRow[]> {
    const client = this.client();
    const [models, fallback] = await Promise.all([
      client.model.list(this.host.location(), within()),
      client.model.default(this.host.location(), within()),
    ]);
    const starred = new Set(this.favorites());
    const defaultKey = fallback.data ? modelKey(fallback.data) : undefined;
    const rows: ModelRow[] = models.data.map((model) => ({
      key: modelKey(model),
      providerID: model.providerID,
      id: model.id,
      modelID: model.modelID,
      name: model.name,
      variants: model.variants.map((variant) => variant.id),
      available: model.enabled,
      deprecated: model.status === 'deprecated',
      favorite: starred.has(modelKey(model)),
      isDefault: modelKey(model) === defaultKey,
    }));
    this.modelKeys = new Set(rows.map((row) => row.key));
    // OpenCode lists only what it can use, so a favorite it has dropped would otherwise vanish.
    for (const key of starred) {
      if (this.modelKeys.has(key)) continue;
      const [providerID, ...id] = key.split('/');
      rows.push({
        key,
        providerID,
        id: id.join('/'),
        modelID: '',
        name: key,
        variants: [],
        available: false,
        deprecated: false,
        favorite: true,
        isDefault: false,
      });
    }
    return rows.sort(
      (a, b) => Number(b.favorite) - Number(a.favorite) || a.providerID.localeCompare(b.providerID) || byName(a, b),
    );
  }

  toggleFavorite(key: string): void {
    const starred = new Set(this.favorites());
    if (!starred.delete(key)) {
      if (!this.modelKeys.has(key)) return;
      starred.add(key);
    }
    this.host.ui.set(KEY.favorites, [...starred]);
  }

  // --- agents, commands, skills -------------------------------------------------------

  async agents(): Promise<AgentsData> {
    const client = this.client();
    const [agents, commands, skills] = await Promise.all([
      client.agent.list(this.host.location(), within()),
      client.command.list(this.host.location(), within()),
      client.skill.list(this.host.location(), within()),
    ]);
    const named = (entry: { name: string; description?: string }) => ({
      name: entry.name,
      description: short(entry.description),
    });
    return {
      agents: agents.data
        .filter((agent) => !agent.hidden)
        .map((agent) => ({
          id: agent.id,
          name: oneLine(agent.name || agent.id),
          description: short(agent.description),
          mode: agent.mode,
          model: agent.model
            ? `${modelKey(agent.model)}${agent.model.variant ? `#${agent.model.variant}` : ''}`
            : undefined,
        })),
      commands: commands.data.map(named).sort(byName),
      skills: skills.data.map(named).sort(byName),
    };
  }

  /**
   * Pins a model on an agent, or removes the pin. OpenCode writes its **global** configuration file and
   * reloads; the model is chosen and confirmed here, never taken from the page.
   */
  async setAgentModel(id: string): Promise<boolean> {
    const listed = await this.client().agent.list(this.host.location(), within());
    const agent = listed.data.find((entry) => entry.id === id && !entry.hidden);
    if (!agent) throw new Error('OpenCode no longer lists that agent.');
    const name = oneLine(agent.name || agent.id).slice(0, 100);
    const shownID = oneLine(agent.id).slice(0, 100);
    const rows = (await this.models()).filter((row) => row.available);
    const chosen = await this.host.ui.pick({
      title: `Model for agent ${name} (${shownID})`,
      placeholder: 'Search models',
      items: () => [
        { id: 'inherit', label: 'No pinned model (inherit)' },
        ...rows.map((row) => ({ id: row.key, label: `${row.favorite ? '$(star-full) ' : ''}${plain(row.name)}`, description: plain(row.key) })),
      ],
    });
    const model = chosen === 'inherit' ? null : rows.find((row) => row.key === chosen)?.key;
    if (model === undefined) return false;
    const agentText = `agent "${name}" (id: ${shownID})`;
    const change = model === null ? `remove the model pinned on ${agentText} in` : `pin ${model} on ${agentText} in`;
    const question = `Ask OpenCode to ${change} its global configuration file?\n\nThe global file applies to all projects and every OpenCode client. It is written there even if this agent is defined only by this project. A project configuration that pins this agent still takes precedence.`;
    if (!(await this.host.ui.confirm(question, 'Write'))) return false;
    await this.client().experimental.config.update({ agents: { [agent.id]: { model } } }, within(PROMPT_TIMEOUT_MS));
    return true;
  }

  // --- saved permissions --------------------------------------------------------------

  /** This project's rules only; the hub resolves the project and filters by it. */
  async permissions(): Promise<PermissionRow[]> {
    this.client();
    return this.host.savedPermissions();
  }

  async revoke(id: string): Promise<boolean> {
    const rule = (await this.permissions()).find((candidate) => candidate.id === id);
    if (!rule) throw new Error('That rule is no longer saved for this project.');
    const question =
      `Revoke the saved permission "${short(rule.action, 100)}: ${short(rule.resource, 300)}"?\n\n` +
      'It lets matching requests run without asking in every chat of this project, from any OpenCode client, ' +
      'and it does not expire. After revoking, OpenCode asks again, unless your OpenCode configuration allows it.';
    if (!(await this.host.ui.confirm(question, 'Revoke'))) return false;
    await this.host.removeSavedPermission(rule.id);
    return true;
  }

  // --- MCP ----------------------------------------------------------------------------

  async mcp(): Promise<McpRow[]> {
    const response = await this.client().mcp.list(this.host.location(), within());
    return response.data.map((server) => ({
      name: server.name,
      title: server.title,
      status: server.status.status,
      error: 'error' in server.status ? safeErrorText(server.status.error) : undefined,
    }));
  }

  async setMcp(name: string, connect: boolean): Promise<boolean> {
    if (!(await this.mcp()).some((server) => server.name === name)) {
      throw new Error('OpenCode no longer lists that MCP server.');
    }
    const action = connect ? 'Connect' : 'Disconnect';
    const question = `${action} the MCP server "${short(name, 100)}"?\n\nThis changes OpenCode's shared service, so it affects other OpenCode clients and their chats.`;
    if (!(await this.host.ui.confirm(question, action))) return false;
    const input = { server: name, ...this.host.location() };
    const mcp = this.client().experimental.mcp;
    await (connect ? mcp.connect(input, within(PROMPT_TIMEOUT_MS)) : mcp.disconnect(input, within(PROMPT_TIMEOUT_MS)));
    return true;
  }

  // --- config files -------------------------------------------------------------------

  async configFiles(): Promise<ConfigRow[]> {
    const entries = await this.client().config.get(this.host.location(), within());
    // Only the type and path are read; `info` can hold keys and is never touched.
    const rows: ConfigRow[] = entries.map((entry) => ({
      type: entry.type,
      path: entry.path,
      inWorkspace: !!entry.path && isInside(this.host.directory!, entry.path),
    }));
    this.configPaths = rows.map((row) =>
      row.type === 'document' && row.path && isAbsolute(row.path) ? row.path : undefined,
    );
    return rows;
  }

  /** A file OpenCode reported in the last listing, or undefined. */
  configPath(index: number): string | undefined {
    return this.configPaths[index];
  }

  // --- service ------------------------------------------------------------------------

  async reload(): Promise<boolean> {
    this.client();
    const waiting = this.host.permissions.length + this.host.forms.length;
    if (waiting) {
      throw new Error(`Answer the ${waiting} waiting permission or question request(s) before reloading.`);
    }
    const question =
      'Reload OpenCode Workspace Location?\n\nOpenCode reloads plugins, commands and configuration for every folder it has loaded, ' +
      'and cancels pending permission and form requests in all of them, including those of other clients.';
    if (!(await this.host.ui.confirm(question, 'Reload'))) return false;
    await this.client().location.reload(within(PROMPT_TIMEOUT_MS));
    return true;
  }

  /** True when the user agreed to run the update. Refused while OpenCode reports running chats. */
  async confirmUpdate(): Promise<boolean> {
    // Not being able to ask (not connected, or no answer) does not stop an update.
    const running = await this.host.client?.session.active(within()).then(
      (active) => Object.keys(active).length,
      () => undefined,
    );
    if (running) throw new Error(`OpenCode reports ${running} running chat(s). Update when they have finished.`);
    return this.host.ui.confirm(
      'Update OpenCode in a terminal?\n\nThis runs "opencode upgrade". OpenCode is shared, so other clients and their running work may be interrupted.',
      'Update in Terminal',
    );
  }
}
