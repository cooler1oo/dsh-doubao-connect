/**
 * Public barrel for `src/infra/quota/`.
 *
 * @module dsh-doubao-connect/infra/quota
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
} from './quota-client.ts'
