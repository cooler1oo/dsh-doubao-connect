/**
 * `SettingsStore` — atomic JSON persistence for plugin settings under
 * `~/.dsh/dsh-doubao-connect.settings.json`.
 *
 * Strictly preserves the `EnabledModels` contract (ADR-0004):
 *   - Missing `enabledModelIds` key in `settings.json` -> `undefined` (first install: show all models)
 *   - Explicit `enabledModelIds: []` saved in `settings.json` -> `[]` (user deselected all: show 0 models)
 *
 * @module dsh-doubao-connect/infra/settings/settings-store
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  DEFAULT_PROFILE_DIR,
  DOUBAO_ENABLED_MODELS_FIELD,
  DOUBAO_PROFILE_DIR_FIELD,
  DOUBAO_TOOL_EMULATION_FIELD,
  enabledModelIdsOf,
  profileDirOf,
  toolEmulationOf,
  type DoubaoSharedSettings,
} from '../../shared/index.ts'

/** Absolute path of the settings file. Mirrors where the credential cache lives. */
export function settingsFilePath(): string {
  return join(homedir(), '.dsh', 'dsh-doubao-connect.settings.json')
}

function normalise(raw: unknown): Partial<DoubaoSharedSettings> {
  const out: Partial<DoubaoSharedSettings> = {}
  const ids = enabledModelIdsOf(raw)
  if (ids !== undefined) out.enabledModelIds = ids
  const tools = (raw as { toolEmulation?: unknown } | undefined)?.toolEmulation
  if (typeof tools === 'boolean') out.toolEmulation = tools
  const profile = (raw as { profileDir?: unknown } | undefined)?.profileDir
  if (typeof profile === 'string') out.profileDir = profile
  return out
}

/**
 * Atomic file-backed settings store.
 *
 * Precedence: persisted file values win over Loader-supplied config, because
 * the host settings service drops writes on this plugin's fiber lifecycle.
 */
export class SettingsStore {
  private readonly filePath: string

  constructor(path: string = settingsFilePath()) {
    this.filePath = path
  }

  /** Absolute file path managed by this store. */
  path(): string {
    return this.filePath
  }

  /**
   * Read persisted settings, or `{}` when the file is missing or corrupt.
   * Never throws.
   */
  read(): Partial<DoubaoSharedSettings> {
    let text: string
    try {
      text = readFileSync(this.filePath, 'utf8')
    } catch {
      return {}
    }
    try {
      return normalise(JSON.parse(text) as unknown)
    } catch {
      return {}
    }
  }

  /**
   * Merge persisted settings over a Loader-supplied config snapshot.
   *
   * When `settings.json` omits `enabledModelIds`, an empty `[]` from the Loader
   * (schemastery's unconfigured default) is normalised to `undefined` so a fresh
   * install offers the full catalog; only an explicit `[]` saved in `settings.json`
   * resolves to `[]`.
   */
  mergeWith(config: unknown): DoubaoSharedSettings {
    const stored = this.read()
    const loaderIds = enabledModelIdsOf(config)
    const fallbackIds = loaderIds !== undefined && loaderIds.length > 0 ? loaderIds : undefined
    return {
      enabledModelIds: stored.enabledModelIds !== undefined ? stored.enabledModelIds : fallbackIds,
      toolEmulation: stored.toolEmulation ?? toolEmulationOf(config),
      profileDir: stored.profileDir ?? profileDirOf(config) ?? DEFAULT_PROFILE_DIR,
    }
  }

  /** Persist a single recognised setting atomically (write-temp-then-rename). */
  write(field: string, value: unknown): void {
    if (
      field !== DOUBAO_ENABLED_MODELS_FIELD
      && field !== DOUBAO_TOOL_EMULATION_FIELD
      && field !== DOUBAO_PROFILE_DIR_FIELD
    ) {
      throw new Error(`field ${field} is not persistable`)
    }
    const next = { ...this.read() }
    if (field === DOUBAO_ENABLED_MODELS_FIELD) {
      if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
        throw new Error(`invalid value for ${field}`)
      }
      next.enabledModelIds = value.filter((entry): entry is string => typeof entry === 'string')
    } else if (field === DOUBAO_TOOL_EMULATION_FIELD) {
      if (typeof value !== 'boolean') throw new Error(`invalid value for ${field}`)
      next.toolEmulation = value
    } else {
      if (typeof value !== 'string') throw new Error(`invalid value for ${field}`)
      next.profileDir = value
    }
    mkdirSync(dirname(this.filePath), { recursive: true })
    const temp = `${this.filePath}.${process.pid.toString()}.tmp`
    try {
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
      renameSync(temp, this.filePath)
    } catch (error: unknown) {
      try { unlinkSync(temp) } catch { /* already gone */ }
      throw error
    }
  }
}

export function readStoredSettings(path: string = settingsFilePath()): Partial<DoubaoSharedSettings> {
  return new SettingsStore(path).read()
}

export function withStoredSettings(
  config: unknown,
  path: string = settingsFilePath(),
): DoubaoSharedSettings {
  return new SettingsStore(path).mergeWith(config)
}

export function writeStoredSetting(
  field: string,
  value: unknown,
  path: string = settingsFilePath(),
): void {
  new SettingsStore(path).write(field, value)
}
