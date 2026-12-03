/**
 * Thin compatibility facade over `src/domain/catalog/` and
 * `src/infra/discovery/image-overlay.ts`.
 *
 * Keeps existing root-level imports working during expand-contract migration
 * while `src/domain/catalog/` remains 100% pure (zero Node I/O).
 *
 * @module dsh-doubao-connect/catalog
 */
import {
  buildStaticModels,
  discoverDoubaoModels as domainDiscoverDoubaoModels,
  doubaoCatalogEntries as domainDoubaoCatalogEntries,
  enabledModelsOf as domainEnabledModelsOf,
  findDoubaoModel as domainFindDoubaoModel,
  isTaskModel as domainIsTaskModel,
  type DiscoveredDoubaoModel,
  type DoubaoCatalogEntry,
  type DoubaoModelInfo,
} from './domain/catalog/index.ts'
import { DOUBAO_IMAGE_MODEL_NAME } from './infra/discovery/image-overlay.ts'

export {
  buildStaticModels,
  CHAT_AGENT_MODE,
  CREATION_BLOCK_TYPE,
  DEEP_THINK_OFF,
  DEEP_THINK_ON,
  DEFAULT_IMAGE_MODEL_NAME,
  DEFAULT_REASONING_LEVEL_ID,
  DOUBAO_CONTEXT_WINDOW,
  DOUBAO_DEFAULT_MODEL_ID,
  DOUBAO_IMAGE_MODEL_ID,
  DOUBAO_MAX_TOKENS,
  DOUBAO_PROVIDER,
  DOUBAO_PROVIDER_DISPLAY_NAME,
  DOUBAO_REASONING_LEVELS,
  DOUBAO_SKILLS,
  DOUBAO_UNAVAILABLE_MODELS,
  findReasoningLevel,
  inputModalitiesOf,
  inputSkillOf,
  isImageModelId,
  isKnownModelId,
  ladderOf,
  levelIdOf,
  mergeDiscoveredModels,
  ModelRegistry,
  needDeepThinkValue,
  NO_THINKING_MODEL_IDS,
  reasoningLevelOf,
  resolveModelRequest,
  resolveReasoningLevel,
  SKILL_CARRIER_MODEL_ID,
  supportsReasoning,
  TASK_AGENT_MODE,
  TASK_MODE_PREFIX,
  TASK_RUNTIME_CLOUD_VM,
  TASK_RUNTIME_LOCAL_PC,
  TASK_SANDBOX_AUTH_ALLOW_ALL,
  thinkingLevelMap,
  type DiscoveredDoubaoModel,
  type DiscoveredEntry,
  type DoubaoCatalogEntry,
  type DoubaoModelInfo,
  type DoubaoModelRate,
  type DoubaoReasoningLevel,
  type DoubaoReasoningLevelId,
  type DoubaoReasoningOption,
  type DoubaoSkillName,
  type ResolvedModelRequest,
  type ResolvedReasoningLevel,
  type ResolveRequestInput,
} from './domain/catalog/index.ts'

export { DOUBAO_IMAGE_MODEL_NAME }

/** Static fallback catalog enriched with the `image-models.json` label overlay. */
export const DOUBAO_MODELS: readonly DoubaoModelInfo[] = buildStaticModels(DOUBAO_IMAGE_MODEL_NAME)

export function isTaskModel(
  id: string | undefined,
  models: readonly DoubaoModelInfo[] = DOUBAO_MODELS,
): boolean {
  return domainIsTaskModel(id, models)
}

export function findDoubaoModel(
  id: string | undefined,
  models: readonly DoubaoModelInfo[] = DOUBAO_MODELS,
): DoubaoModelInfo {
  return domainFindDoubaoModel(id, models)
}

export function discoverDoubaoModels(
  models: readonly DoubaoModelInfo[] = DOUBAO_MODELS,
): DiscoveredDoubaoModel[] {
  return domainDiscoverDoubaoModels(models)
}

export function enabledModelsOf(
  enabledIds: readonly string[] | undefined,
  models: readonly DoubaoModelInfo[] = DOUBAO_MODELS,
): DoubaoModelInfo[] {
  return domainEnabledModelsOf(enabledIds, models)
}

export function doubaoCatalogEntries(
  models: readonly DoubaoModelInfo[] = DOUBAO_MODELS,
): DoubaoCatalogEntry[] {
  return domainDoubaoCatalogEntries(models)
}