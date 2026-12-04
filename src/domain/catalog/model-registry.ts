/**
 * `ModelRegistry` — single source of truth for the Doubao model catalog,
 * `EnabledModels` filtering, `TaskMode` detection, and inbound request routing.
 *
 * Pure domain module: zero Node I/O. Discovery data is pushed in from
 * `src/infra/discovery/`.
 *
 * @module dsh-doubao-connect/domain/catalog/model-registry
 */
import {
  DOUBAO_REASONING_LEVELS,
  levelIdOf,
  reasoningLevelOf,
  resolveReasoningLevel,
  thinkingLevelMap,
  type DoubaoReasoningLevelId,
} from './reasoning.ts'
import {
  buildStaticModels,
  DEFAULT_IMAGE_MODEL_NAME,
  DOUBAO_CONTEXT_WINDOW,
  DOUBAO_DEFAULT_MODEL_ID,
  DOUBAO_IMAGE_MODEL_ID,
  DOUBAO_MAX_TOKENS,
  DOUBAO_MODELS,
  DOUBAO_UNAVAILABLE_MODELS,
  inputModalitiesOf,
  isImageModelId,
  SKILL_CARRIER_MODEL_ID,
  supportsReasoning,
  TASK_MODE_PREFIX,
  type DiscoveredDoubaoModel,
  type DiscoveredEntry,
  type DoubaoCatalogEntry,
  type DoubaoModelInfo,
  type DoubaoSkillName,
} from './static-catalog.ts'

/** Inbound OpenAI-shaped knobs translated by `ModelRegistry.resolveRequest`. */
export interface ResolveRequestInput {
  model?: string | undefined
  reasoningEffort?: string | null | undefined
  /** Optional `DSH_DOUBAO_CONNECT_DEEP_THINK` env value (`'0'` disables chat deepThink). */
  deepThinkEnv?: string | undefined
}

/** Upstream routing knobs produced by `ModelRegistry.resolveRequest`. */
export interface ResolvedModelRequest {
  modelKey?: string
  reasoningLevel?: DoubaoReasoningLevelId
  skill?: DoubaoSkillName
  deepThink?: boolean
  taskMode?: boolean
}

/** True when the key is a catalog entry this release knows by name. */
export function isKnownModelId(id: string | undefined): boolean {
  return id !== undefined && DOUBAO_MODELS.some((model) => model.id === id)
}

/** True when `id` is a `TaskMode` model in `models` (defaults to static catalog). */
export function isTaskModel(
  id: string | undefined,
  models: readonly DoubaoModelInfo[] = DOUBAO_MODELS,
): boolean {
  if (id === undefined) return false
  return models.some((model) => model.id === id && model.taskMode === true)
    || DOUBAO_MODELS.some((model) => model.id === id && model.taskMode === true)
}

/**
 * Look up a model entry, falling back to the default when `id` is `undefined`,
 * or returning a synthetic passthrough descriptor for an unknown discovered key.
 */
export function findDoubaoModel(
  id: string | undefined,
  models: readonly DoubaoModelInfo[] = DOUBAO_MODELS,
): DoubaoModelInfo {
  if (id === undefined) {
    return models.find((model) => model.id === DOUBAO_DEFAULT_MODEL_ID)
      ?? DOUBAO_MODELS.find((model) => model.id === DOUBAO_DEFAULT_MODEL_ID)!
  }
  const known = models.find((model) => model.id === id)
    ?? DOUBAO_MODELS.find((model) => model.id === id)
  if (known !== undefined) return known
  return { id, name: id, reasoning: true }
}

/**
 * Filter the catalog by `EnabledModels`:
 *   - `undefined` -> never configured -> return all models
 *   - `[]`        -> user explicitly deselected all -> return `[]`
 *   - `string[]`  -> return only models whose id is in `enabledIds`
 */
export function enabledModelsOf(
  enabledIds: readonly string[] | undefined,
  models: readonly DoubaoModelInfo[] = DOUBAO_MODELS,
): DoubaoModelInfo[] {
  if (enabledIds === undefined) return [...models]
  if (enabledIds.length === 0) return []
  const wanted = new Set(enabledIds)
  return models.filter((model) => wanted.has(model.id))
}

/** Publish a model list as pi-ai discovery descriptors. */
export function discoverDoubaoModels(
  models: readonly DoubaoModelInfo[] = DOUBAO_MODELS,
): DiscoveredDoubaoModel[] {
  return models.map((model) => ({
    id: model.id,
    name: model.badge === undefined ? model.name : `${model.name} · ${model.badge}`,
    contextWindow: DOUBAO_CONTEXT_WINDOW,
    maxTokens: DOUBAO_MAX_TOKENS,
    inputModalities: inputModalitiesOf(model),
    reasoning: model.reasoning,
  }))
}

/**
 * Project a model list into the checklist entries consumed by the settings card.
 *
 * `isNew` is true ONLY when the user already has a saved `EnabledModels` list
 * (`savedEnabledIds !== undefined`) AND the model is not in the shipped static
 * catalog AND not yet in `savedEnabledIds`. On first install (`undefined`),
 * `isNew` is always `false`.
 */
export function doubaoCatalogEntries(
  models: readonly DoubaoModelInfo[] = DOUBAO_MODELS,
  savedEnabledIds?: readonly string[],
): DoubaoCatalogEntry[] {
  return models.map((model) => ({
    id: model.id,
    name: model.name,
    badge: model.badge ?? null,
    rate: model.rate ?? null,
    isNew: savedEnabledIds !== undefined
      && !isKnownModelId(model.id)
      && !savedEnabledIds.includes(model.id),
    reasoningLevels: model.reasoning
      ? model.reasoningOptions !== undefined && model.reasoningOptions.length > 0
        ? model.reasoningOptions.map((option) => ({
          id: levelIdOf(option.level),
          name: option.name,
          level: option.level,
          verified: reasoningLevelOf(option.level)?.verified ?? false,
        }))
        : DOUBAO_REASONING_LEVELS.filter((level) => level.verified).map((level) => ({
          id: level.id,
          name: level.name,
          level: level.level,
          verified: level.verified,
        }))
      : [],
  }))
}

/**
 * Pure merge of raw discovered entries with the static fallback catalog.
 *
 * Returns `undefined` when no usable entries survived filtering so callers can
 * retain the static catalog.
 */
export function mergeDiscoveredModels(
  entries: readonly DiscoveredEntry[],
  imageModelName: string = DEFAULT_IMAGE_MODEL_NAME,
): DoubaoModelInfo[] | undefined {
  const unavailableIds = new Set(DOUBAO_UNAVAILABLE_MODELS.map((m) => m.id))
  const usable = entries.filter(
    (entry) => !unavailableIds.has(entry.key) && entry.key !== DOUBAO_IMAGE_MODEL_ID,
  )
  if (usable.length === 0) return undefined

  const staticCatalog = buildStaticModels(imageModelName)
  const seenKeys = new Set(usable.map((e) => e.key))
  const models: DoubaoModelInfo[] = [...usable]
    .sort((a, b) => {
      const an = Number(a.key)
      const bn = Number(b.key)
      const aNum = Number.isFinite(an)
      const bNum = Number.isFinite(bn)
      if (aNum && bNum) return an - bn
      if (aNum) return -1
      if (bNum) return 1
      return a.key.localeCompare(b.key)
    })
    .map((entry) => {
      const staticMatch = staticCatalog.find((m) => m.id === entry.key)
      const taskMode = entry.taskOnly || isTaskModel(entry.key)
      const badge = staticMatch?.badge ?? (taskMode ? TASK_MODE_PREFIX : undefined)
      return {
        id: entry.key,
        name: staticMatch?.name ?? entry.name,
        ...(badge !== undefined ? { badge } : {}),
        reasoning: supportsReasoning(entry.key),
        ...(taskMode ? { taskMode: true } : {}),
        ...(entry.rate !== undefined ? { rate: entry.rate } : {}),
        ...(entry.reasoningOptions !== undefined ? { reasoningOptions: entry.reasoningOptions } : {}),
      }
    })

  for (const staticModel of staticCatalog) {
    if (staticModel.id === DOUBAO_IMAGE_MODEL_ID) continue
    if (!seenKeys.has(staticModel.id)) {
      models.push({ ...staticModel })
    }
  }
  models.push({ id: DOUBAO_IMAGE_MODEL_ID, name: imageModelName, reasoning: false })
  return models
}

/**
 * Single-point inbound `(model, reasoningEffort) -> upstream knobs` translator.
 */
export function resolveModelRequest(
  input: ResolveRequestInput,
  models: readonly DoubaoModelInfo[] = DOUBAO_MODELS,
): ResolvedModelRequest {
  if (isImageModelId(input.model)) {
    return {
      modelKey: SKILL_CARRIER_MODEL_ID,
      skill: 'imageGen',
      deepThink: false,
    }
  }

  const resolved = resolveReasoningLevel(input.reasoningEffort)
  const taskModel = isTaskModel(input.model, models)
  const think = taskModel
    ? {}
    : {
        deepThink: resolved?.deepThink === false
          ? false
          : input.deepThinkEnv !== '0',
      }

  return {
    ...think,
    ...(input.model === undefined ? {} : { modelKey: input.model }),
    ...(resolved !== undefined && resolved.level !== undefined ? { reasoningLevel: resolved.id } : {}),
    ...(taskModel ? { taskMode: true } : {}),
  }
}

/**
 * Stateful domain registry holding the merged static + discovered model catalog.
 */
export class ModelRegistry {
  private imageModelName: string
  private discoveredModels: DoubaoModelInfo[] | undefined

  constructor(options: { imageModelName?: string | undefined; initialModels?: readonly DoubaoModelInfo[] | undefined } = {}) {
    this.imageModelName = options.imageModelName ?? DEFAULT_IMAGE_MODEL_NAME
    this.discoveredModels = options.initialModels !== undefined ? [...options.initialModels] : undefined
  }

  /** Replace the image-gen display label. */
  setImageModelName(name: string | undefined): void {
    this.imageModelName = name ?? DEFAULT_IMAGE_MODEL_NAME
  }

  /** Return the static fallback catalog with the current image-gen label. */
  staticModels(): DoubaoModelInfo[] {
    return [...buildStaticModels(this.imageModelName)]
  }

  /** Merge raw discovered entries and update the live catalog snapshot. */
  updateDiscovered(entries: readonly DiscoveredEntry[]): DoubaoModelInfo[] {
    this.discoveredModels = mergeDiscoveredModels(entries, this.imageModelName)
    return this.list()
  }

  /** Clear discovered models and revert to the static catalog. */
  reset(): void {
    this.discoveredModels = undefined
  }

  /** Current merged model catalog (discovered when available, else static). */
  list(): DoubaoModelInfo[] {
    return this.discoveredModels !== undefined ? [...this.discoveredModels] : this.staticModels()
  }

  findModel(id: string | undefined): DoubaoModelInfo {
    return findDoubaoModel(id, this.list())
  }

  isKnownModelId(id: string | undefined): boolean {
    return isKnownModelId(id)
  }

  isTaskModel(id: string | undefined): boolean {
    return isTaskModel(id, this.list())
  }

  enabledModels(enabledIds: readonly string[] | undefined): DoubaoModelInfo[] {
    return enabledModelsOf(enabledIds, this.list())
  }

  catalogEntries(savedEnabledIds?: readonly string[]): DoubaoCatalogEntry[] {
    return doubaoCatalogEntries(this.list(), savedEnabledIds)
  }

  discoverDescriptors(): DiscoveredDoubaoModel[] {
    return discoverDoubaoModels(this.list())
  }

  thinkingLevelMap(modelOrId: DoubaoModelInfo | string): Record<string, string | null> {
    const info = typeof modelOrId === 'string' ? this.findModel(modelOrId) : modelOrId
    return thinkingLevelMap(info)
  }

  resolveRequest(input: ResolveRequestInput): ResolvedModelRequest {
    return resolveModelRequest(input, this.list())
  }
}
