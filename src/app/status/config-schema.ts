/**
 * Persisted settings schema for the Doubao plugin (Cordis schemastery).
 *
 * Field names, defaults, and pure accessors come from `src/shared/` so host
 * and browser never drift apart (notably `toolEmulation` defaulting to `true`).
 *
 * @module dsh-doubao-connect/app/status/config-schema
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
} from '../../shared/index.ts'

export const ENABLED_MODEL_IDS_FIELD = DOUBAO_ENABLED_MODELS_FIELD
export const TOOL_EMULATION_FIELD = DOUBAO_TOOL_EMULATION_FIELD
export const PROFILE_DIR_FIELD = DOUBAO_PROFILE_DIR_FIELD

export interface DoubaoSettings {
  enabledModelIds: string[]
  toolEmulation: boolean
  profileDir: string
}

export { profileDirOf, toolEmulationOf }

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

export const enabledIdsOf = enabledModelIdsOf

export function effectiveIds(config: unknown): string[] | undefined {
  return enabledIdsOf(config)
}
