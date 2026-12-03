/**
 * Browser-facing contract re-exported from the zero-Node `src/shared/` layer.
 *
 * Kept as a thin facade so existing client imports continue to work seamlessly
 * while `src/shared/` remains the single source of truth for routes, defaults,
 * and view types.
 *
 * @module dsh-doubao-connect/client-contract
 */

export {
  DEFAULT_DOUBAO_SETTINGS,
  DEFAULT_ENABLED_MODEL_IDS,
  DEFAULT_PROFILE_DIR,
  DEFAULT_TOOL_EMULATION,
  DOUBAO_AUTH_PATH,
  DOUBAO_CATALOG_PATH,
  DOUBAO_ENABLED_MODELS_FIELD,
  DOUBAO_PROFILE_DIR_FIELD,
  DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_STATS_PATH,
  DOUBAO_TOOL_EMULATION_FIELD,
  DOUBAO_WRITE_HEADER,
  clampPercent,
  classifyQuotaView,
  enabledModelIdsOf,
  formatCompactTokens,
  formatCountdown,
  profileDirOf,
  toolEmulationOf,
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
  type DoubaoSharedSettings,
  type DoubaoStatsView,
} from '../shared/index.ts'