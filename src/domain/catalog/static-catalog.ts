/**
 * Static Doubao model catalog constants, protocol enums, and domain types.
 *
 * Pure domain module: zero Node I/O. Any disk overlay (such as `image-models.json`)
 * is read in `src/infra/discovery/` and injected into `ModelRegistry`.
 *
 * @module dsh-doubao-connect/domain/catalog/static-catalog
 */

/** Provider route id this bundle owns. */
export const DOUBAO_PROVIDER = 'dsh-doubao-connect'

/** Shown in the DSH model picker. */
export const DOUBAO_PROVIDER_DISPLAY_NAME = '豆包（Doubao Connect）'

/** Context window advertised to DSH (fits under Doubao's 262,144-byte body ceiling). */
export const DOUBAO_CONTEXT_WINDOW = 128_000

/** Modest output ceiling so compaction headroom stays safe. */
export const DOUBAO_MAX_TOKENS = 8_192

/** `option.agent_mode` / `ext.agent_mode`: 2 = 普通对话, 1 = 工作任务 (`TaskMode`). */
export const CHAT_AGENT_MODE = 2
export const TASK_AGENT_MODE = 1

/** Which machine runs a 「工作任务」: 1 = Cloud VM, 2 = Local PC. */
export const TASK_RUNTIME_CLOUD_VM = 1
export const TASK_RUNTIME_LOCAL_PC = 2

/** Sandbox authorisation level (`2` = 「全部允许」). */
export const TASK_SANDBOX_AUTH_ALLOW_ALL = 2

/** Name prefix the desktop client attaches to 「工作任务」 models. */
export const TASK_MODE_PREFIX = '工作任务'

/** Doubao skill table (`ext.input_skill`). */
export const DOUBAO_SKILLS = {
  freeChat: 0,
  write: 2,
  imageGen: 3,
  search: 4,
  translate: 5,
  read: 6,
  webpage: 7,
  deepSearch: 8,
  musicGen: 9,
  edu: 11,
  codeInterpreter: 13,
  codeAssistant: 16,
  videoGeneration: 17,
  aiPPT: 18,
} as const

export type DoubaoSkillName = keyof typeof DOUBAO_SKILLS

/** The `ext.input_skill` JSON string for a skill; `undefined` means plain chat. */
export function inputSkillOf(skill: DoubaoSkillName | undefined): string | undefined {
  if (skill === undefined || skill === 'freeChat') return undefined
  const type = DOUBAO_SKILLS[skill]
  return JSON.stringify({ skill_id: String(type), skill_type: type, variables: {} })
}

/** `block_type` of a creation (image-generation) block. */
export const CREATION_BLOCK_TYPE = 2074

/** DSH-side capability alias for Seedream image generation (`input_skill: imageGen`). */
export const DOUBAO_IMAGE_MODEL_ID = 'image-gen'

/** Default display name for the image-gen alias when no disk overlay is injected. */
export const DEFAULT_IMAGE_MODEL_NAME = '豆包 生图（Seedream 5.5）'

/** The chat model a skill turn rides on: the app's own default. */
export const SKILL_CARRIER_MODEL_ID = '0'

/** A menu tag stating a billing multiplier or campaign label (display only). */
export interface DoubaoModelRate {
  text: string
  kind: 'ratio' | 'promo'
}

/** One selectable thinking level declared by the client menu for a single model. */
export interface DoubaoReasoningOption {
  level: number
  name: string
}

export interface DoubaoModelInfo {
  id: string
  name: string
  badge?: string
  reasoning: boolean
  /** True when the model runs in `TaskMode` (`mode_id: "3"`, `agent_mode: 1`). */
  taskMode?: boolean
  rate?: DoubaoModelRate
  reasoningOptions?: readonly DoubaoReasoningOption[]
}

/** Raw model entry parsed from online `brief_list`, Desktop Preferences, or IndexedDB. */
export interface DiscoveredEntry {
  key: string
  name: string
  taskOnly: boolean
  mode?: string
  rate?: DoubaoModelRate
  reasoningOptions?: DoubaoReasoningOption[]
}

/** Entries as pi-ai-shaped descriptors for host model discovery. */
export interface DiscoveredDoubaoModel {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  inputModalities: ('text' | 'image')[]
  reasoning: boolean
}

/** One catalog entry as the settings card checklist consumes it. */
export interface DoubaoCatalogEntry {
  id: string
  name: string
  badge: string | null
  rate: DoubaoModelRate | null
  reasoningLevels: Array<{ id: string; name: string; level: number; verified: boolean }>
  isNew: boolean
}

/** Entries that exist in the desktop app but are deliberately withheld. */
export const DOUBAO_UNAVAILABLE_MODELS: readonly { id: string; name: string; reason: string }[] = [
  { id: '4', name: '豆包 2.1 Turbo（即将下线）', reason: '客户端已用「即将下线」标注，不引导用户选择' },
]

/** Default model when a request names none (`豆包 快速`). */
export const DOUBAO_DEFAULT_MODEL_ID = '0'

/** Models measured to never think, regardless of menu declaration. */
export const NO_THINKING_MODEL_IDS: ReadonlySet<string> = new Set(['0'])

/** Whether a model can think, by measurement rather than menu declaration. */
export function supportsReasoning(id: string): boolean {
  return !NO_THINKING_MODEL_IDS.has(id)
}

/** Input modalities accepted by a model (all 19 live-tested entries accept images). */
export function inputModalitiesOf(_model: DoubaoModelInfo): ('text' | 'image')[] {
  return ['text', 'image']
}

/** True when `id` refers to the DSH-side image generation alias (with or without prefix). */
export function isImageModelId(id: string | undefined): boolean {
  if (id === undefined) return false
  const normalised = id.trim().toLowerCase()
  return normalised === DOUBAO_IMAGE_MODEL_ID || normalised.endsWith(`/${DOUBAO_IMAGE_MODEL_ID}`)
}

/** Build the static fallback catalog with an optional image-gen label overlay. */
export function buildStaticModels(imageModelName: string = DEFAULT_IMAGE_MODEL_NAME): readonly DoubaoModelInfo[] {
  return [
    { id: '0', name: '豆包 快速', reasoning: false },
    { id: '3', name: '豆包 2.1 Turbo', badge: '专家', reasoning: true },
    { id: 'seed-lite-7b', name: '豆包 2.1 Lite', badge: '工作任务', reasoning: true, taskMode: true },
    { id: '5', name: '豆包 2.1 Pro', badge: '工作任务', reasoning: true, taskMode: true },
    { id: '9', name: '自动', badge: '工作任务', reasoning: true, taskMode: true },
    { id: DOUBAO_IMAGE_MODEL_ID, name: imageModelName, reasoning: true },
  ]
}

/** Pure static catalog (uses `DEFAULT_IMAGE_MODEL_NAME`; zero disk I/O). */
export const DOUBAO_MODELS: readonly DoubaoModelInfo[] = buildStaticModels()
