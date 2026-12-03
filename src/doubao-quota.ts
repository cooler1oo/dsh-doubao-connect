/**
 * Compatibility facade re-exporting `src/infra/quota/` (pending #19 cleanup).
 *
 * @module dsh-doubao-connect/quota
 */
export {
  QUOTA_TTL_MS,
  evaluateQuotaExhausted,
  fetchQuota,
  findWindow,
  formatDuration,
  invalidateQuotaCache,
  millisUntilReset,
  normalizeWindow,
  projectQuotaView,
  type DoubaoQuota,
  type FetchQuotaOptions,
  type QuotaWindow,
  type QuotaWindowType,
  type RawQuotaData,
} from './infra/quota/index.ts'