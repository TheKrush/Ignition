// One chat tab: its session, transcript, model selection and sending.
import {
  cleanRef,
  describeSource,
  findModel,
  formatRef,
  modelDetail,
  modelKey,
  modelLabel,
  resolveSelection,
  sameRef,
  selectableAgents,
  type Catalog,
  type ModelRef,
  type Selection,
} from '../core/models';
import { MAX_DATA_URL, type HostMessage, type ItemView, type ViewState, type WebviewMessage } from '../core/protocol';
import { Transcript, userItem, type Item } from '../core/transcript';
import { errorText, KEY, type Hub } from './hub';
import type { Attachment, PickItem } from './ui';

const PAGE = 100;
const FLUSH_MS = 50;

export type Post = (message: HostMessage) => void;

interface SessionState {
  id: string;
  title?: string;
  agent?: string;
  model?: ModelRef;
}

export class Chat {
  private session?: SessionState;
  /** A session to open as soon as OpenCode is connected. */
  private pendingID?: string;
  private readonly transcript = new Transcript();
  private busy = false;
  private sending = false;
  private pickedAgent?: string;
  private pickedModel?: ModelRef;
  private queued = new Map<string, { text: string; payload: any }>();
  private attachments: Attachment[] = [];
  private earlier?: string;
  private dirty = new Set<string>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private nextAttachment = 0;
  /** Bumped whenever another session is loaded, so slow loads for the old one are dropped. */
  private generation = 0;
  /** Bumped by every send and live event, so a slow reload cannot undo something newer. */
  private revision = 0;
  onTitle: (title: string | undefined) => void = () => {};

  constructor(
    private readonly hub: Hub,
    private readonly post: Post,
  ) {}

  get sessionID(): string | undefined {
    return this.session?.id ?? this.pendingID;
  }

  get title(): string | undefined {
    return this.session?.title;
  }

  // --- state ------------------------------------------------------------------------

  selection(): Selection | undefined {
    if (!this.hub.catalog) return undefined;
    return resolveSelection({
      catalog: this.hub.catalog,
      session: this.session,
      pickedAgent: this.pickedAgent,
      pickedModel: this.pickedModel,
      lastAgent: this.hub.ui.get<string>(KEY.lastAgent),
      lastModel: this.hub.ui.get<ModelRef>(KEY.lastModel),
    });
  }

  state(): ViewState {
    const selection = this.selection();
    // While a response runs, the chips show what is running and cannot be changed.
    const ref = this.busy ? (this.session?.model ?? selection?.model) : selection?.model;
    const catalog = this.hub.catalog;
    const id = this.session?.id;
    return {
      connection: this.hub.connection,
      sessionID: this.sessionID,
      busy: this.busy,
      selection: {
        agent: selection?.agent?.name,
        model: catalog
          ? ref && modelLabel(catalog, ref)
          : this.hub.connection.status !== 'ready'
            ? undefined
            : this.hub.catalogFailed
              ? 'models unavailable'
              : 'loading...',
        modelDetail: catalog && ref ? modelDetail(catalog, ref) : undefined,
        source: this.busy ? 'running' : selection ? describeSource(selection) : undefined,
        variant: ref?.variant,
        hasVariants: !!(catalog && ref && findModel(catalog, ref)?.variants.length),
        warnings: this.hub.catalogFailed && !catalog
          ? ['Could not load models. Run "Ignition: Reconnect".']
          : (selection?.warnings ?? []),
      },
      queued: [...this.queued].map(([queuedID, entry]) => ({ id: queuedID, text: entry.text })),
      attachments: this.attachments.map((entry) => ({ id: entry.id, name: entry.name })),
      permissions: id ? this.hub.permissions.filter((request) => this.hub.belongsTo(request.sessionID, id)) : [],
      forms: id ? this.hub.forms.filter((form) => this.hub.belongsTo(form.sessionID, id)) : [],
      hasEarlier: !!this.earlier,
    };
  }

  postState(): void {
    this.post({ type: 'state', state: this.state() });
  }

  private view(item: Item): ItemView {
    if (item.kind !== 'assistant') return item;
    const items = this.transcript.list();
    let index = items.findIndex((candidate) => candidate.id === item.id);
    while (index >= 0 && items[index].kind !== 'user') index--;
    const asked = items[index];
    const requested = asked?.kind === 'user' ? asked.requested : undefined;
    const differs = !!requested && requested !== formatRef(item.model);
    return {
      ...item,
      route: { label: modelLabel(this.hub.catalog, item.model), ...(differs ? { requested } : {}) },
    };
  }

  postTranscript(): void {
    this.dirty.clear();
    this.post({ type: 'transcript', items: this.transcript.list().map((item) => this.view(item)) });
  }

  private postItem(item: Item): void {
    this.dirty.add(item.id);
    this.flushTimer ??= setTimeout(() => this.flush(), FLUSH_MS);
  }

  /** Sends changed items now; streaming updates are batched through here. */
  flush(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    for (const item of this.transcript.list()) {
      if (this.dirty.has(item.id)) this.post({ type: 'item', item: this.view(item) });
    }
    this.dirty.clear();
  }

  private error(text: string): void {
    this.post({ type: 'error', text });
  }

  private fail(what: string, error: unknown): void {
    this.hub.ui.log(`${what}: ${errorText(error)}`);
    this.error(`${what}: ${errorText(error)}`);
  }

  // --- loading ----------------------------------------------------------------------

  /** Empties the tab back to a new chat. */
  reset(): void {
    this.generation++;
    this.session = undefined;
    this.pendingID = undefined;
    this.pickedAgent = undefined;
    this.pickedModel = undefined;
    this.busy = false;
    this.queued.clear();
    this.earlier = undefined;
    this.transcript.reset();
    this.onTitle(undefined);
    this.postTranscript();
    this.postState();
  }

  /** Refetches after a (re)connect or a finished turn. */
  reload(): Promise<void> {
    const id = this.sessionID;
    return id ? this.open(id) : Promise.resolve();
  }

  async open(id: string): Promise<void> {
    const client = this.hub.client;
    if (!client) {
      this.pendingID = id;
      return;
    }
    const generation = ++this.generation;
    const reloading = this.session?.id === id;
    // Sending waits only for a different chat to load, never for a reload of this one.
    this.pendingID = reloading ? undefined : id;
    try {
      let snapshot;
      for (let attempt = 1; ; attempt++) {
        const revision = this.revision;
        snapshot = await Promise.all([
          client.session.get({ sessionID: id }),
          client.message.list({ sessionID: id, limit: PAGE, order: 'desc' }),
          client.session.inbox.list({ sessionID: id }),
          client.session.active(),
        ]);
        if (generation !== this.generation) return;
        if (revision === this.revision && !(reloading && this.sending)) break;
        if (attempt === 3) {
          // Still changing: keep what is on screen. The end of that turn reloads again.
          if (reloading) return;
          break;
        }
      }
      const [info, page, inbox, active] = snapshot;
      this.session = { id, title: info.title, agent: info.agent, model: info.model };
      this.pendingID = undefined;
      this.hub.parents.set(id, info.parentID);
      this.busy = id in active;
      this.queued = new Map(
        (inbox as any[])
          .filter((entry) => entry.type === 'user')
          .map((entry) => [entry.id, { text: entry.payload.text, payload: entry.payload }]),
      );
      const messages = [...page.data].reverse();
      // Older pages the user loaded stay on screen, and the cursor still points before them.
      if (!(reloading && this.transcript.refresh(messages))) {
        if (!reloading) this.transcript.reset(messages);
        this.earlier = page.data.length === PAGE ? (page.cursor.next ?? undefined) : undefined;
      }
      this.onTitle(info.title);
      this.postTranscript();
      this.postState();
    } catch (error) {
      if (generation !== this.generation) return;
      this.pendingID = undefined;
      this.fail('Could not open the chat', error);
    }
  }

  private async loadEarlier(): Promise<void> {
    if (!this.hub.client || !this.session || !this.earlier) return;
    const generation = this.generation;
    const page = await this.hub.client.message.list({ sessionID: this.session.id, limit: PAGE, cursor: this.earlier });
    if (generation !== this.generation) return;
    this.earlier = page.data.length === PAGE ? (page.cursor.next ?? undefined) : undefined;
    this.transcript.prepend([...page.data].reverse());
    this.postTranscript();
    this.postState();
  }

  // --- selection pickers ------------------------------------------------------------

  async pickAgent(): Promise<void> {
    const catalog = this.hub.catalog;
    if (!catalog || this.busy) return;
    const current = this.selection()?.agent?.id;
    const chosen = await this.hub.ui.pick({
      title: 'Agent',
      items: () =>
        selectableAgents(catalog).map((agent) => ({
          id: agent.id,
          label: agent.name,
          description: [
            agent.id === current ? '(current)' : '',
            agent.model ? modelLabel(catalog, agent.model) : 'no pinned model',
          ]
            .filter(Boolean)
            .join(' '),
          detail: agent.description,
        })),
    });
    if (!chosen) return;
    this.pickedAgent = chosen;
    this.hub.ui.set(KEY.lastAgent, chosen);
    this.postState();
  }

  async pickModel(): Promise<void> {
    const catalog = this.hub.catalog;
    if (!catalog || this.busy) return;
    const ui = this.hub.ui;
    const favorites = () => ui.get<string[]>(KEY.favorites) ?? [];
    const current = this.selection()?.model;
    const items = (): PickItem[] => {
      const starred = new Set(favorites());
      const entry = (model: Catalog['models'][number]): PickItem => ({
        id: modelKey(model),
        label: `${current && modelKey(current) === modelKey(model) ? '$(check) ' : ''}${model.name}`,
        description: model.modelID === model.id ? modelKey(model) : `${modelKey(model)} -> ${model.modelID}`,
        buttons: [
          starred.has(modelKey(model))
            ? { id: 'favorite', icon: 'star-full', tooltip: 'Remove favorite' }
            : { id: 'favorite', icon: 'star-empty', tooltip: 'Add favorite' },
        ],
      });
      const result: PickItem[] = [];
      if (this.pickedModel) result.push({ id: 'auto', label: '$(discard) Use the automatic choice' });
      const top = catalog.models.filter((model) => starred.has(modelKey(model)));
      if (top.length) {
        result.push({ id: 'sep:favorites', label: 'Favorites', separator: true });
        result.push(...top.map(entry));
      }
      const providers = new Map<string, Catalog['models']>();
      for (const model of catalog.models) {
        if (starred.has(modelKey(model))) continue;
        const group = providers.get(model.providerName) ?? [];
        group.push(model);
        providers.set(model.providerName, group);
      }
      for (const [name, models] of providers) {
        result.push({ id: `sep:${name}`, label: name, separator: true });
        result.push(...models.map(entry));
      }
      return result;
    };
    const chosen = await ui.pick({
      title: 'Model',
      placeholder: 'Search models',
      items,
      onButton: async (id) => {
        const starred = new Set(favorites());
        if (!starred.delete(id)) starred.add(id);
        ui.set(KEY.favorites, [...starred]);
      },
    });
    if (!chosen) return;
    if (chosen === 'auto') {
      this.pickedModel = undefined;
    } else {
      const model = catalog.models.find((candidate) => modelKey(candidate) === chosen);
      if (!model) return;
      const variant = ui.get<Record<string, string>>(KEY.variants)?.[chosen];
      this.pickedModel = cleanRef(catalog, { providerID: model.providerID, id: model.id, variant });
      ui.set(KEY.lastModel, this.pickedModel);
    }
    this.postState();
  }

  async pickVariant(): Promise<void> {
    const catalog = this.hub.catalog;
    const ref = this.selection()?.model;
    if (!catalog || !ref || this.busy) return;
    const variants = findModel(catalog, ref)?.variants ?? [];
    const chosen = await this.hub.ui.pick({
      title: `Reasoning: ${modelLabel(catalog, { providerID: ref.providerID, id: ref.id })}`,
      items: () =>
        ['default', ...variants.filter((variant) => variant !== 'default')].map((variant) => ({
          id: variant,
          label: variant,
          description: variant === (ref.variant ?? 'default') ? '(current)' : undefined,
        })),
    });
    if (!chosen) return;
    this.pickedModel = cleanRef(catalog, { providerID: ref.providerID, id: ref.id, variant: chosen });
    this.hub.ui.set(KEY.variants, {
      ...this.hub.ui.get<Record<string, string>>(KEY.variants),
      [modelKey(ref)]: chosen,
    });
    this.hub.ui.set(KEY.lastModel, this.pickedModel);
    this.postState();
  }

  // --- sending ----------------------------------------------------------------------

  addAttachments(entries: Omit<Attachment, 'id'>[]): void {
    for (const entry of entries) this.attachments.push({ ...entry, id: `a${++this.nextAttachment}` });
    this.postState();
  }

  async send(text: string): Promise<void> {
    const trimmed = text.trim();
    const restore = () => this.post({ type: 'draft', text });
    if (!trimmed && !this.attachments.length) return;
    const client = this.hub.client;
    const selection = this.selection();
    if (!client || !selection || this.sending || this.pendingID) {
      restore();
      this.error(
        this.sending
          ? 'The previous message is still being sent. Your message was not sent.'
          : 'OpenCode is not ready yet. Your message was not sent.',
      );
      return;
    }
    const queueing = this.busy && !!this.session;
    // A follow-up runs on whatever the running chat uses; switching now would change the running turn.
    const model = queueing ? (this.session!.model ?? selection.model) : selection.model;
    const agent = queueing ? this.session!.agent : selection.agent?.id;
    if (!model) {
      restore();
      this.error('No model is available. Pick a model before sending.');
      return;
    }
    const attachments = [...this.attachments];
    this.sending = true;
    try {
      let session = this.session;
      if (!session) {
        const created = await client.session.create({ ...(agent ? { agent } : {}), model, ...this.hub.location() });
        session = { id: created.id, title: created.title, agent: created.agent ?? agent, model: created.model ?? model };
        this.session = session;
        this.generation++;
        this.hub.parents.set(session.id, undefined);
        this.onTitle(session.title);
      } else if (!queueing) {
        if (agent && agent !== session.agent) {
          await client.session.switchAgent({ sessionID: session.id, agent });
          session.agent = agent;
        }
        if (!sameRef(model, session.model)) {
          await client.session.switchModel({ sessionID: session.id, model });
          session.model = model;
        }
      }
      this.pickedAgent = undefined;
      this.busy = true;
      this.revision++;
      this.attachments = [];
      this.postState();
      this.hub.ui.log(`send ${session.id} model=${formatRef(model)} agent=${agent ?? '-'}`);
      await client.session.prompt({
        sessionID: session.id,
        text: trimmed,
        files: attachments.map(({ name, uri }) => ({ name, uri })),
        metadata: { ignition: { requested: formatRef(model) } },
        ...(queueing ? { delivery: 'queue' as const } : {}),
      });
      this.revision++;
    } catch (error) {
      if (!queueing) this.busy = false;
      this.attachments = [...attachments, ...this.attachments.filter((entry) => !attachments.includes(entry))];
      restore();
      this.fail('The message was not sent', error);
    } finally {
      this.sending = false;
      this.postState();
    }
  }

  async stop(): Promise<void> {
    if (!this.hub.client || !this.session) return;
    try {
      await this.hub.client.session.interrupt({ sessionID: this.session.id });
    } catch (error) {
      this.fail('Could not stop the response', error);
    }
  }

  // --- events -----------------------------------------------------------------------

  /** Events already filtered to this chat's session. */
  onEvent(type: string, data: any): void {
    // Counted even before the first load finishes, so that load is repeated.
    this.revision++;
    const session = this.session;
    if (!session) return;
    switch (type) {
      case 'session.execution.started':
        this.busy = true;
        break;
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted':
        this.busy = false;
        this.flush();
        // Reconcile with what OpenCode stored, in case any streamed event was missed.
        void this.open(session.id);
        break;
      case 'session.renamed':
        session.title = data.title;
        this.onTitle(data.title);
        break;
      case 'session.deleted':
        this.reset();
        if (!this.hub.deleting.has(session.id)) this.hub.ui.notify('This chat was deleted elsewhere.');
        return;
      case 'session.agent.selected':
        session.agent = data.agent;
        break;
      case 'session.model.selected':
        session.model = data.model;
        break;
      case 'session.inbox.enqueued':
        if (data.item?.type !== 'user') return;
        this.queued.set(data.inboxID, { text: data.item.payload.text, payload: data.item.payload });
        break;
      case 'session.inbox.cancelled':
        this.queued.delete(data.inboxID);
        break;
      case 'session.inbox.delivered': {
        const entry = this.queued.get(data.inboxID);
        this.queued.delete(data.inboxID);
        if (entry) this.postItem(this.transcript.upsert(userItem(data.inboxID, entry.payload)));
        break;
      }
      default: {
        const changed = this.transcript.apply(type, data);
        if (changed) this.postItem(changed);
        return;
      }
    }
    this.postState();
  }

  // --- webview ----------------------------------------------------------------------

  async handle(message: WebviewMessage): Promise<void> {
    try {
      await this.dispatch(message);
    } catch (error) {
      this.fail('Something went wrong', error);
    }
  }

  private async dispatch(message: WebviewMessage): Promise<void> {
    const { ui, client } = this.hub;
    switch (message.type) {
      case 'ready':
        this.postTranscript();
        this.postState();
        return;
      case 'send':
        return this.send(String(message.text));
      case 'stop':
        return this.stop();
      case 'pickAgent':
        return this.pickAgent();
      case 'pickModel':
        return this.pickModel();
      case 'pickVariant':
        return this.pickVariant();
      case 'attach':
      case 'mention': {
        const chosen = await ui.chooseAttachments(message.type === 'attach' ? 'menu' : 'mention');
        this.addAttachments(chosen);
        this.post({ type: 'focus' });
        // Nothing picked: the user meant a literal `@`, as in `@types/node`.
        if (message.type === 'mention' && !chosen.length) this.post({ type: 'typed', text: '@' });
        return;
      }
      case 'attachData': {
        const url = String(message.dataUrl);
        if (!url.startsWith('data:') || url.length > MAX_DATA_URL) {
          this.error('That file is too large to attach (8 MB limit).');
          return;
        }
        return this.addAttachments([{ name: String(message.name).slice(0, 200), uri: url }]);
      }
      case 'removeAttachment':
        this.attachments = this.attachments.filter((entry) => entry.id !== message.id);
        return this.postState();
      case 'removeQueued':
        if (!client || !this.session) return;
        await client.session.inbox.cancel({ sessionID: this.session.id, inboxID: message.id });
        this.queued.delete(message.id);
        return this.postState();
      case 'loadEarlier':
        return this.loadEarlier();
      case 'copy':
        return ui.copy(String(message.text));
      case 'copyResponse':
        return this.copyResponse(message.itemID);
      case 'insert':
        return ui.insert(String(message.text));
      case 'openFile':
        return ui.openFile(String(message.path));
      case 'openLink':
        if (/^https?:\/\//i.test(message.url)) await ui.openLink(message.url);
        return;
      // Replies are accepted only for requests this tab is showing.
      case 'permissionReply': {
        const shown = this.state().permissions.some((request) => request.id === message.requestID);
        if (!shown || !['once', 'always', 'reject'].includes(message.decision)) return;
        if (!client) return this.error('OpenCode is not connected.');
        await client.permission.reply({
          sessionID: message.sessionID,
          requestID: message.requestID,
          decision: message.decision,
        });
        return this.hub.refreshRequests();
      }
      case 'formReply':
      case 'formCancel': {
        if (!this.state().forms.some((form) => form.id === message.formID)) return;
        if (!client) return this.error('OpenCode is not connected.');
        const target = { sessionID: message.sessionID, formID: message.formID };
        if (message.type === 'formReply') await client.session.form.reply({ ...target, answer: message.answer });
        else await client.session.form.cancel(target);
        return this.hub.refreshRequests();
      }
      case 'retry':
        return;
    }
  }

  async copyResponse(itemID?: string): Promise<void> {
    const markdown = this.transcript.responseMarkdown(itemID);
    if (!markdown) return this.hub.ui.notify('There is no response to copy yet.');
    await this.hub.ui.copy(markdown);
  }

  dispose(): void {
    clearTimeout(this.flushTimer);
  }
}
