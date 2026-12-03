/**
 * Compatibility facade delegating to `src/domain/wire/` and `src/infra/upstream/`
 * (pending #19 cleanup). Automatic browser-relay fallback is removed per ADR-0003.
 *
 * @module dsh-doubao-connect/upstream
 */
import {
  isTaskBookkeeping,
  unsupportedLocalTaskResult,
} from './domain/tools/index.ts'
import {
  ACCOUNT_ENDPOINT,
  ACTION_BAR_BRIEF_LIST_ENDPOINT,
  CHAT_ENDPOINT,
  CODE_RATE_LIMITED,
  DEFAULT_BOT_ID,
  DOUBAO_ERROR_HINTS,
  DoubaoUpstreamError,
  QUOTA_ENDPOINT,
  TOOL_LOCAL_ACK_ENDPOINT,
  TOOL_LOCAL_COMPLETE_ENDPOINT,
  TOOL_LOCAL_UPLOAD_ENDPOINT,
  assembleReplyText,
  buildChatBody as domainBuildChatBody,
  buildGeneralTaskParam as domainBuildGeneralTaskParam,
  classifyDoubaoFailure,
  collectBlocks,
  createBlockCollectState,
  describeDoubaoFailure,
  extractModel,
  isContentModerationNotice,
  isInvalidParamFailure,
  isRetryableFailure,
  isRiskChallengeFailure,
  parseFrames,
  taskModeEnabled as domainTaskModeEnabled,
  withImagePrefix,
  type BlockCollectState,
  type ChatRequestOptions,
  type DoubaoAttachment,
  type DoubaoChatResult,
  type DoubaoContextWindowUsage,
  type DoubaoErrorKind,
  type DoubaoImage,
  type DoubaoMessage,
  type DoubaoUpstreamErrorMeta,
  type DoubaoUpstreamTelemetry,
  type StreamCallbacks,
} from './domain/wire/index.ts'
import {
  AccountSession,
  RiskCircuitBlockedError,
  buildApiHeaders,
  buildApiQueryUrl,
  readAccountFingerprint,
  type DoubaoCredentials,
  type WebFingerprint,
} from './infra/account/index.ts'
import {
  UpstreamTransport,
  applyTaskBookkeeping,
  probeAccount,
  resolveTaskEnvContext,
  taskWorkspaceOf,
} from './infra/upstream/index.ts'

export {
  ACCOUNT_ENDPOINT,
  ACTION_BAR_BRIEF_LIST_ENDPOINT,
  CHAT_ENDPOINT,
  DEFAULT_BOT_ID,
  DOUBAO_ERROR_HINTS,
  DoubaoUpstreamError,
  QUOTA_ENDPOINT,
  TOOL_LOCAL_ACK_ENDPOINT,
  TOOL_LOCAL_COMPLETE_ENDPOINT,
  TOOL_LOCAL_UPLOAD_ENDPOINT,
  applyTaskBookkeeping,
  assembleReplyText,
  classifyDoubaoFailure,
  collectBlocks,
  createBlockCollectState,
  describeDoubaoFailure,
  extractModel,
  isContentModerationNotice,
  isInvalidParamFailure,
  isRetryableFailure,
  isRiskChallengeFailure,
  isTaskBookkeeping,
  parseFrames,
  probeAccount,
  taskWorkspaceOf,
  unsupportedLocalTaskResult,
  withImagePrefix,
  type BlockCollectState,
  type ChatRequestOptions,
  type DoubaoAttachment,
  type DoubaoChatResult,
  type DoubaoContextWindowUsage,
  type DoubaoErrorKind,
  type DoubaoImage,
  type DoubaoMessage,
  type DoubaoUpstreamErrorMeta,
  type DoubaoUpstreamTelemetry,
  type StreamCallbacks,
}

export const DOUBAO_VERSION = '2.31.4'
export const RUNTIME_VERSION = '3.39.0'

export interface DoubaoBrowserFingerprint {
  userAgent?: string
  referer?: string
  secChUa?: string
  query?: Record<string, string>
}

const defaultSession = new AccountSession()
const defaultTransport = new UpstreamTransport()

function toWebFingerprint(fp: DoubaoBrowserFingerprint | null | undefined): WebFingerprint | undefined {
  if (fp === null || fp === undefined) return defaultSession.getFingerprint()
  if (typeof fp.userAgent === 'string' && typeof fp.referer === 'string' && typeof fp.secChUa === 'string') {
    return {
      userAgent: fp.userAgent,
      referer: fp.referer,
      secChUa: fp.secChUa,
      query: fp.query ?? {},
    }
  }
  return defaultSession.getFingerprint()
}

export function buildHeaders(
  credentials: DoubaoCredentials,
  extra: Record<string, string> = {},
  fingerprint: DoubaoBrowserFingerprint | null = null,
): Record<string, string> {
  return buildApiHeaders({
    fingerprint: toWebFingerprint(fingerprint),
    cookieHeader: defaultSession.applyRenewals(credentials.header),
    extra,
  })
}

export function buildQueryUrl(
  endpoint: string,
  msToken?: string,
  fingerprint: DoubaoBrowserFingerprint | null = null,
): string {
  return buildApiQueryUrl(endpoint, toWebFingerprint(fingerprint), msToken)
}

export function taskModeEnabled(options: ChatRequestOptions): boolean {
  return domainTaskModeEnabled(options, process.env.DSH_DOUBAO_CONNECT_TASK)
}

export function buildGeneralTaskParam(
  localMessageId: string,
  workspace: string,
  prompt?: string,
): Record<string, unknown> {
  const env = resolveTaskEnvContext({ workspace }, readAccountFingerprint())
  return domainBuildGeneralTaskParam(localMessageId, env, prompt)
}

export function buildChatBody(prompt: string, options: ChatRequestOptions = {}) {
  const env = options.taskEnv ?? resolveTaskEnvContext(options, readAccountFingerprint())
  return domainBuildChatBody(
    prompt,
    { ...options, taskEnv: env },
    {
      ...(process.env.DSH_DOUBAO_CONNECT_TASK === undefined ? {} : { taskEnvFlag: process.env.DSH_DOUBAO_CONNECT_TASK }),
      ...(process.env.DSH_DOUBAO_CONNECT_DEEP_THINK === undefined ? {} : { deepThinkEnvFlag: process.env.DSH_DOUBAO_CONNECT_DEEP_THINK }),
      ...(process.env.DSH_DOUBAO_CONNECT_MODE_ID === undefined ? {} : { modeIdEnvFlag: process.env.DSH_DOUBAO_CONNECT_MODE_ID }),
    },
  )
}

export function riskCircuitRemainingMs(): number {
  return defaultSession.riskCircuitRemainingMs()
}

export function clearRiskCircuit(): void {
  defaultSession.clearRiskCircuit(defaultSession.getEpoch())
}

export function invalidateRenewals(): void {
  defaultSession.invalidateEpoch()
}

export function applyRenewals(header: string): string {
  return defaultSession.applyRenewals(header)
}

export async function streamChat(
  prompt: string,
  options: ChatRequestOptions & {
    signal?: AbortSignal
    callbacks?: StreamCallbacks
    credentials?: DoubaoCredentials
  } = {},
): Promise<DoubaoChatResult> {
  try {
    return await defaultSession.withTurnSlot(options.signal, (lease) =>
      defaultTransport.sendTurn(lease, defaultSession, prompt, options),
    )
  } catch (error) {
    if (error instanceof RiskCircuitBlockedError) {
      throw new DoubaoUpstreamError(error.message, CODE_RATE_LIMITED, true, {
        kind: 'rate_limited',
        local: true,
      })
    }
    throw error
  }
}

export async function chat(
  prompt: string,
  options: ChatRequestOptions & {
    signal?: AbortSignal
    callbacks?: StreamCallbacks
    credentials?: DoubaoCredentials
  } = {},
): Promise<DoubaoChatResult> {
  return streamChat(prompt, options)
}