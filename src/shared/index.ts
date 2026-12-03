/**
 * Public barrel for the zero-Node shared contract layer (`src/shared/`).
 *
 * Imported by both `src/client/` (browser bundle) and backend layers.
 *
 * @module dsh-doubao-connect/shared
 */

export {
  DOUBAO_AUTH_PATH,
  DOUBAO_CATALOG_PATH,
  DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_STATS_PATH,
  DOUBAO_WRITE_HEADER,
} from './routes.ts'

export {
  DEFAULT_DOUBAO_SETTINGS,
  DEFAULT_ENABLED_MODEL_IDS,
  DEFAULT_PROFILE_DIR,
  DEFAULT_TOOL_EMULATION,
  DOUBAO_ENABLED_MODELS_FIELD,
  DOUBAO_PROFILE_DIR_FIELD,
  DOUBAO_TOOL_EMULATION_FIELD,
  enabledModelIdsOf,
  profileDirOf,
  toolEmulationOf,
  type DoubaoSharedSettings,
} from './settings.ts'

export {
  clampPercent,
  classifyQuotaView,
  formatCompactTokens,
  formatCountdown,
  type ClassifyQuotaOptions,
  type DoubaoAccountState,
  type DoubaoAuthView,
  type DoubaoCatalogView,
  type DoubaoContextWindowUsageView,
  type DoubaoLastTurnStatsView,
  type DoubaoModelEntry,
  type DoubaoModelStatsView,
  type DoubaoQuotaView,
  type DoubaoQuotaWindowView,
  type DoubaoRateTag,
  type DoubaoReasoningLevelEntry,
  type DoubaoSessionStatsEntryView,
  type DoubaoStatsView,
} from './views.ts'
