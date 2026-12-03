/**
 * Compatibility facade re-exporting `src/domain/tools/` (pending #19 cleanup).
 *
 * @module dsh-doubao-connect/tools
 */
export {
  TOOL_FENCE_LANGUAGE,
  buildToolContract,
  dedupeCalls,
  parseToolCalls,
  taskWorkspaceOperationsToDshCalls,
  toolResultAsText,
  type EmulatedToolCall,
  type InboundTool,
} from './domain/tools/index.ts'
