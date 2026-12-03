/**
 * Public barrel for `src/domain/tools/`.
 *
 * @module dsh-doubao-connect/domain/tools
 */
export {
  TOOL_FENCE_LANGUAGE,
  buildToolContract,
  dedupeCalls,
  isJsonObject,
  parseToolCalls,
  toolResultAsText,
  type EmulatedToolCall,
  type InboundTool,
} from './tool-emulation.ts'

export {
  isTaskBookkeeping,
  taskWorkspaceOperationsToDshCalls,
  unsupportedLocalTaskResult,
} from './workspace-bridge.ts'
