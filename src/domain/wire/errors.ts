/**
 * Upstream error types, business codes, classification, retry policy,
 * content moderation detection, and OpenAI error mapping.
 *
 * Pure domain logic — zero Node I/O.
 *
 * @module dsh-doubao-connect/domain/wire/errors
 */

export type DoubaoErrorKind =
  | 'rate_limited'
  | 'quota_exhausted'
  | 'session_dead'
  | 'network'
  | 'upstream'
  | 'task_runtime_unavailable'
  | 'context_overflow'
  | 'content_blocked'
  | 'fingerprint_missing'
  | 'invalid_request'

/** The server's business code for "this session is not valid". */
export const CODE_SESSION_DEAD = 710012001

/** The server's business code for a risk-control slider challenge. */
export const CODE_RATE_LIMITED = 710022004

/**
 * Business code when a task turn's executing runtime is unavailable, or when
 * `tool_local/msg/ack` is polled before the next seq is created on the server.
 */
export const CODE_TASK_RUNTIME_UNAVAILABLE = 710010702

/** Business code for "common invalid param" (dead conversation_id or > 256 KiB prompt). */
export const CODE_INVALID_PARAM = 710020202

/** Doubao's measured UTF-8 byte ceiling for message text (256 KiB). */
export const DOUBAO_MAX_BODY_BYTES = 262_144

export interface DoubaoUpstreamErrorMeta {
  httpStatus?: number
  transport?: boolean
  truncated?: boolean
  kind?: DoubaoErrorKind
  local?: boolean
}

export class DoubaoUpstreamError extends Error {
  readonly httpStatus: number | undefined
  readonly transport: boolean
  readonly truncated: boolean
  readonly kindHint: DoubaoErrorKind | undefined
  readonly local: boolean
  readonly code: number | undefined
  readonly rateLimited: boolean

  constructor(
    message: string,
    code?: number,
    rateLimited = false,
    meta: DoubaoUpstreamErrorMeta = {},
  ) {
    super(message)
    this.name = 'DoubaoUpstreamError'
    this.code = code
    this.rateLimited = rateLimited
    this.httpStatus = meta.httpStatus
    this.transport = meta.transport === true
    this.truncated = meta.truncated === true
    this.kindHint = meta.kind
    this.local = meta.local === true
  }
}

const utf8Encoder = new TextEncoder()

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

export function isInvalidParamFailure(error: unknown): boolean {
  return error instanceof DoubaoUpstreamError && error.code === CODE_INVALID_PARAM
}

/** Relabel 710020202 as `context_overflow` when the prompt exceeds 256 KiB UTF-8. */
export function overflowIfOversized(error: unknown, prompt: string): unknown {
  if (!isInvalidParamFailure(error)) return error
  const bytes = utf8ByteLength(prompt)
  if (bytes <= DOUBAO_MAX_BODY_BYTES) return error
  return new DoubaoUpstreamError(
    `context window exceeded: 豆包请求体 ${bytes} 字节，超过上限 ${DOUBAO_MAX_BODY_BYTES} 字节（256 KiB）。`
      + '请压缩上下文或缩短单条消息后重试。',
    undefined,
    false,
    { kind: 'context_overflow' },
  )
}

export function classifyDoubaoFailure(error: DoubaoUpstreamError): DoubaoErrorKind {
  if (error.kindHint !== undefined) return error.kindHint
  if (error.rateLimited || error.code === CODE_RATE_LIMITED) return 'rate_limited'
  if (error.code === CODE_TASK_RUNTIME_UNAVAILABLE) return 'task_runtime_unavailable'
  if (error.code === CODE_SESSION_DEAD) return 'session_dead'
  if (error.httpStatus === 401 || error.httpStatus === 403) return 'session_dead'
  if (error.httpStatus === 429) return 'quota_exhausted'
  if (error.transport) return 'network'
  return 'upstream'
}

export function isRetryableFailure(error: unknown): boolean {
  if (!(error instanceof DoubaoUpstreamError)) return false
  if (error.transport) return true
  if (error.code === CODE_TASK_RUNTIME_UNAVAILABLE) return true
  if (error.httpStatus !== undefined) return error.httpStatus >= 500
  return false
}

/** HTTP status each Doubao failure class surfaces as on the OpenAI shim. */
export const KIND_STATUS: Readonly<Record<DoubaoErrorKind, number>> = {
  context_overflow: 400,
  rate_limited: 429,
  quota_exhausted: 429,
  session_dead: 401,
  network: 502,
  upstream: 502,
  task_runtime_unavailable: 409,
  content_blocked: 400,
  fingerprint_missing: 412,
  invalid_request: 400,
}

/** Map a Doubao failure class to the OpenAI `error.type` / `error.code` string. */
export function errorCodeFor(kind: DoubaoErrorKind, retryable: boolean): string {
  if (kind === 'context_overflow') return 'CONTEXT_WINDOW_EXCEEDED'
  if (kind === 'rate_limited') return 'RISK_CHALLENGE'
  if (kind === 'quota_exhausted') return 'RATE_LIMIT'
  if (kind === 'content_blocked') return 'CONTENT_BLOCKED'
  if (kind === 'fingerprint_missing') return 'fingerprint_missing'
  if (kind === 'invalid_request') return 'invalid_request'
  if (kind === 'network') return retryable ? 'TIMEOUT' : 'SERVER'
  return 'SERVER'
}

/** User-facing guidance per error class (ADR-0001 & ADR-0003). */
export const DOUBAO_ERROR_HINTS: Readonly<Record<DoubaoErrorKind, string>> = {
  rate_limited:
    '豆包请求触发风控（710022004）—— 这是人机验证（滑块），不是普通限流，插件不会也无法绕过。'
    + '先对齐网页身份（多数情况就是它引起的）：dsh-doubao-connect-doctor --fingerprint，'
    + '再 --resume 解除本地冷却；仍被要求验证时用 --verify 打开官方页面人工过滑块。',
  quota_exhausted:
    '豆包额度已用尽。请等待额度窗口重置，或在豆包客户端查看「订阅与额度管理」。',
  session_dead:
    '豆包登录态失效。请在豆包客户端重新登录，然后重试。',
  network:
    '连接豆包失败（网络或超时）。请检查网络后重试。',
  task_runtime_unavailable:
    '豆包把这个账号路由到了「工作任务」代理，而该任务的执行运行时只存在于豆包客户端进程里，外部客户端接不上。请打开豆包客户端，把输入框上方的开关切回「对话」，然后重试；需要多步执行的话，交给 DSH 自己的工具来做。',
  upstream:
    '豆包返回了错误响应（不是网络问题，重试通常无效）。',
  content_blocked:
    '豆包的内容审核拦截了这条消息 —— 不是网络、额度或滑块风控的问题。插件不会也无法绕过内容审核。'
    + '请换一种表达、或把问题拆小后重试；如果是误判，在豆包客户端长按该条消息 →「反馈与举报」。'
    + '反复触发可能导致账号被限制。',
  context_overflow:
    '这次请求的内容超过了豆包单次请求上限（256 KiB 的 UTF-8 文本，约 26 万 ASCII 字符）。请压缩上下文或缩短单条消息后重试；DSH 通常会自动压缩并重发。',
  fingerprint_missing:
    '缺少有效的网页身份指纹（WebFingerprint），已拒绝向上游发送请求以避免触发 710022004 风控。请重新扫码登录或运行 dsh-doubao-connect-doctor --fingerprint 抓取网页指纹。',
  invalid_request:
    '请求参数或附件格式无效，请检查消息内容或图片格式后重试。',
}

/** Whether a short text is Doubao's content-moderation notice rather than an answer. */
export function isContentModerationNotice(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed === '' || trimmed.length > 200) return false
  const flagged = /涉嫌违反|违反[^。！？\n]{0,6}使用规范/.test(trimmed)
  const appeal = /反馈与举报/.test(trimmed)
  const instruction = /长按|本条消息|该内容|这条消息/.test(trimmed)
  return flagged && appeal && instruction
}

/** Whether a failure is the server's slider challenge itself (excluding local cooldown). */
export function isRiskChallengeFailure(error: unknown): boolean {
  if (!(error instanceof DoubaoUpstreamError)) return false
  if (error.local) return false
  return error.code === CODE_RATE_LIMITED || error.rateLimited
}

export function describeDoubaoFailure(error: unknown): string {
  if (error instanceof DoubaoUpstreamError) {
    const kind = classifyDoubaoFailure(error)
    if (error.local && kind === 'rate_limited') {
      return `${error.message}（如果已经在官方页面完成过人机验证，运行 dsh-doubao-connect-doctor --resume 立即解除本地冷却。）`
    }
    if (error.local) {
      return error.message
    }
    return `${DOUBAO_ERROR_HINTS[kind]}（${error.message}）`
  }
  return `豆包请求失败：${(error as Error)?.message ?? String(error)}`
}
