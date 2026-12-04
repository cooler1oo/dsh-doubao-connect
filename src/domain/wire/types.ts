/**
 * Pure wire protocol types and endpoint constants for Doubao's upstream API.
 * Zero Node I/O.
 *
 * @module dsh-doubao-connect/domain/wire/types
 */
import type { DoubaoSkillName } from '../catalog/index.ts'
import type { EmulatedToolCall, InboundTool } from '../tools/index.ts'
import type { DoubaoContextWindowUsageView } from '../../shared/index.ts'

export const CHAT_ENDPOINT = 'https://www.doubao.com/chat/completion'
export const CHAT_STOP_ENDPOINT = 'https://www.doubao.com/chat/stop'
export const QUOTA_ENDPOINT =
  'https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/'
export const ACCOUNT_ENDPOINT = 'https://www.doubao.com/passport/account/info/v2/'
export const TOOL_LOCAL_ACK_ENDPOINT = 'https://www.doubao.com/alice/office/tool_local/msg/ack'
export const TOOL_LOCAL_UPLOAD_ENDPOINT =
  'https://www.doubao.com/alice/office/tool_local/upload_command_result'
export const TOOL_LOCAL_COMPLETE_ENDPOINT =
  'https://www.doubao.com/alice/office/tool_local/msg/complete'
export const ACTION_BAR_BRIEF_LIST_ENDPOINT =
  'https://www.doubao.com/alice/slot/action_bar_v3/brief_list'

/** The default Doubao assistant; content routing means the model is chosen server-side. */
export const DEFAULT_BOT_ID = '7338286299411103781'

export interface DoubaoMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface DoubaoUsage {
  promptTokens?: number
  completionTokens?: number
}

/** Server-reported context window breakdown from Doubao's `context_window_usage`. */
export type DoubaoContextWindowUsage = DoubaoContextWindowUsageView

/** Optional timing and window telemetry emitted on upstream SSE frames. */
export interface DoubaoUpstreamTelemetry {
  contextWindowUsage?: DoubaoContextWindowUsage
  ackCostMs?: number
  firstPacketCostMs?: number
  finishTimeMs?: number
  finishReasonChat?: string
}

/** One uploaded image carried inside the completion's 10052 attachment block. */
export interface DoubaoAttachment {
  /** Ties the block to the pre_handle uplink entity; generated locally per turn. */
  identifier: string
  /** Original file name, shown to the model and in the transcript. */
  name: string
  /** Object key, `tos-cn-i-<service>/<hash>.<ext>`. */
  uri: string
  width: number
  height: number
  /** Without the dot (`png`, `jpeg`, `webp`). */
  format: string
}

/** One generated image from a creation block (`block_type: 2074`). */
export interface DoubaoImage {
  taskId?: string
  key?: string
  url: string
  width?: number
  height?: number
}

export interface DoubaoChatResult {
  text: string
  model?: string
  conversationId?: string
  messageId?: string
  reasoningText?: string
  thinking: boolean
  toolCalls?: EmulatedToolCall[]
  images: DoubaoImage[]
  intentionAgent?: string
  telemetry?: DoubaoUpstreamTelemetry
}

/** Host-provided environment metadata for `general_task_param` (keeps domain pure). */
export interface TaskEnvContext {
  workspace: string
  agentWorkspace: string
  os: string
  deviceName: string
  clientEnvId: string
  localSkillPaths: readonly string[]
  localDeviceId: string
  localAppId: string
}

/** Per-request knobs for `buildChatBody`. */
export interface ChatRequestOptions {
  conversationId?: string
  modelKey?: string
  skill?: DoubaoSkillName
  reasoningLevel?: 'low' | 'mid' | 'high' | 'xhigh' | 'max' | (string & {})
  agentMode?: number
  taskMode?: boolean
  deepThink?: boolean
  continueConversation?: boolean
  workspace?: string
  declaredTools?: readonly InboundTool[]
  attachments?: readonly DoubaoAttachment[]
  /** Optional explicit mode id override (e.g. from `DSH_DOUBAO_CONNECT_MODE_ID`). */
  modeId?: string
  /** Optional host environment context for task-mode payloads. */
  taskEnv?: TaskEnvContext
}

export interface StreamFrame {
  id?: string
  event?: string
  data: string
}

export interface StreamCallbacks {
  onText?: (delta: string) => void
  onThinking?: (delta: string) => void
  onEvent?: (event: string) => void
}
