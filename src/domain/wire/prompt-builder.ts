/**
 * Pure prompt flattening, image-prompt extraction, byte-budget fitting, and
 * Markdown image rendering helpers. Zero Node I/O.
 *
 * @module dsh-doubao-connect/domain/wire/prompt-builder
 */
import { toolResultAsText } from '../tools/index.ts'
import type { TokenizableToolCall } from '../tokens/index.ts'
import { DoubaoUpstreamError, utf8ByteLength } from './errors.ts'
import type { DoubaoImage } from './types.ts'
import { contentHasImageUrl } from './vision-input.ts'

const DOUBAO_BODY_SAFETY_BYTES = 8_192
const DOUBAO_PROMPT_BUDGET_BYTES = 220_000
const MAX_IMAGE_PROMPT_CHARS = 2_000

const FRAMEWORK_MARKERS = [
  'Current runtime context',
  'Current working directory:',
  'Time sampled while preparing',
  'Elapsed since the preceding',
  'Available skills:',
  '[Plugin context from',
  '[the previous turn was interrupted',
  '<system-reminder>',
  '<available_skills>',
  '<mcp_catalog>',
  '<hindsight_pages>',
  '<hindsight_page_refresh>',
  '<hindsight_knowledge',
  'A skill is a reusable set of task-specific instructions',
  'The following MCP servers are available',
  'You are an AI agent powered by',
]

/** Make a signed CDN URL survive Markdown link parsing. */
export function markdownSafeUrl(raw: string): string {
  if (typeof raw !== 'string' || raw === '') return ''
  const q = raw.indexOf('?')
  const path = q === -1 ? raw : raw.slice(0, q)
  const query = q === -1 ? '' : raw.slice(q)
  const safePath = path.replace(/~/g, '%7E').replace(/\(/g, '%28').replace(/\)/g, '%29')
  const safeQuery = query.replace(/\(/g, '%28').replace(/\)/g, '%29')
  return safePath + safeQuery
}

/** Render generated images as Markdown. */
export function imageMarkdown(images: readonly DoubaoImage[]): string {
  if (images.length === 0) return ''
  return images
    .map((image, i) => `![豆包生图 ${i + 1}](${markdownSafeUrl(image.url)})`)
    .join('\n\n')
}

/** Flatten pi-ai's content shapes (`string | block[]`) into plain text (never serializes `image_url`). */
export function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue }
    if (block && typeof block === 'object') {
      const record = block as { type?: string; text?: unknown; content?: unknown }
      if (record.type === 'image_url') continue
      if (typeof record.text === 'string') parts.push(record.text)
      else if (typeof record.content === 'string') parts.push(record.content)
    }
  }
  return parts.join('\n')
}

function stripInjectedBlocks(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<hindsight_page_refresh>[\s\S]*?<\/hindsight_page_refresh>/g, '')
    .trim()
}

function looksLikeFramework(text: string): boolean {
  const head = text.slice(0, 400)
  if (head.startsWith('<')) return true
  if (/^[<\[]/.test(head) && head.includes('>')) return true
  return FRAMEWORK_MARKERS.some((marker) => head.includes(marker))
}

/** Extract the user's actual picture description from the DSH transcript. */
export function buildImagePrompt(
  all: ReadonlyArray<{ role?: string; content?: unknown; name?: string }>,
  outgoing: ReadonlyArray<{ role?: string; content?: unknown; name?: string }>,
): string {
  const source = all.length > 0 ? all : outgoing
  let fallback = ''
  for (let i = source.length - 1; i >= 0; i -= 1) {
    const message = source[i]
    if (message === undefined) continue
    if ((message.role ?? 'user') !== 'user') continue
    const text = stripInjectedBlocks(flattenContent(message.content))
    if (text === '' || looksLikeFramework(text)) continue
    if (text.length <= MAX_IMAGE_PROMPT_CHARS) return text
    if (fallback === '') fallback = text.slice(0, MAX_IMAGE_PROMPT_CHARS)
  }
  return fallback
}

/** Flatten inbound OpenAI messages into Doubao's single-prompt format. */
export function buildPrompt(
  messages: ReadonlyArray<{
    role?: string
    content?: unknown
    name?: string
    tool_calls?: readonly TokenizableToolCall[]
  }> | undefined,
): string {
  if (!Array.isArray(messages) || messages.length === 0) return ''
  const turns: string[] = []
  for (const message of messages) {
    const text = flattenContent(message.content)
    const role = message.role ?? 'user'
    if (role === 'tool') {
      if (text) turns.push(toolResultAsText(message.name, text))
      continue
    }
    if (role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const fencedCalls = message.tool_calls
        .map((tc: TokenizableToolCall) => {
          const fnName = tc.function?.name ?? ''
          const rawArgs = tc.function?.arguments
          let parsedArgs: unknown = rawArgs ?? {}
          if (typeof rawArgs === 'string') {
            try {
              parsedArgs = JSON.parse(rawArgs)
            } catch { /* keep raw string */ }
          }
          return `\`\`\`doubao-tool\n${JSON.stringify({ name: fnName, arguments: parsedArgs })}\n\`\`\``
        })
        .join('\n\n')
      const trimmed = text.trim()
      const combined = trimmed ? `${trimmed}\n\n${fencedCalls}` : fencedCalls
      turns.push(`[assistant] ${combined}`)
      continue
    }
    if (!text) continue
    turns.push(role === 'user' ? text : `[${role}] ${text}`)
  }
  return turns.join('\n\n')
}

export interface FitPromptOptions {
  /** Indices of messages known to carry extracted `InlineImage` attachments. */
  imageMessageIndices?: ReadonlySet<number>
}

/**
 * Fit the outgoing transcript under Doubao's UTF-8 byte ceiling, dropping oldest
 * text-only turns first.
 *
 * Per Spec §3 / ADR-0005 / Rework #39:
 *   - Never `JSON.stringify` `image_url` blocks.
 *   - Never silently drop any history message that contains an image: if trimming
 *     would discard an image-bearing message, throw an actionable `context_overflow`.
 *   - When `contractText` itself exhausts or exceeds the byte budget (or leaves too
 *     few bytes for even one character of the latest message), explicitly throw
 *     `context_overflow` instead of silently truncating the user message to 1 char.
 */
export function fitPromptToByteBudget<T extends { role?: string; content?: unknown }>(
  messages: readonly T[],
  contractText: string,
  options: FitPromptOptions = {},
): { messages: T[]; dropped: number; truncated: boolean } {
  const maxPromptBytes = DOUBAO_PROMPT_BUDGET_BYTES - DOUBAO_BODY_SAFETY_BYTES
  const contractBytes = utf8ByteLength(contractText)
  const budget = maxPromptBytes - contractBytes
  if (budget <= 0) {
    throw new DoubaoUpstreamError(
      `context window exceeded: 工具契约文本本身占用 ${contractBytes} 字节，已超出豆包请求字节预算（${maxPromptBytes} 字节）。请减少声明的工具数量或精简工具描述后重试。`,
      undefined,
      false,
      { kind: 'context_overflow', local: true },
    )
  }

  const bytes = (list: readonly T[]): number => utf8ByteLength(buildPrompt(list as never))
  if (bytes(messages) <= budget) return { messages: [...messages], dropped: 0, truncated: false }
  if (messages.length === 0) return { messages: [], dropped: 0, truncated: false }

  let keep = 1
  while (keep < messages.length && bytes(messages.slice(messages.length - keep - 1)) <= budget) keep += 1
  const dropped = messages.length - keep

  if (dropped > 0) {
    for (let i = 0; i < dropped; i += 1) {
      const msg = messages[i]
      const hasImage = options.imageMessageIndices?.has(i) === true
        || (msg !== undefined && contentHasImageUrl(msg.content))
      if (hasImage) {
        throw new DoubaoUpstreamError(
          'context window exceeded: 对话文本超过豆包 256 KiB 字节预算，且历史消息中包含图片，无法静默丢弃含图消息。请缩短上下文文本或开启新会话后重试。',
          undefined,
          false,
          { kind: 'context_overflow', local: true },
        )
      }
    }
  }

  const kept = messages.slice(messages.length - keep)
  if (bytes(kept) <= budget) return { messages: kept, dropped, truncated: false }

  const last = kept[kept.length - 1]!
  const text = typeof last.content === 'string' ? last.content : flattenContent(last.content)
  const measureCandidate = (candidate: string): number => bytes([{ ...last, content: candidate } as T])
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const adjusted = mid < text.length && text.charCodeAt(mid) >= 0xdc00 && text.charCodeAt(mid) <= 0xdfff
      ? mid + 1
      : mid
    if (measureCandidate(text.slice(adjusted)) <= budget) {
      hi = mid
    } else {
      lo = mid + 1
    }
  }
  let cut = lo
  if (cut < text.length && text.charCodeAt(cut) >= 0xdc00 && text.charCodeAt(cut) <= 0xdfff) {
    cut += 1
  }
  const tail = text.slice(cut)
  if (tail === '' && text.length > 0) {
    throw new DoubaoUpstreamError(
      `context window exceeded: 剩余字节预算（${budget} 字节）不足以容纳当前用户消息。请减少声明的工具数量或缩短输入后重试。`,
      undefined,
      false,
      { kind: 'context_overflow', local: true },
    )
  }
  const clipped = { ...last, content: tail } as T
  return { messages: [clipped], dropped, truncated: true }
}
