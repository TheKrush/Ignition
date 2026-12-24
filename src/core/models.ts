// Pure model-selection rules. What `resolveSelection` returns is exactly what gets
// sent to OpenCode, so the picker label can never disagree with the submitted model.

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface CatalogModel {
  providerID: string;
  providerName: string;
  /** Catalog id. It can be an alias for a different upstream model. */
  id: string;
  /** The id sent upstream by the provider. */
  modelID: string;
  name: string;
  variants: string[];
}

export interface CatalogAgent {
  id: string;
  name: string;
  description?: string;
  model?: ModelRef;
  mode: 'primary' | 'subagent' | 'all';
  hidden: boolean;
}

export interface Catalog {
  models: CatalogModel[];
  /** OpenCode lists the default agent first. */
  agents: CatalogAgent[];
  serverDefault?: ModelRef;
}

export type ModelSource = 'picked' | 'session' | 'agent' | 'recent' | 'default';

export interface SelectionInput {
  catalog: Catalog;
  /** The open session, if any. */
  session?: { agent?: string; model?: ModelRef };
  /** Agent the user picked in this chat. */
  pickedAgent?: string;
  /** Model the user picked in this chat. */
  pickedModel?: ModelRef;
  /** Remembered choices, used only to start a new chat. */
  lastAgent?: string;
  lastModel?: ModelRef;
}

export interface Selection {
  agent?: CatalogAgent;
  model?: ModelRef;
  source?: ModelSource;
  warnings: string[];
  /** Set when an explicit choice (a pick, or the model an agent pins) is not in the catalog. Nothing is substituted. */
  unavailable?: ModelRef;
  /** Set when the agent the user picked is gone. Another one could carry other permissions. */
  unavailableAgent?: string;
}

export function modelKey(ref: ModelRef): string {
  return `${ref.providerID}/${ref.id}`;
}

export function formatRef(ref: ModelRef): string {
  return ref.variant && ref.variant !== 'default' ? `${modelKey(ref)}#${ref.variant}` : modelKey(ref);
}

/** OpenCode treats a missing variant and `default` as the same thing. */
export function sameRef(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
  if (!a || !b) return false;
  return a.providerID === b.providerID && a.id === b.id && (a.variant ?? 'default') === (b.variant ?? 'default');
}

export function findModel(catalog: Catalog, ref: ModelRef): CatalogModel | undefined {
  return catalog.models.find((model) => model.providerID === ref.providerID && model.id === ref.id);
}

export function selectableAgents(catalog: Catalog): CatalogAgent[] {
  return catalog.agents.filter((agent) => agent.mode !== 'subagent' && !agent.hidden);
}

/** A copy of `ref` carrying a variant only when the model really offers it. */
export function cleanRef(catalog: Catalog, ref: ModelRef): ModelRef {
  const variant = ref.variant;
  const offered = variant && variant !== 'default' && findModel(catalog, ref)?.variants.includes(variant);
  return offered ? { providerID: ref.providerID, id: ref.id, variant } : { providerID: ref.providerID, id: ref.id };
}

export function resolveSelection(input: SelectionInput): Selection {
  const selection = resolve(input);
  const offered = (id: string) => selectableAgents(input.catalog).some((agent) => agent.id === id);
  const picked = input.pickedAgent;
  // A remembered agent is only a convenience, but which one stands in for it is said.
  if (!input.session && !picked && input.lastAgent && !offered(input.lastAgent)) {
    selection.warnings.push(`Your last agent ${input.lastAgent} is not available, so ${selection.agent?.name ?? 'no agent'} is selected.`);
  }
  if (!picked || offered(picked)) return selection;
  selection.warnings.push(`Agent ${picked} is not available. Pick another agent.`);
  return { ...selection, unavailableAgent: picked };
}

function resolve(input: SelectionInput): Selection {
  const { catalog, session, pickedModel } = input;
  const warnings: string[] = [];
  const selectable = selectableAgents(catalog);
  const remembered = !session ? selectable.find((agent) => agent.id === input.lastAgent)?.id : undefined;
  const agentID = input.pickedAgent ?? session?.agent ?? remembered ?? selectable[0]?.id;
  const agent = catalog.agents.find((candidate) => candidate.id === agentID);
  const sessionAgentID = session?.agent ?? selectable[0]?.id;
  const agentChanged = !!session && !!input.pickedAgent && input.pickedAgent !== sessionAgentID;

  const fromCatalog = (ref: ModelRef, source: ModelSource): Selection => {
    const model = cleanRef(catalog, ref);
    if (ref.variant && ref.variant !== 'default' && !model.variant) {
      warnings.push(`Reasoning variant "${ref.variant}" is not offered by ${modelKey(ref)}.`);
    }
    return { agent, model, source, warnings };
  };

  /** A choice the user or an agent made on purpose: if it is gone, say so rather than use something else. */
  const explicit = (ref: ModelRef | undefined, source: ModelSource, what: string): Selection | undefined => {
    if (!ref) return undefined;
    if (findModel(catalog, ref)) return fromCatalog(ref, source);
    warnings.push(`${what} ${formatRef(ref)} is not available. Pick another model.`);
    return { agent, source, warnings, unavailable: ref };
  };

  /** What the chat already uses stays visible even when the catalog does not list it. */
  const fromSession = (): Selection | undefined => {
    const ref = session?.model;
    if (!ref) return undefined;
    if (findModel(catalog, ref)) return fromCatalog(ref, 'session');
    warnings.push(`This chat's model ${formatRef(ref)} is not in the model list.`);
    return { agent, model: ref, source: 'session', warnings };
  };

  /** A convenience (last used, server default): it may be skipped when it is gone. */
  const fallback = (ref: ModelRef | undefined, source: ModelSource, what: string): Selection | undefined => {
    if (!ref) return undefined;
    if (findModel(catalog, ref)) return fromCatalog(ref, source);
    warnings.push(`${what} ${formatRef(ref)} is not available.`);
    return undefined;
  };

  return (
    explicit(pickedModel, 'picked', 'Picked model') ??
    (agentChanged ? undefined : fromSession()) ??
    explicit(agent?.model, 'agent', `Agent ${agent?.name ?? ''}'s model`) ??
    // A newly chosen agent with no pinned model keeps the chat's current model.
    (agentChanged ? fromSession() : undefined) ??
    fallback(input.lastModel, 'recent', 'Last used model') ??
    fallback(catalog.serverDefault, 'default', 'Default model') ?? { agent, warnings }
  );
}

export function describeSource(selection: Selection): string {
  switch (selection.source) {
    case 'picked':
      return 'your pick';
    case 'session':
      return 'this chat';
    case 'agent':
      return `from agent ${selection.agent?.name ?? ''}`.trim();
    case 'recent':
      return 'last used';
    case 'default':
      return 'OpenCode default';
    default:
      return '';
  }
}

/** Human label for a model reference, falling back to the raw id. */
export function modelLabel(catalog: Catalog | undefined, ref: ModelRef): string {
  const name = (catalog && findModel(catalog, ref)?.name) || modelKey(ref);
  return ref.variant && ref.variant !== 'default' ? `${name} (${ref.variant})` : name;
}

/** Full routing detail, including the upstream id behind an alias. */
export function modelDetail(catalog: Catalog, ref: ModelRef): string {
  const upstream = findModel(catalog, ref)?.modelID;
  return upstream && upstream !== ref.id ? `${formatRef(ref)} -> ${upstream}` : formatRef(ref);
}

export interface PickerSection {
  kind: 'favorite' | 'recent' | 'provider';
  label: string;
  models: CatalogModel[];
}

/**
 * What the model picker lists, optionally for one provider. Favorites lead and also stay in their
 * provider's group; recent picks that are not favorites are listed once, under Recent.
 * `recent` is newest first. Every entry is a catalog model, so picking it submits exactly it.
 */
export function pickerSections(
  catalog: Catalog,
  favorites: readonly string[],
  recent: readonly string[],
  providerID?: string,
): PickerSection[] {
  const models = catalog.models.filter((model) => !providerID || model.providerID === providerID);
  const starred = new Set(favorites);
  const top = models
    .filter((model) => starred.has(modelKey(model)))
    .sort((a, b) => a.name.localeCompare(b.name) || a.providerName.localeCompare(b.providerName) || modelKey(a).localeCompare(modelKey(b)));
  const lately = recent.filter((key) => !starred.has(key)).flatMap((key) => models.filter((model) => modelKey(model) === key));
  const listed = new Set(lately.map(modelKey));
  const providers = new Map<string, PickerSection>();
  for (const model of models) {
    if (listed.has(modelKey(model))) continue;
    const group = providers.get(model.providerID) ?? { kind: 'provider' as const, label: model.providerName, models: [] };
    group.models.push(model);
    providers.set(model.providerID, group);
  }
  return [
    ...(top.length ? [{ kind: 'favorite' as const, label: 'Favorites', models: top }] : []),
    ...(lately.length ? [{ kind: 'recent' as const, label: 'Recent', models: lately }] : []),
    ...providers.values(),
  ];
}
