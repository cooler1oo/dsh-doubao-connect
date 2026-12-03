/**
 * Types and model-request resolution helpers for `TurnExecutor`.
 *
 * @module dsh-doubao-connect/app/turn/turn-types
 */
import {
  DOUBAO_MODELS,
  findDoubaoModel,
  resolveModelRequest,
  type DoubaoModelInfo,
  type DoubaoReasoningLevelId,
  type DoubaoSkillName,
} from '../../domain/catalog/index.ts'
import type { ConversationStore } from '../../domain/session/index.ts'
import type { DoubaoStatsTracker } from '../../domain/stats/index.ts'
import type { TokenizableToolCall, UsageBreakdown } from '../../domain/tokens/index.ts'
import type { EmulatedToolCall, InboundTool } from '../../domain/tools/index.ts'
import type { DoubaoAttachment, DoubaoChatResult, DoubaoImage, InlineImage } from '../../domain/wire/index.ts'
import type { AccountSession, AccountSessionProvider, DoubaoCredentials } from '../../infra/account/index.ts'
import type { DoubaoQuota, FetchQuotaOptions } from '../../infra/quota/index.ts'
import type { UploadImageOptions } from '../../infra/upload/index.ts'
import type { UpstreamTransport } from '../../infra/upstream/index.ts'
import type { PendingImage } from './image-local.ts'

export interface InboundChatMessage {
  role?: string
  content?: unknown
  tool_call_id?: string
  name?: string
  tool_calls?: TokenizableToolCall[]
}

export interface InboundChatRequest {
  model?: string
  messages?: InboundChatMessage[]
  stream?: boolean
  stream_options?: { include_usage?: boolean }
  reasoning_effort?: string | null
  tools?: InboundTool[]
}

export interface TurnStreamCallbacks {
  onThinking?: (delta: string) => void
  onText?: (delta: string) => void
}

export type TurnEvent =
  | { type: 'activity' }
  | { type: 'thinking'; delta: string }
  | { type: 'text'; delta: string }
  | { type: 'tool_calls'; calls: readonly EmulatedToolCall[] }
  | { type: 'finish'; finishReason: 'stop' | 'tool_calls'; usage: UsageBreakdown; modelId: string }

export interface TurnExecuteInput {
  request: InboundChatRequest
  hostSessionId?: string
  purpose?: string
  signal?: AbortSignal
  callbacks?: TurnStreamCallbacks
  onEvent?: (event: TurnEvent) => void
}

export interface TurnExecuteResult {
  modelId: string
  requestedModel: { name: string; item_key: string; unknown?: boolean }
  content: string
  visibleAnswerText: string
  imageMarkdown: string
  reasoningText?: string
  toolCalls: EmulatedToolCall[]
  finishReason: 'stop' | 'tool_calls'
  emulate: boolean
  usage: UsageBreakdown
  completedAt: number
  raw: DoubaoChatResult
}

export type UploadImageFn = (
  image: PendingImage,
  options: { credentials: DoubaoCredentials; signal?: AbortSignal; session?: AccountSession
    capturedEpoch?: number },
) => Promise<DoubaoAttachment>

export type UploadImagesFn = (
  images: readonly InlineImage[],
  options: UploadImageOptions,
) => Promise<DoubaoAttachment[]>

export interface TurnExecutorDeps {
  sessionProvider: AccountSessionProvider
  sessions: ConversationStore
  stats: DoubaoStatsTracker
  transport: UpstreamTransport
  resolveCredentials?: () => DoubaoCredentials
  toolEmulation?: () => boolean
  getLiveModels?: () => readonly DoubaoModelInfo[]
  fetchQuota?: (options?: FetchQuotaOptions) => Promise<DoubaoQuota>
  uploadImage?: UploadImageFn
  uploadImages?: UploadImagesFn
  imageMarkdownLocal?: (images: readonly DoubaoImage[]) => Promise<string>
}

export function requestOptions(
  parsed: { model?: string | undefined; reasoning_effort?: string | null | undefined },
  live: readonly DoubaoModelInfo[] = DOUBAO_MODELS,
): {
  modelKey?: string
  reasoningLevel?: DoubaoReasoningLevelId
  skill?: DoubaoSkillName
  deepThink?: boolean
  taskMode?: boolean
} {
  return resolveModelRequest(
    {
      model: parsed.model,
      reasoningEffort: parsed.reasoning_effort,
      deepThinkEnv: process.env.DSH_DOUBAO_CONNECT_DEEP_THINK,
    },
    live,
  )
}

export function describeRequestedModel(
  key: string | undefined,
  live: readonly DoubaoModelInfo[] = DOUBAO_MODELS,
): { name: string; item_key: string; unknown?: boolean } {
  if (key === undefined) {
    const fallback = findDoubaoModel(undefined)
    return { name: fallback.name, item_key: fallback.id }
  }
  const discovered = live.find((model) => model.id === key)
  if (discovered !== undefined) return { name: discovered.name, item_key: key }
  const known = DOUBAO_MODELS.some((model) => model.id === key)
  return known
    ? { name: findDoubaoModel(key).name, item_key: key }
    : { name: key, item_key: key, unknown: true }
}
