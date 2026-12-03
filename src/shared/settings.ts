/**
 * Shared settings field names, canonical default values, and pure accessors.
 *
 * Zero Node dependencies. Single source of truth for both host and browser code.
 *
 * @module dsh-doubao-connect/shared/settings
 */

/** Settings field holding the ticked model ids. */
export const DOUBAO_ENABLED_MODELS_FIELD = 'enabledModelIds'

/** Settings field holding the tool-emulation switch. */
export const DOUBAO_TOOL_EMULATION_FIELD = 'toolEmulation'

/** Settings field holding a manually chosen profile directory. */
export const DOUBAO_PROFILE_DIR_FIELD = 'profileDir'

/**
 * Canonical default for tool emulation across both host and browser.
 *
 * Enabled by default so Doubao can drive DSH workspace tools out of the box.
 */
export const DEFAULT_TOOL_EMULATION = true

/** Canonical default for manual profile directory (empty = auto-detect). */
export const DEFAULT_PROFILE_DIR = ''

/**
 * Canonical default for enabled model ids: `undefined` means "never configured"
 * (show the whole catalog), distinct from `[]` ("user explicitly deselected all").
 */
export const DEFAULT_ENABLED_MODEL_IDS: undefined = undefined

/**
 * Shared settings view shape.
 *
 * `enabledModelIds` strictly distinguishes `undefined` (unconfigured) from `[]`
 * (explicitly deselected all models).
 */
export interface DoubaoSharedSettings {
  enabledModelIds?: string[] | undefined
  toolEmulation: boolean
  profileDir: string
}

/** Single canonical default settings object. */
export const DEFAULT_DOUBAO_SETTINGS: Readonly<DoubaoSharedSettings> = Object.freeze({
  enabledModelIds: DEFAULT_ENABLED_MODEL_IDS,
  toolEmulation: DEFAULT_TOOL_EMULATION,
  profileDir: DEFAULT_PROFILE_DIR,
})

/**
 * Read the ticked model ids out of a settings snapshot.
 *
 * Strictly preserves the distinction between:
 * - `undefined`: never configured (field absent or non-array) -> default to all models
 * - `[]`: user explicitly saved an empty selection -> show no Doubao models
 */
export function enabledModelIdsOf(configured: unknown): string[] | undefined {
  const value = (configured as { enabledModelIds?: unknown } | undefined)?.enabledModelIds
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/**
 * Read the tool-emulation switch out of a settings snapshot.
 *
 * Defaults to `DEFAULT_TOOL_EMULATION` (`true`) when omitted or non-boolean;
 * returns `false` only when explicitly disabled.
 */
export function toolEmulationOf(configured: unknown): boolean {
  const value = (configured as { toolEmulation?: unknown } | undefined)?.toolEmulation
  if (typeof value === 'boolean') return value
  return DEFAULT_TOOL_EMULATION
}

/** Read the chosen profile directory, or `undefined` when unset/blank. */
export function profileDirOf(configured: unknown): string | undefined {
  const value = (configured as { profileDir?: unknown } | undefined)?.profileDir
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}
