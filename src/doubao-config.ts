/**
 * Persisted settings for the Doubao plugin.
 *
 * Field names, defaults, and pure accessors are shared via `src/shared/` so
 * host and browser never drift apart (notably `toolEmulation` defaulting to `true`).
 *
 * @module dsh-doubao-connect/config
 */
import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_PROFILE_DIR,
  DEFAULT_TOOL_EMULATION,
  DOUBAO_ENABLED_MODELS_FIELD,
  DOUBAO_PROFILE_DIR_FIELD,
  DOUBAO_TOOL_EMULATION_FIELD,
  enabledModelIdsOf,
  profileDirOf,
  toolEmulationOf,
} from './shared/index.ts'

/** The settings field holding the ticked model ids. */
export const ENABLED_MODEL_IDS_FIELD = DOUBAO_ENABLED_MODELS_FIELD

/** Shape of this plugin's settings. */
export interface DoubaoSettings {
  /**
   * Catalog ids the user has ticked.
   *
   * Defaults to `[]` in the schemastery schema (which has no `.optional()`
   * without collapsing to nullable); `enabledIdsOf` preserves `undefined` vs `[]`
   * when reading raw snapshots.
   */
  enabledModelIds: string[]
  /**
   * Simulate tool calling in the prompt so Doubao can drive the Harness tools.
   *
   * ON by default (`DEFAULT_TOOL_EMULATION = true`).
   */
  toolEmulation: boolean
  /**
   * Absolute path to the Doubao profile, or `''` for "detect it yourself".
   */
  profileDir: string
}

/** The settings field holding the tool-emulation switch. */
export const TOOL_EMULATION_FIELD = DOUBAO_TOOL_EMULATION_FIELD

/** The settings field holding a manually chosen profile directory. */
export const PROFILE_DIR_FIELD = DOUBAO_PROFILE_DIR_FIELD

export { profileDirOf, toolEmulationOf }

/** Whether the user has ever saved a selection (i.e. the field is not absent). */
export function isConfigured(config: unknown): boolean {
  return enabledIdsOf(config) !== undefined
}

function asVolatile<T>(schema: T): T {
  const candidate = schema as unknown as { volatile?: () => T }
  return typeof candidate.volatile === 'function' ? candidate.volatile() : schema
}

export const Config: z<DoubaoSettings> = z.object({
  enabledModelIds: asVolatile(z.array(z.string()).default([]))
    .description('Catalog ids enabled in the DSH model picker. Doubao routes upstream by content, so this selects which entries are offered, never which model answers. Empty means "not yet configured" and serves the whole catalog.'),
  toolEmulation: asVolatile(z.boolean().default(DEFAULT_TOOL_EMULATION))
    .description('使用提示词模拟工具调用（OpenAI tools → doubao-tool 围栏 → tool_calls），让豆包及客户端接入的第三方模型能驱动 Harness 的本地工具。默认开启。'),
  profileDir: asVolatile(z.string().default(DEFAULT_PROFILE_DIR))
    .description('豆包客户端 User Data 目录。留空表示自动探测（%LOCALAPPDATA%、%APPDATA%、运行中客户端的 --user-data-dir、全盘扫描）。只有当豆包把数据放在自动探测找不到的位置时才需要填。'),
})

/**
 * The ticked ids, or `undefined` when the field is ABSENT.
 *
 * Strictly distinguishes `undefined` (never configured) from `[]` (explicitly empty).
 */
export const enabledIdsOf = enabledModelIdsOf

/**
 * The ids the adapter should filter by, or `undefined` for "serve everything".
 *
 * Normalises the schemastery default (`[]`, meaning not-yet-configured) into
 * the `undefined` that `enabledModelsOf` reads as "serve the whole catalog".
 */
export function effectiveIds(config: unknown): string[] | undefined {
  const ids = enabledIdsOf(config)
  if (ids === undefined || ids.length === 0) return undefined
  return ids
}