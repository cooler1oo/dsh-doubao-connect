/**
 * Public barrel for the pure catalog domain layer (`src/domain/catalog/`).
 *
 * Zero Node I/O.
 *
 * @module dsh-doubao-connect/domain/catalog
 */

export {
  DEFAULT_REASONING_LEVEL_ID,
  DEEP_THINK_OFF,
  DEEP_THINK_ON,
  DOUBAO_REASONING_LEVELS,
  findReasoningLevel,
  ladderOf,
  levelIdOf,
  needDeepThinkValue,
  reasoningLevelOf,
  resolveReasoningLevel,
  thinkingLevelMap,
  type DoubaoReasoningLevel,
  type DoubaoReasoningLevelId,
  type ResolvedReasoningLevel,
} from './reasoning.ts'

export {
  buildStaticModels,
  CHAT_AGENT_MODE,
  CREATION_BLOCK_TYPE,
  DEFAULT_IMAGE_MODEL_NAME,
  DOUBAO_CONTEXT_WINDOW,
  DOUBAO_DEFAULT_MODEL_ID,
  DOUBAO_IMAGE_MODEL_ID,
  DOUBAO_MAX_TOKENS,
  DOUBAO_MODELS,
  DOUBAO_PROVIDER,
  DOUBAO_PROVIDER_DISPLAY_NAME,
  DOUBAO_SKILLS,
  DOUBAO_UNAVAILABLE_MODELS,
  inputModalitiesOf,
  inputSkillOf,
  isImageModelId,
  NO_THINKING_MODEL_IDS,
  SKILL_CARRIER_MODEL_ID,
  supportsReasoning,
  TASK_AGENT_MODE,
  TASK_MODE_PREFIX,
  TASK_RUNTIME_CLOUD_VM,
  TASK_RUNTIME_LOCAL_PC,
  TASK_SANDBOX_AUTH_ALLOW_ALL,
  type DiscoveredDoubaoModel,
  type DiscoveredEntry,
  type DoubaoCatalogEntry,
  type DoubaoModelInfo,
  type DoubaoModelRate,
  type DoubaoReasoningOption,
  type DoubaoSkillName,
} from './static-catalog.ts'

export {
  discoverDoubaoModels,
  doubaoCatalogEntries,
  enabledModelsOf,
  findDoubaoModel,
  isKnownModelId,
  isTaskModel,
  mergeDiscoveredModels,
  ModelRegistry,
  resolveModelRequest,
  type ResolvedModelRequest,
  type ResolveRequestInput,
} from './model-registry.ts'
