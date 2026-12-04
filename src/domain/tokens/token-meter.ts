/**
 * Deterministic token estimation and OpenAI-compatible usage accounting for
 * Doubao shim responses. Pure domain logic — zero Node I/O.
 *
 * @module dsh-doubao-connect/domain/tokens/token-meter
 */

export interface TokenizableToolCall {
  id?: string
  type?: string
  function?: {
    name?: string
    arguments?: unknown
  }
}

export interface TokenizableMessage {
  role?: string
  content?: unknown
  name?: string
  tool_call_id?: string
  tool_calls?: readonly TokenizableToolCall[]
}

export interface TokenizableTool {
  type?: string
  function?: {
    name?: string
    description?: string
    parameters?: Record<string, unknown>
  }
}

export interface OpenAIUsage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  prompt_tokens_details?: {
    cached_tokens: number
  }
  completion_tokens_details?: {
    reasoning_tokens: number
  }
}

export interface UsageBreakdown {
  promptTokens: number
  uncachedInputTokens: number
  cachedInputTokens: number
  completionTokens: number
  reasoningTokens: number
  answerTokens: number
  toolCallTokens: number
  totalTokens: number
  openai: OpenAIUsage
}

export interface ResolveChatUsageInput {
  messages: readonly TokenizableMessage[]
  tools?: readonly TokenizableTool[]
  /** Tool contract prose appended when tool emulation is active. */
  emulatedContractText?: string
  /** Leading message count already resident on upstream `conversation_id`. */
  cachedPrefixMessages?: number
  answerText: string
  reasoningText?: string
  toolCalls?: ReadonlyArray<{ name: string; arguments: string }>
}

const MESSAGE_OVERHEAD_TOKENS = 4
const REPLY_PRIMING_TOKENS = 2
const IMAGE_PART_TOKENS = 256
const TOOLS_OVERHEAD_TOKENS = 4

function isCjkOrFullwidth(code: number): boolean {
  return (
    (code >= 0x2E80 && code <= 0x30FF) ||
    (code >= 0x3400 && code <= 0x4DBF) ||
    (code >= 0x4E00 && code <= 0x9FFF) ||
    (code >= 0xAC00 && code <= 0xD7AF) ||
    (code >= 0xF900 && code <= 0xFAFF) ||
    (code >= 0xFF00 && code <= 0xFFEF)
  )
}

function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5A) ||
    (code >= 0x61 && code <= 0x7A) ||
    code === 0x5F
  )
}

/**
 * Single-pass O(n) token count estimator tuned for mixed Chinese/English/code.
 * Every code-unit weight is >= 0.25, guaranteeing `estimateTextTokens(s) >= Math.ceil(s.length / 4)`.
 */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0
  let score = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) {
        score += 2
        i += 1
        continue
      }
    }
    if (code <= 0x20) {
      score += 0.25
    } else if (isAsciiWordChar(code)) {
      score += 0.27
    } else if (isCjkOrFullwidth(code)) {
      score += 1
    } else if (code < 0x80) {
      score += 0.6
    } else {
      score += 0.75
    }
  }
  return Math.max(1, Math.ceil(score))
}

/** Estimate tokens for an inbound OpenAI message `content` field. */
export function estimateContentTokens(content: unknown): number {
  if (typeof content === 'string') return estimateTextTokens(content)
  if (content === null || content === undefined) return 0
  if (Array.isArray(content)) {
    let tokens = 0
    for (const part of content) {
      if (part === null || part === undefined) continue
      if (typeof part === 'string') {
        tokens += estimateTextTokens(part) + 2
        continue
      }
      if (typeof part === 'object') {
        const record = part as Record<string, unknown>
        if (record.type === 'image_url' || record.type === 'image') {
          tokens += IMAGE_PART_TOKENS
          continue
        }
        if (typeof record.text === 'string') {
          tokens += estimateTextTokens(record.text) + 2
          continue
        }
      }
      tokens += estimateTextTokens(JSON.stringify(part))
    }
    return tokens
  }
  return estimateTextTokens(JSON.stringify(content))
}

/** Estimate tokens for one OpenAI chat message including role & tool calls. */
export function estimateMessageTokens(message: TokenizableMessage): number {
  let tokens = MESSAGE_OVERHEAD_TOKENS + estimateContentTokens(message.content)
  if (typeof message.name === 'string' && message.name !== '') {
    tokens += estimateTextTokens(message.name) + 1
  }
  if (typeof message.tool_call_id === 'string' && message.tool_call_id !== '') {
    tokens += estimateTextTokens(message.tool_call_id) + 1
  }
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      const fnName = call.function?.name ?? ''
      const rawArgs = call.function?.arguments
      const fnArgs = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? '')
      tokens += 4 + estimateTextTokens(fnName) + estimateTextTokens(fnArgs)
    }
  }
  return tokens
}

/** Estimate tokens consumed by tool definitions or their emulated prompt block. */
export function estimateToolsTokens(
  tools: readonly TokenizableTool[] | undefined,
  emulatedContractText?: string,
): number {
  const schemaTokens = !Array.isArray(tools) || tools.length === 0
    ? 0
    : estimateTextTokens(JSON.stringify(tools)) + TOOLS_OVERHEAD_TOKENS
  const contractTokens = emulatedContractText !== undefined && emulatedContractText !== ''
    ? estimateTextTokens(emulatedContractText) + TOOLS_OVERHEAD_TOKENS
    : 0
  return Math.max(schemaTokens, contractTokens)
}

/** Build full usage metrics + OpenAI wire `usage` payload for one chat completion. */
export function resolveChatUsage(input: ResolveChatUsageInput): UsageBreakdown {
  const messages = Array.isArray(input.messages) ? input.messages : []
  let messagesTokens = 0
  let prefixTokens = 0
  const cachedPrefix = input.cachedPrefixMessages ?? 0
  const nonSystemCount = messages.reduce((n, m) => n + (m?.role === 'system' ? 0 : 1), 0)
  const useCachedPrefix = cachedPrefix > 0 && cachedPrefix < nonSystemCount
  let seenNonSystem = 0

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i] ?? {}
    const msgTokens = estimateMessageTokens(msg)
    messagesTokens += msgTokens
    if (useCachedPrefix && msg.role !== 'system' && seenNonSystem < cachedPrefix) {
      prefixTokens += msgTokens
      seenNonSystem += 1
    }
  }

  const toolsTokens = estimateToolsTokens(input.tools, input.emulatedContractText)
  const promptTokens = messagesTokens + toolsTokens + (messages.length > 0 ? REPLY_PRIMING_TOKENS : 0)
  const cachedInputTokens = useCachedPrefix
    ? Math.min(prefixTokens, Math.max(0, promptTokens - MESSAGE_OVERHEAD_TOKENS))
    : 0
  const uncachedInputTokens = Math.max(0, promptTokens - cachedInputTokens)

  const reasoningTokens = input.reasoningText !== undefined && input.reasoningText !== ''
    ? estimateTextTokens(input.reasoningText)
    : 0
  const answerTokens = input.answerText !== ''
    ? estimateTextTokens(input.answerText)
    : 0
  let toolCallTokens = 0
  if (Array.isArray(input.toolCalls)) {
    for (const call of input.toolCalls) {
      toolCallTokens += 4 + estimateTextTokens(call.name) + estimateTextTokens(call.arguments)
    }
  }
  const completionTokens = reasoningTokens + answerTokens + toolCallTokens
  const totalTokens = promptTokens + completionTokens

  const openai: OpenAIUsage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    ...(cachedInputTokens > 0 ? { prompt_tokens_details: { cached_tokens: cachedInputTokens } } : {}),
    ...(reasoningTokens > 0 ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } } : {}),
  }

  return {
    promptTokens,
    uncachedInputTokens,
    cachedInputTokens,
    completionTokens,
    reasoningTokens,
    answerTokens,
    toolCallTokens,
    totalTokens,
    openai,
  }
}
