// The settings page. It renders what the host sends and asks for changes by id.
import { render, type ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  SECTIONS,
  type AgentsData,
  type ConfigRow,
  type McpRow,
  type ModelRow,
  type NamedRow,
  type OverviewData,
  type PermissionRow,
  type PrefKey,
  type PrefsData,
  type ProviderRow,
  type SectionID,
  type SectionResult,
  type SettingsMessage,
  type SettingsRequest,
} from '../core/settings-protocol';

declare function acquireVsCodeApi(): {
  postMessage(message: SettingsRequest): void;
  getState(): { section?: SectionID } | undefined;
  setState(state: { section: SectionID }): void;
};

const api = acquireVsCodeApi();

type Act = (request: SettingsRequest) => void;
interface Actions {
  act: Act;
}

type Scope = 'ignition' | 'global' | 'project' | 'auth';
const NAV: { group: string; items: SectionID[] }[] = [
  { group: 'Overview', items: ['overview'] },
  { group: 'Ignition extension', items: ['appearance', 'input'] },
  { group: 'OpenCode workspace', items: ['providers', 'models', 'agents', 'permissions', 'mcp', 'config'] },
];

const PAGES: Record<SectionID, { label: string; title: string; badges: [string, Scope][] }> = {
  overview: {
    label: 'Service & Updates',
    title: 'Service, Version & Compatibility',
    badges: [
      ['OpenCode Service', 'global'],
      ['Ignition Compatibility', 'ignition'],
    ],
  },
  appearance: { label: 'Appearance & Chat', title: 'Appearance & Chat Layout', badges: [['Ignition · VS Code Settings', 'ignition']] },
  input: { label: 'Input & Behavior', title: 'Input & Executable Path', badges: [['Ignition · VS Code Settings', 'ignition']] },
  providers: { label: 'Providers & Auth', title: 'Providers & Authentication', badges: [['OpenCode · Auth', 'auth']] },
  models: {
    label: 'Models & Defaults',
    title: 'Models & Favorites',
    badges: [
      ['OpenCode', 'global'],
      ['Ignition Favorites', 'ignition'],
    ],
  },
  agents: { label: 'Agents & Commands', title: 'Agents, Commands & Skills', badges: [['OpenCode', 'global']] },
  permissions: { label: 'Saved Permissions', title: 'Saved Permission Rules', badges: [['OpenCode · Project', 'project']] },
  mcp: { label: 'MCP Servers', title: 'MCP Servers', badges: [['OpenCode · MCP', 'global']] },
  config: { label: 'Config Files', title: 'OpenCode Configuration Files', badges: [['OpenCode', 'global']] },
};

const Badge = ({ scope, children }: { scope: Scope; children: ComponentChildren }) => (
  <span class={`badge ${scope}`}>{children}</span>
);

const Pill = ({ tone = 'neutral', children }: { tone?: string; children: ComponentChildren }) => (
  <span class={`pill ${tone}`}>{children}</span>
);

function Row(props: { title: ComponentChildren; desc?: ComponentChildren; children?: ComponentChildren }) {
  return (
    <div class="row">
      <div class="info">
        <div class="title">{props.title}</div>
        {props.desc && <div class="desc">{props.desc}</div>}
      </div>
      {props.children && <div class="control">{props.children}</div>}
    </div>
  );
}

const Empty = ({ children }: { children: ComponentChildren }) => <p class="empty">{children}</p>;

/** A list with a filter box that stays put, and keeps focus, while the list changes. */
function Filtered<T>(props: {
  items: T[];
  text: (item: T) => string;
  label: string;
  empty: string;
  children: (items: T[]) => ComponentChildren;
}) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const found = needle ? props.items.filter((item) => props.text(item).toLowerCase().includes(needle)) : props.items;
  return (
    <>
      <input
        type="search"
        class="filter"
        aria-label={props.label}
        placeholder={`${props.label}...`}
        value={query}
        onInput={(event) => setQuery(event.currentTarget.value)}
      />
      {found.length ? props.children(found) : <Empty>{props.empty}</Empty>}
    </>
  );
}

function Overview({ data, act }: Actions & { data: OverviewData }) {
  const { compatibility } = data;
  const connected = data.connection === 'ready';
  return (
    <>
      <div class={`card tone-${compatibility.tone}`}>
        <p>
          <Pill tone={compatibility.tone}>{compatibility.title}</Pill>
        </p>
        <p class="desc">{compatibility.body}</p>
        {data.message && <p class="desc">{data.message}</p>}
        <dl class="facts">
          <div>
            <dt>Running Server</dt>
            <dd class="mono">{data.version ?? 'Not available'}</dd>
          </div>
          <div>
            <dt>Installed CLI</dt>
            <dd class="mono">{data.installedVersion ?? 'Not found'}</dd>
          </div>
          <div>
            <dt>Latest Release</dt>
            <dd class="mono">{data.latestVersion ?? (data.updateError ? 'Unavailable' : 'Unknown')}</dd>
          </div>
          <div>
            <dt>Latest Ignition-Tested</dt>
            <dd class="mono">{data.tested}</dd>
          </div>
          <div>
            <dt>Service Mode</dt>
            <dd>{data.isLocalServer ? 'Local service' : 'Non-local or unassociated'}</dd>
          </div>
        </dl>
        {data.updateSummary && (
          <p class="desc">
            {data.updateTone && data.updateTone !== 'neutral' && (
              <>
                <Pill tone={data.updateTone}>
                  {data.restartRequired ? 'Restart required' : data.updateAvailable ? 'Update available' : 'Up to date'}
                </Pill>{' '}
              </>
            )}
            {data.updateSummary}
          </p>
        )}
        <div class="buttons">
          <button class="secondary" onClick={() => act({ type: 'checkUpdates' })}>
            Check for updates
          </button>
          {data.restartRequired && (
            <button onClick={() => act({ type: 'restartServer' })}>
              Restart OpenCode Server...
            </button>
          )}
          <button class="secondary" onClick={() => act({ type: 'update' })}>
            Update OpenCode in terminal...
          </button>
          <button class="secondary" disabled={!connected} onClick={() => act({ type: 'reload' })}>
            Reload workspace location...
          </button>
          {!connected && (
            <button onClick={() => act({ type: 'reconnect' })}>
              Retry Connection
            </button>
          )}
        </div>
        <p class="desc">The version shown is the running service's, which may not change until the service restarts.</p>
      </div>
      <div class="card">
        <Row
          title="Diagnostics & Recovery"
          desc="Reconnect re-attaches without stopping OpenCode. Restart OpenCode Server stops and restarts only a server launched by this Ignition window."
        >
          <button class="secondary" onClick={() => act({ type: 'reconnect' })}>
            Reconnect
          </button>
          <button class="secondary" onClick={() => act({ type: 'restartServer' })}>
            Restart OpenCode Server...
          </button>
          <button class="secondary" onClick={() => act({ type: 'copyDiagnostics' })}>
            Copy Diagnostics
          </button>
          <button class="secondary" onClick={() => act({ type: 'showLog' })}>
            Show Log
          </button>
        </Row>
      </div>
    </>
  );
}

const CHOICES: Record<PrefKey, { title: string; desc: string; labels: [string, string][] }> = {
  chatWidth: {
    title: 'Conversation Width',
    desc: 'How wide the conversation column is.',
    labels: [
      ['focused', 'Focused (840 px)'],
      ['adaptive', 'Adaptive (recommended)'],
      ['full', 'Full Width'],
    ],
  },
  density: {
    title: 'Visual Density',
    desc: 'How much space there is between messages.',
    labels: [
      ['comfortable', 'Comfortable'],
      ['compact', 'Compact'],
    ],
  },
  codeWrapDefault: {
    title: 'Code Block Line Wrapping',
    desc: 'Whether long lines in code blocks wrap.',
    labels: [
      ['off', 'Off'],
      ['auto', 'Auto in narrow panes'],
      ['on', 'Always wrap'],
    ],
  },
  followUpDelivery: {
    title: 'Follow-Up Delivery While Running',
    desc: 'What Enter does during a running response. Alt+Enter uses the other way.',
    labels: [
      ['steer', 'Steer (read at the next step of the response)'],
      ['queue', 'Queue (wait until it finishes)'],
    ],
  },
  editorPlacement: {
    title: 'First Chat Tab',
    desc: 'Where the first chat tab opens. Later ones join it.',
    labels: [
      ['beside', 'Beside the file you are editing'],
      ['active', 'In the current editor group'],
    ],
  },
  notifications: {
    title: 'Waiting-Chat Notifications',
    desc: 'Tell me when OpenCode is waiting for an answer in a chat that is not open.',
    labels: [
      ['on', 'On'],
      ['off', 'Off'],
    ],
  },
};

function Preference({ data, name, act }: Actions & { data: PrefsData; name: PrefKey }) {
  const choice = CHOICES[name];
  return (
    <Row
      title={
        <>
          <label for={name}>{choice.title}</label> <code>ignition.{name}</code>
          {data.overridden.includes(name) && <Badge scope="project">Set in this workspace</Badge>}
        </>
      }
      desc={choice.desc}
    >
      <select
        id={name}
        value={data.values[name]}
        onChange={(event) => act({ type: 'setPref', key: name, value: event.currentTarget.value })}
      >
        {choice.labels.map(([value, label]) => (
          <option key={value} value={value} selected={value === data.values[name]}>
            {label}
          </option>
        ))}
      </select>
    </Row>
  );
}

const vsCodeSettings = (act: Act) => (
  <button class="secondary" onClick={() => act({ type: 'vscodeSettings' })}>
    Open in VS Code Settings
  </button>
);

function Appearance({ data, act }: Actions & { data: PrefsData }) {
  return (
    <>
      <div class="card">
        {(['chatWidth', 'density', 'codeWrapDefault', 'editorPlacement'] as const).map((name) => (
          <Preference key={name} data={data} name={name} act={act} />
        ))}
      </div>
      {vsCodeSettings(act)}
    </>
  );
}

function Input({ data, act }: Actions & { data: PrefsData }) {
  return (
    <>
      <div class="card">
        <Preference data={data} name="followUpDelivery" act={act} />
        <Preference data={data} name="notifications" act={act} />
        <Row
          title={
            <>
              OpenCode Executable Path <code>ignition.opencodePath</code>
            </>
          }
          desc={
            <>
              <span class="mono">{data.opencodePath || 'Auto-detected on PATH'}</span>
              <br />
              Machine-scoped setting.
            </>
          }
        >
          <button class="secondary" onClick={() => act({ type: 'changePath' })}>
            Change...
          </button>
        </Row>
        <Row title="Keyboard Shortcuts" desc="Ignition's commands in VS Code's keyboard shortcuts.">
          <button class="secondary" onClick={() => act({ type: 'keybindings' })}>
            View Shortcuts
          </button>
        </Row>
      </div>
      {vsCodeSettings(act)}
    </>
  );
}

const METHODS: Record<string, string> = {
  oauth: 'Browser sign-in',
  key: 'API key',
  env: 'Environment variable',
  command: 'Command sign-in',
  external: 'External sign-in',
};

function Providers({ data, act }: Actions & { data: ProviderRow[] }) {
  return (
    <>
      <div class="card note">
        Ignition stores no credentials and has no key fields. Signing in runs <code>opencode auth login</code> in a
        terminal, and OpenCode keeps what you enter.
      </div>
      {data.length === 0 ? (
        <Empty>OpenCode lists no providers for this folder.</Empty>
      ) : (
        <Filtered items={data} text={(row) => `${row.name} ${row.id}`} label="Filter providers" empty="No providers match.">
          {(rows) => (
            <div class="card">
              {rows.map((row) => (
                <Row
                  key={row.id}
                  title={
                    <>
                      {row.name}
                      {row.needsAuth ? (
                        <Pill tone="warning">Needs sign-in</Pill>
                      ) : (
                        <Pill tone={row.connected ? 'ok' : 'neutral'}>{row.connected ? 'Connected' : 'Not configured'}</Pill>
                      )}
                    </>
                  }
                  desc={row.methods.map((method) => METHODS[method] ?? method).join(', ')}
                >
                  {row.canSignIn && (
                    <button
                      class={row.connected && !row.needsAuth ? 'secondary' : undefined}
                      aria-label={`${row.connected ? 'Reconnect' : 'Authenticate'} ${row.name} in terminal`}
                      onClick={() => act({ type: 'signIn', id: row.id })}
                    >
                      {row.connected ? 'Reconnect in Terminal' : 'Authenticate in Terminal'}
                    </button>
                  )}
                </Row>
              ))}
            </div>
          )}
        </Filtered>
      )}
    </>
  );
}

function Models({ data, act }: Actions & { data: ModelRow[] }) {
  return (
    <>
      <div class="card note">
        A chat uses your pick, then the chat's model, then the agent's pinned model, then your last used model, then the
        OpenCode default. A newly chosen agent's pinned model comes before the chat's. OpenCode's default is changed in
        its own configuration.
      </div>
      {data.length === 0 ? (
        <Empty>OpenCode lists no models for this folder.</Empty>
      ) : (
        <Filtered
          items={data}
          text={(row) => `${row.name} ${row.key} ${row.modelID}`}
          label="Filter models"
          empty="No models match."
        >
          {(rows) => (
            <div class="card scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Fav</th>
                    <th scope="col">Model</th>
                    <th scope="col">Provider / id</th>
                    <th scope="col">Upstream id</th>
                    <th scope="col">Variants</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.key}>
                      <td>
                        <button
                          class="star"
                          aria-pressed={row.favorite}
                          aria-label={`Favorite ${row.key}`}
                          title={row.favorite ? 'Remove favorite' : 'Add favorite'}
                          onClick={() => act({ type: 'favorite', key: row.key })}
                        >
                          {row.favorite ? '\u2605' : '\u2606'}
                        </button>
                      </td>
                      <td>
                        {row.name} {row.isDefault && <Pill tone="info">OpenCode default</Pill>}
                      </td>
                      <td class="mono">
                        {row.providerID}/{row.id}
                      </td>
                      <td class="mono">{row.modelID || '-'}</td>
                      <td>{row.variants.join(', ') || '-'}</td>
                      <td>
                        <Pill tone={!row.available ? 'warning' : row.deprecated ? 'neutral' : 'ok'}>
                          {!row.available ? 'Unavailable' : row.deprecated ? 'Deprecated' : 'Available'}
                        </Pill>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Filtered>
      )}
    </>
  );
}

function Named({ title, rows, prefix = '', empty }: { title: string; rows: NamedRow[]; prefix?: string; empty: string }) {
  return (
    <div class="card">
      <h3>
        {title} ({rows.length})
      </h3>
      {rows.length === 0 && <Empty>{empty}</Empty>}
      {rows.map((row, index) => (
        <Row key={index} title={<code>{`${prefix}${row.name}`}</code>} desc={row.description} />
      ))}
    </div>
  );
}

function Agents({ data, act }: Actions & { data: AgentsData }) {
  return (
    <>
      <div class="card note">
        An agent's model is OpenCode configuration, not an Ignition preference. Changing it writes OpenCode's <strong>global</strong>{' '}
        configuration file through an experimental OpenCode API, for every project and client; a project configuration still takes
        precedence, and OpenCode reloads by itself. The default model cannot be written from here: edit it in the configuration file
        (Config Files).
      </div>
      <div class="card">
        <h3>Agents ({data.agents.length})</h3>
        {data.agents.length === 0 && <Empty>OpenCode lists no agents for this folder.</Empty>}
        {data.agents.map((agent, index) => (
          <Row
            key={index}
            title={
              <>
                {agent.name} {agent.id !== agent.name && <code>{agent.id}</code>} <Pill tone={agent.mode === 'primary' ? 'info' : 'neutral'}>{agent.mode}</Pill>
              </>
            }
            desc={agent.description}
          >
            <span class="mono desc">{agent.model ?? 'No pinned model (inherit)'}</span>
            <button class="secondary" onClick={() => act({ type: 'agentModel', id: agent.id })}>
              Change model...
            </button>
          </Row>
        ))}
      </div>
      <Named title="Slash commands" rows={data.commands} prefix="/" empty="OpenCode lists no commands for this folder." />
      <Named title="Skills" rows={data.skills} empty="OpenCode lists no skills for this folder." />
    </>
  );
}

function Permissions({ data, act }: Actions & { data: PermissionRow[] }) {
  return (
    <>
      <div class="card note">
        Rules saved when you choose <strong>Always allow</strong> in a chat. They last until you revoke them here; they do
        not expire with the chat or the session. Each applies to this whole project: every chat, every OpenCode client, and
        other checkouts of the same repository. They answer only what your OpenCode configuration would ask about, and never
        override a deny. In a pattern, <code>*</code> matches anything. Choices made with "Allow for this session" are kept by Ignition, not listed here: see "Ignition: Manage Saved Permissions".
      </div>
      {data.length === 0 ? (
        <Empty>No "Always allow" rules are saved for this project.</Empty>
      ) : (
        <Filtered
          items={data}
          text={(row) => `${row.action} ${row.resource}`}
          label="Filter rules"
          empty="No saved permission rules match this filter."
        >
          {(rows) => (
            <div class="card scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Action</th>
                    <th scope="col">Saved pattern</th>
                    <th scope="col">
                      <span class="hidden-label">Revoke</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id}>
                      <td class="mono">{row.action}</td>
                      <td class="mono wrap">{row.resource}</td>
                      <td>
                        <button
                          class="secondary"
                          aria-label={`Revoke ${row.action}: ${row.resource}`}
                          onClick={() => act({ type: 'revoke', id: row.id })}
                        >
                          Revoke...
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Filtered>
      )}
    </>
  );
}

const MCP_STATUS: Record<McpRow['status'], [string, string]> = {
  connected: ['ok', 'Connected'],
  pending: ['info', 'Pending'],
  disabled: ['neutral', 'Disabled'],
  failed: ['error', 'Failed'],
  needs_auth: ['warning', 'Needs sign-in'],
};

function Mcp({ data, act }: Actions & { data: McpRow[] }) {
  return (
    <>
      <div class="card note">
        Connecting or disconnecting affects other OpenCode clients and lasts until OpenCode restarts. Add or remove servers in
        OpenCode's configuration or terminal.
      </div>
      {data.length === 0 ? (
        <Empty>No MCP servers are configured.</Empty>
      ) : (
        <div class="card">
          {data.map((server) => {
            const [tone, label] = MCP_STATUS[server.status] ?? MCP_STATUS.pending ?? ['', server.status];
            const connected = server.status === 'connected';
            const action = connected ? 'Disconnect' : 'Connect';
            return (
              <Row
                key={server.name}
                title={
                  <>
                    <strong>{server.title || server.name}</strong> <Pill tone={tone}>{label}</Pill>
                  </>
                }
                desc={
                  <>
                    {server.title && <code>{server.name}</code>}
                    {server.error && <span class="error-text"> {server.error}</span>}
                  </>
                }
              >
                <button
                  class="secondary"
                  disabled={server.status === 'pending'}
                  aria-label={`${action} ${server.name}`}
                  onClick={() => act({ type: 'mcp', name: server.name, connect: !connected })}
                >
                  {action}...
                </button>
              </Row>
            );
          })}
        </div>
      )}
    </>
  );
}

function Config({ data, act }: Actions & { data: ConfigRow[] }) {
  return (
    <>
      {data.length === 0 ? (
        <Empty>OpenCode reports no configuration files for this folder.</Empty>
      ) : (
        <div class="card">
          {data.map((row, index) => (
            <Row
              key={index}
              title={
                <>
                  <code class="wrap">{row.path ?? 'Configuration without a file'}</code>
                  {row.inWorkspace && <Badge scope="project">In this workspace</Badge>}
                </>
              }
              desc={row.type === 'directory' ? 'Configuration directory' : 'Configuration document'}
            >
              {row.type === 'document' && row.path && (
                <button
                  class="secondary"
                  aria-label={`Open ${row.path} in VS Code`}
                  onClick={() => act({ type: 'openConfig', index })}
                >
                  Open in VS Code
                </button>
              )}
            </Row>
          ))}
        </div>
      )}
      <div class="card">
        <Row
          title="Reload OpenCode Workspace Location"
          desc="Reloads plugins, commands and configuration. Cancels pending permission and form requests in every loaded folder."
        >
          <button class="secondary" onClick={() => act({ type: 'reload' })}>
            Reload...
          </button>
        </Row>
      </div>
    </>
  );
}

function body(section: SectionID, data: unknown, actions: Actions) {
  switch (section) {
    case 'overview':
      return <Overview data={data as OverviewData} {...actions} />;
    case 'appearance':
      return <Appearance data={data as PrefsData} {...actions} />;
    case 'input':
      return <Input data={data as PrefsData} {...actions} />;
    case 'providers':
      return <Providers data={data as ProviderRow[]} {...actions} />;
    case 'models':
      return <Models data={data as ModelRow[]} {...actions} />;
    case 'agents':
      return <Agents {...actions} data={data as AgentsData} />;
    case 'permissions':
      return <Permissions data={data as PermissionRow[]} {...actions} />;
    case 'mcp':
      return <Mcp data={data as McpRow[]} {...actions} />;
    case 'config':
      return <Config data={data as ConfigRow[]} {...actions} />;
  }
}

type Header = Extract<SettingsMessage, { type: 'header' }>;
type Notice = Extract<SettingsMessage, { type: 'done' }>['notice'];

function App() {
  const [section, setSection] = useState<SectionID>(() => {
    const saved = api.getState()?.section;
    return saved && SECTIONS.includes(saved) ? saved : 'overview';
  });
  const [result, setResult] = useState<SectionResult>();
  const [header, setHeader] = useState<Header>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [notice, setNotice] = useState<Notice>();
  const shown = useRef(section);
  // A routine success does not have to stay; an error does.
  useEffect(() => {
    if (notice?.tone !== 'info') return;
    const timer = setTimeout(() => setNotice(undefined), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  const tabs = useRef<HTMLElement>(null);

  const load = () => api.postMessage({ type: 'load', section: shown.current });
  // Repeats are ignored rather than disabling controls, which would drop keyboard focus.
  const act: Act = (request) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setNotice(undefined);
    api.postMessage(request);
  };
  const show = (next: SectionID) => {
    if (next === shown.current) return;
    shown.current = next;
    api.setState({ section: next });
    setSection(next);
    setResult(undefined);
    setNotice(undefined);
    load();
  };

  useEffect(() => {
    const receive = (event: MessageEvent<SettingsMessage>) => {
      const message = event.data;
      if (message.type === 'header') setHeader(message);
      else if (message.type === 'section') {
        if (message.section === shown.current) setResult(message.result);
      } else if (message.type === 'changed') load();
      else if (message.type === 'done') {
        pending.current = false;
        setBusy(false);
        setNotice(message.notice);
        load();
      }
    };
    window.addEventListener('message', receive);
    api.postMessage({ type: 'ready' });
    load();
    return () => window.removeEventListener('message', receive);
  }, []);

  const move = (event: KeyboardEvent) => {
    const at = SECTIONS.indexOf(section);
    const last = SECTIONS.length - 1;
    const to =
      event.key === 'ArrowDown' || event.key === 'ArrowRight'
        ? at === last ? 0 : at + 1
        : event.key === 'ArrowUp' || event.key === 'ArrowLeft'
          ? at === 0 ? last : at - 1
          : event.key === 'Home' ? 0 : event.key === 'End' ? last : undefined;
    if (to === undefined) return;
    event.preventDefault();
    show(SECTIONS[to]);
    tabs.current?.querySelector<HTMLElement>(`#tab-${SECTIONS[to]}`)?.focus();
  };

  const page = PAGES[section];
  return (
    <div class="shell">
      <header>
        <h1>Ignition Settings &amp; OpenCode Management</h1>
        {header?.workspace && <Badge scope="project">Workspace: {header.workspace}</Badge>}
        <span class="spacer" />
        {header && <Pill tone={header.tone}>OpenCode {header.version ?? 'version unknown'}</Pill>}
        <button class="secondary" onClick={() => act({ type: 'terminal' })}>
          OpenCode Terminal
        </button>
      </header>
      <div class="body">
        <nav ref={tabs} role="tablist" aria-label="Settings sections" aria-orientation="vertical" onKeyDown={move}>
          {NAV.map(({ group, items }) => (
            <>
              <div class="group" role="presentation">
                {group}
              </div>
              {items.map((id) => (
                <button
                  key={id}
                  id={`tab-${id}`}
                  role="tab"
                  aria-selected={id === section}
                  aria-controls="panel"
                  tabIndex={id === section ? 0 : -1}
                  onClick={() => show(id)}
                >
                  {PAGES[id].label}
                </button>
              ))}
            </>
          ))}
        </nav>
        <div class="content" aria-busy={busy} id="panel" role="tabpanel" aria-labelledby={`tab-${section}`}>
          <div class="inner">
            <div class="head">
              <h2>{page.title}</h2>
              {page.badges.map(([label, scope]) => (
                <Badge key={label} scope={scope}>
                  {label}
                </Badge>
              ))}
              <span class="spacer" />
              <button class="secondary" onClick={load}>
                Refresh
              </button>
            </div>
            <div aria-live="polite">{notice?.tone === 'info' && <p class="banner">{notice.text}</p>}</div>
            {notice?.tone === 'error' && (
              <p class="banner error" role="alert">
                {notice.text}
              </p>
            )}
            {!result && (
              <p class="empty" role="status">
                Loading...
              </p>
            )}
            {result?.status === 'error' && (
              <div class="banner error" role="alert">
                <p>{result.message}</p>
                <button onClick={load}>Retry</button>
              </div>
            )}
            {result?.status === 'disconnected' && (
              <div class="card">
                <p>Connect to OpenCode to view.</p>
                {result.message && <p class="desc">{result.message}</p>}
                <button onClick={() => act({ type: 'reconnect' })}>
                  Retry Connection
                </button>
              </div>
            )}
            {/* Keyed, so a filter typed in one section does not carry into the next. */}
            {result?.status === 'ready' && <div key={section}>{body(section, result.data, { act })}</div>}
          </div>
        </div>
      </div>
    </div>
  );
}

render(<App />, document.getElementById('root')!);
