/**
 * Compatibility facade re-exporting `src/domain/tokens/` (pending #19 cleanup).
 *
 * @module dsh-doubao-connect/tokens
 */
export {
  estimateContentTokens,
  estimateMessageTokens,
  estimateTextTokens,
  estimateToolsTokens,
  resolveChatUsage,
  type OpenAIUsage,
  type ResolveChatUsageInput,
  type TokenizableMessage,
  type TokenizableTool,
  type TokenizableToolCall,
  type UsageBreakdown,
} from './domain/tokens/index.ts'
