/**
 * Thin compatibility facade over `src/infra/settings/`.
 *
 * @module dsh-doubao-connect/store
 */
export {
  readStoredSettings,
  settingsFilePath,
  SettingsStore,
  withStoredSettings,
  writeStoredSetting,
} from './infra/settings/index.ts'
