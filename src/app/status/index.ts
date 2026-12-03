/**
 * Public barrel for `src/app/status/`.
 *
 * @module dsh-doubao-connect/app/status
 */
export {
  Config,
  ENABLED_MODEL_IDS_FIELD,
  PROFILE_DIR_FIELD,
  TOOL_EMULATION_FIELD,
  effectiveIds,
  enabledIdsOf,
  isConfigured,
  profileDirOf,
  toolEmulationOf,
  type DoubaoSettings,
} from './config-schema.ts'

export {
  WRITE_HEADER,
  type SettingsLike,
  type WebServerLike,
} from './http-helpers.ts'

export {
  DOUBAO_CATALOG_PATH,
  DOUBAO_QUOTA_PATH,
  DOUBAO_STATS_PATH,
  doubaoQuotaView,
  registerDoubaoCatalogRoute,
  registerDoubaoQuotaRoute,
  registerDoubaoStatsRoute,
  type DoubaoCatalogView,
  type DoubaoQuotaView,
  type QuotaWindowView,
} from './quota-catalog-routes.ts'

export {
  DOUBAO_AUTH_PATH,
  DOUBAO_SAVE_PATH,
  registerDoubaoAuthRoute,
  registerDoubaoSaveRoute,
  type DoubaoAuthView,
} from './save-auth-routes.ts'
