/**
 * Convenience single-account upstream facade backed by `AccountSession` and
 * `UpstreamTransport`. Used by CLI tools, smoke scripts, and unit tests.
 *
 * @module dsh-doubao-connect/infra/upstream/default-client
 */
import {
  CODE_RATE_LIMITED,
  DoubaoUpstreamError,
  buildChatBody as domainBuildChatBody,
  buildGeneralTaskParam as domainBuildGeneralTaskParam,
  taskModeEnabled as domainTaskModeEnabled,
  type ChatRequestOptions,
  type DoubaoChatResult,
  type StreamCallbacks,
} from '../../domain/wire/index.ts'
import {
  AccountSession,
  RiskCircuitBlockedError,
  buildApiHeaders,
  buildApiQueryUrl,
  readAccountFingerprint,
  type DoubaoCredentials,
  type WebFingerprint,
} from '../account/index.ts'
import { resolveTaskEnvContext } from './task-env.ts'
import { UpstreamTransport } from './upstream-transport.ts'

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
