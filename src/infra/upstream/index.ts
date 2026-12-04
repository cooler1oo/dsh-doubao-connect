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
  DEFAULT_STREAM_TIMEOUT_GRACE_MS,
  DEFAULT_TASK_IDLE_TIMEOUT_MS,
  UpstreamTransport,
  type SendTurnOptions,
  type UpstreamTransportOptions,
} from './upstream-transport.ts'

export {
  probeAccount,
  type ProbeAccountOptions,
  type ProbeAccountResult,
} from './account-probe.ts'
