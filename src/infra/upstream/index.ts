/**
 * Public barrel for `src/infra/upstream/`.
 *
 * @module dsh-doubao-connect/infra/upstream
 */
export {
  UpstreamTransport,
  probeAccount,
  type SendTurnOptions,
} from './upstream-transport.ts'

export {
  applyRenewals,
  buildChatBody,
  buildHeaders,
  buildQueryUrl,
  chat,
  clearRiskCircuit,
  invalidateRenewals,
  riskCircuitRemainingMs,
  streamChat,
  type DoubaoBrowserFingerprint,
} from './default-client.ts'
