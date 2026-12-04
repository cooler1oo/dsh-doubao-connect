/**
 * Pure ByteDance SSE framing, telemetry harvesting, and stateful `StreamAssembler`.
 * Zero Node I/O.
 *
 * @module dsh-doubao-connect/domain/wire/sse-frames
 */
import {
  collectBlocks,
  createBlockCollectState,
  extractModel,
  extractThinking,
} from './block-collector.ts'
import {
  CODE_RATE_LIMITED,
  CODE_TASK_RUNTIME_UNAVAILABLE,
  DoubaoUpstreamError,
  isContentModerationNotice,
} from './errors.ts'
import type {
  DoubaoChatResult,
  DoubaoContextWindowUsage,
  DoubaoImage,
  DoubaoUpstreamTelemetry,
  StreamCallbacks,
  StreamFrame,
} from './types.ts'

/** Parse ByteDance's three-line SSE frames (`id:`, `event:`, `data:`) from a text buffer. */
export function parseFrames(buffer: string): { frames: StreamFrame[]; rest: string } {
  const frames: StreamFrame[] = []
  let rest = buffer
  while (true) {
    const boundary = rest.search(/\r?\n\r?\n/)
    if (boundary < 0) break
    const block = rest.slice(0, boundary)
    rest = rest.slice(boundary).replace(/^\r?\n\r?\n/, '')
    const frame: StreamFrame = { data: '' }
    const dataLines: string[] = []
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      let value = colon < 0 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'id') frame.id = value
      else if (field === 'event') frame.event = value
      else if (field === 'data') dataLines.push(value)
    }
    if (dataLines.length > 0 || frame.event) {
      frame.data = dataLines.join('\n')
      frames.push(frame)
    }
  }
  return { frames, rest }
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value !== 'string' || value.trim() === '') return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch { /* best-effort telemetry parse */ }
  return undefined
}

function parseContextWindowUsage(raw: unknown): DoubaoContextWindowUsage | undefined {
  const obj = parseJsonObject(raw)
  if (obj === undefined) return undefined
  const systemPrompt = toFiniteNumber(obj.system_prompt)
  const messages = toFiniteNumber(obj.messages)
  const skills = toFiniteNumber(obj.skills)
  const tools = toFiniteNumber(obj.tools)
  const totalWindowSize = toFiniteNumber(obj.total_window_size)
  if (
    systemPrompt === undefined && messages === undefined && skills === undefined
    && tools === undefined && totalWindowSize === undefined
  ) {
    return undefined
  }
  const s = Math.max(0, systemPrompt ?? 0)
  const m = Math.max(0, messages ?? 0)
  const k = Math.max(0, skills ?? 0)
  const t = Math.max(0, tools ?? 0)
  const w = Math.max(0, totalWindowSize ?? 0)
  return { systemPrompt: s, messages: m, skills: k, tools: t, totalWindowSize: w, totalUsed: s + m + k + t }
}

function collectTelemetryFromExt(ext: unknown, target: DoubaoUpstreamTelemetry): void {
  const record = parseJsonObject(ext)
  if (record === undefined) return
  const contextWindow = parseContextWindowUsage(record.context_window_usage)
  if (contextWindow !== undefined) target.contextWindowUsage = contextWindow
  const teaCost = parseJsonObject(record.tea_tags_time_cost)
  if (teaCost !== undefined) {
    const ack = toFiniteNumber(teaCost.ack_cost_time)
    if (ack !== undefined && ack >= 0) target.ackCostMs = ack
    const firstPacket = toFiniteNumber(teaCost.first_packet_cost_time)
    if (firstPacket !== undefined && firstPacket >= 0) target.firstPacketCostMs = firstPacket
  }
  const finishTime = toFiniteNumber(record.finish_time_ms)
  if (finishTime !== undefined && finishTime >= 0) target.finishTimeMs = finishTime
  if (typeof record.finish_reason_chat === 'string' && record.finish_reason_chat !== '') {
    target.finishReasonChat = record.finish_reason_chat
  }
}

function collectTelemetry(payload: unknown, target: DoubaoUpstreamTelemetry): void {
  if (payload === null || typeof payload !== 'object') return
  const record = payload as {
    ext?: unknown
    content?: { ext?: unknown }
    message?: { ext?: unknown }
    patch_op?: Array<{ patch_value?: { ext?: unknown } }>
  }
  collectTelemetryFromExt(record.ext, target)
  collectTelemetryFromExt(record.content?.ext, target)
  collectTelemetryFromExt(record.message?.ext, target)
  if (Array.isArray(record.patch_op)) {
    for (const op of record.patch_op) collectTelemetryFromExt(op?.patch_value?.ext, target)
  }
}


const PROGRESS_DATA_EVENTS = new Set<string>([
  'FULL_MSG_NOTIFY',
  'STREAM_MSG_NOTIFY',
  'STREAM_CHUNK',
  'CHUNK_DELTA',
  'TASK_PROGRESS',
])

const NUMERIC_METADATA_KEYS = new Set(['seq', 'index', 'id', 'ts', 'timestamp', 'time', 'code', 'status', 'event_id'])

function hasMeaningfulValue(value: unknown, key?: string): boolean {
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0 && !NUMERIC_METADATA_KEYS.has(key ?? '')
  if (typeof value === 'boolean') return value === true
  if (Array.isArray(value)) return value.some((item) => hasMeaningfulValue(item))
  if (value !== null && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).some(([k, item]) => hasMeaningfulValue(item, k))
  }
  return false
}

/**
 * Whether an SSE frame represents genuine server progress that should refresh
 * the TaskMode activity timer (excludes timeout control frames, terminal frames,
 * unknown heartbeats/keepalives, and empty/zero/false no-op chunks).
 */
export function isProgressFrame(frame: StreamFrame): boolean {
  const name = frame.event ?? ''
  if (name === 'STREAM_TIMEOUT_CONTROL' || name === 'STREAM_ERROR' || name === 'SSE_REPLY_END') {
    return false
  }
  if (name === 'SSE_ACK') return true
  if (!PROGRESS_DATA_EVENTS.has(name)) return false
  if (!frame.data) return false
  const payload = parseJsonObject(frame.data)
  if (payload === undefined) return false
  if (Object.keys(payload).length === 0) return false
  return hasMeaningfulValue(payload)
}

type ChannelEmitMode = 'notify' | 'delta' | 'chunk'
type ChannelStreamKind = 'unknown' | 'incremental' | 'cumulative'

interface TextChannelState {
  emitted: string
  pendingNotify: string
  streamKind: ChannelStreamKind
}

function computeChannelDelta(
  channel: TextChannelState,
  piece: string,
  mode: ChannelEmitMode,
): string {
  if (!piece) return ''
  let delta = piece

  if (mode === 'delta') {
    // Pure incremental token delta (`CHUNK_DELTA`): never strip against `emitted`.
    channel.pendingNotify = ''
    channel.streamKind = 'incremental'
  } else if (mode === 'notify') {
    // `STREAM_MSG_NOTIFY` carries a snapshot of the message so far.
    if (channel.emitted !== '') {
      if (piece.startsWith(channel.emitted)) delta = piece.slice(channel.emitted.length)
      else if (channel.emitted.startsWith(piece)) delta = ''
    }
    if (delta !== '') {
      channel.emitted += delta
    }
    channel.pendingNotify = channel.emitted
    return delta
  } else if (channel.pendingNotify !== '') {
    const pending = channel.pendingNotify
    channel.pendingNotify = ''
    if (piece.startsWith(pending)) {
      channel.streamKind = 'cumulative'
      delta = piece.length > pending.length ? piece.slice(pending.length) : ''
    } else {
      channel.streamKind = 'incremental'
    }
  } else if (channel.emitted !== '') {
    if (channel.streamKind === 'incremental') {
      // Already established as incremental: preserve verbatim (never swallow prefix).
      delta = piece
    } else if (channel.streamKind === 'cumulative') {
      if (piece.startsWith(channel.emitted)) {
        delta = piece.slice(channel.emitted.length)
      } else if (channel.emitted.startsWith(piece)) {
        delta = ''
      } else {
        channel.streamKind = 'incremental'
        delta = piece
      }
    } else if (piece.startsWith(channel.emitted) && piece.length > channel.emitted.length) {
      // First growth strictly extending the opening snapshot (including 1-char first frames).
      channel.streamKind = 'cumulative'
      delta = piece.slice(channel.emitted.length)
    } else {
      // Equal repeat or non-prefix continuation proves incremental chunk mode.
      channel.streamKind = 'incremental'
      delta = piece
    }
  }

  if (delta !== '') {
    channel.emitted += delta
  }
  return delta
}

/** Stateful pure SSE stream assembler (decoupled from Fetch/ReadableStream). */
export class StreamAssembler {
  private readonly callbacks: StreamCallbacks | undefined
  private readonly images: DoubaoImage[] = []
  private readonly blockState = createBlockCollectState()
  private readonly events = new Set<string>()
  private readonly telemetry: DoubaoUpstreamTelemetry = {}
  private readonly answerChannel: TextChannelState = { emitted: '', pendingNotify: '', streamKind: 'unknown' }
  private readonly thinkingChannel: TextChannelState = { emitted: '', pendingNotify: '', streamKind: 'unknown' }
  private conversationId: string | undefined
  private messageId: string | undefined
  private model: string | undefined
  private thinking = false
  private lastEventId: string | undefined
  private ended = false
  private intentionAgent: string | undefined
  private taskAgentError: string | undefined

  constructor(callbacks?: StreamCallbacks) {
    this.callbacks = callbacks
  }

  get isEnded(): boolean {
    return this.ended
  }

  handleFrame(frame: StreamFrame): void {
    const name = frame.event ?? ''
    if (name) this.events.add(name)
    if (name && this.callbacks?.onEvent) this.callbacks.onEvent(name)
    if (frame.id) this.lastEventId = frame.id
    if (!frame.data) return

    let payload: unknown
    try {
      payload = JSON.parse(frame.data)
    } catch {
      return
    }
    collectTelemetry(payload, this.telemetry)

    if (name === 'STREAM_ERROR') {
      const record = payload as { error_code?: number; error_msg?: string }
      const code = record.error_code
      const message = record.error_msg ?? 'unknown stream error'
      const rateLimited = code === CODE_RATE_LIMITED || /rate limit/i.test(message)
      if (isContentModerationNotice(message)) {
        throw new DoubaoUpstreamError(`豆包内容审核拦截了这条消息：${message}`, code, false, { kind: 'content_blocked' })
      }
      throw new DoubaoUpstreamError(
        rateLimited
          ? '豆包请求触发风控（710022004）。请停止重试并等待风控缓解；如果豆包网页出现人机验证，请完成验证。插件无法绕过风控。'
          : `Doubao stream error ${code ?? '?'}: ${message}`,
        code,
        rateLimited,
      )
    }

    if (name === 'SSE_ACK') {
      const ack = payload as { query_list?: Array<{ question_id?: string }>; ack_client_meta?: { conversation_id?: string } }
      this.conversationId = ack.ack_client_meta?.conversation_id ?? this.conversationId
      this.messageId = ack.query_list?.[0]?.question_id ?? this.messageId
      return
    }

    if (name === 'FULL_MSG_NOTIFY' || name === 'STREAM_MSG_NOTIFY') {
      const record = payload as {
        message?: { message_id?: string; ext?: unknown; content?: unknown }
        content?: { ext?: unknown; content_block?: unknown }
        ext?: unknown
      }
      this.messageId = record.message?.message_id ?? this.messageId
      this.model = this.model ?? extractModel(payload)
      this.thinking = this.thinking || extractThinking(payload)
      const ext = (record.content?.ext ?? record.message?.ext ?? record.ext) as Record<string, unknown> | undefined
      if (ext !== undefined && ext !== null && typeof ext === 'object') {
        if (typeof ext.intention_agent_name === 'string' && ext.intention_agent_name !== '') {
          this.intentionAgent = ext.intention_agent_name
        }
        if (typeof ext.expose_reason === 'string' && /agent_err_real_answer/.test(ext.expose_reason)) {
          this.taskAgentError = ext.expose_reason
        }
      }
      if (name === 'STREAM_MSG_NOTIFY') {
        const acc = { answer: [] as string[], thinking: [] as string[], images: this.images }
        collectBlocks(record.content?.content_block, acc, this.blockState)
        for (const piece of acc.thinking) {
          this.emitThinking(piece, 'notify')
        }
        for (const piece of acc.answer) {
          this.emitText(piece, 'notify')
        }
      }
      return
    }

    if (name === 'STREAM_CHUNK' || name === 'CHUNK_DELTA') {
      this.model = this.model ?? extractModel(payload)
      this.thinking = this.thinking || extractThinking(payload)
      const mode: ChannelEmitMode = name === 'CHUNK_DELTA' ? 'delta' : 'chunk'
      const acc = { answer: [] as string[], thinking: [] as string[], images: this.images }
      collectBlocks(payload, acc, this.blockState)
      for (const piece of acc.thinking) {
        this.emitThinking(piece, mode)
      }
      for (const text of acc.answer) {
        this.emitText(text, mode)
      }
      return
    }

    if (name === 'SSE_REPLY_END') {
      this.ended = true
    }
  }

  private emitThinking(piece: string, mode: ChannelEmitMode): void {
    const delta = computeChannelDelta(this.thinkingChannel, piece, mode)
    if (!delta) return
    this.callbacks?.onThinking?.(delta)
  }

  private emitText(piece: string, mode: ChannelEmitMode): void {
    const delta = computeChannelDelta(this.answerChannel, piece, mode)
    if (!delta) return
    this.callbacks?.onText?.(delta)
  }

  /** Snapshot accumulated state without requiring `SSE_REPLY_END` (used on tool handoff). */
  partialResult(): DoubaoChatResult {
    const text = this.answerChannel.emitted.trimStart()
    const reasoningText = this.thinkingChannel.emitted
    const uniqueImages = [...new Map(this.images.map((image) => [image.url, image])).values()]
    return {
      text,
      ...(this.model !== undefined ? { model: this.model } : {}),
      ...(this.conversationId !== undefined ? { conversationId: this.conversationId } : {}),
      ...(this.messageId !== undefined ? { messageId: this.messageId } : {}),
      ...(reasoningText !== '' ? { reasoningText } : {}),
      ...(this.intentionAgent !== undefined ? { intentionAgent: this.intentionAgent } : {}),
      ...(Object.keys(this.telemetry).length > 0 ? { telemetry: this.telemetry } : {}),
      images: uniqueImages,
      thinking: this.thinking || this.blockState.sawThinkingBlock === true || reasoningText !== '',
    }
  }

  finalize(): DoubaoChatResult {
    const text = this.answerChannel.emitted.trimStart()
    const reasoningText = this.thinkingChannel.emitted
    if (this.taskAgentError !== undefined) {
      throw new DoubaoUpstreamError(
        `Doubao accepted the task but its executing runtime was unreachable (${this.taskAgentError}).`,
        CODE_TASK_RUNTIME_UNAVAILABLE,
      )
    }
    if (!this.ended) {
      const received = this.answerChannel.emitted.length
      throw new DoubaoUpstreamError(
        `Doubao closed the stream before the reply finished${received > 0 ? ` after ${received} characters` : ''}; the answer is incomplete. Retry the turn.`,
        undefined,
        false,
        { truncated: true },
      )
    }
    if (isContentModerationNotice(text)) {
      throw new DoubaoUpstreamError(`豆包内容审核拦截了这条消息：${text}`, undefined, false, { kind: 'content_blocked' })
    }
    const uniqueImages = [...new Map(this.images.map((image) => [image.url, image])).values()]
    if (!text && uniqueImages.length === 0) {
      const seen = [...this.events]
      throw new DoubaoUpstreamError(
        `Doubao returned an empty completion${this.lastEventId ? ` (last event id ${this.lastEventId})` : ''}${seen.length > 0 ? `; events seen: ${seen.join(', ')}` : '; no events at all'}.`,
      )
    }
    return {
      text,
      ...(this.model !== undefined ? { model: this.model } : {}),
      ...(this.conversationId !== undefined ? { conversationId: this.conversationId } : {}),
      ...(this.messageId !== undefined ? { messageId: this.messageId } : {}),
      ...(reasoningText !== '' ? { reasoningText } : {}),
      ...(this.intentionAgent !== undefined ? { intentionAgent: this.intentionAgent } : {}),
      ...(Object.keys(this.telemetry).length > 0 ? { telemetry: this.telemetry } : {}),
      images: uniqueImages,
      thinking: this.thinking || this.blockState.sawThinkingBlock === true || reasoningText !== '',
    }
  }
}
