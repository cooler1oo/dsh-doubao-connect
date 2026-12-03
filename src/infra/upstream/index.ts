/**
 * Public barrel for `src/infra/upstream/`.
 *
 * @module dsh-doubao-connect/infra/upstream
 */
export {
  applyTaskBookkeeping,
  logTaskBridgeFailure,
  resolveTaskEnvContext,
  taskWorkspaceOf,
} from './task-env.ts'

export {
  DEFAULT_TOOL_LOCAL_BACKOFF_BASE_MS,
  DEFAULT_TOOL_LOCAL_POLL_MS,
  MAX_CONSECUTIVE_TOOL_LOCAL_ERRORS,
  runToolLocalResponder,
  type ToolLocalResponderOptions,
} from './tool-local-responder.ts'

export {
  UpstreamTransport,
  probeAccount,
  type SendTurnOptions,
} from './upstream-transport.ts'

export {
  applyRenewals,
  buildChatBody,
  buildGeneralTaskParam,
  buildHeaders,
  buildQueryUrl,
  chat,
  clearRiskCircuit,
  invalidateRenewals,
  riskCircuitRemainingMs,
  streamChat,
  taskModeEnabled,
  type DoubaoBrowserFingerprint,
} from './default-client.ts'
