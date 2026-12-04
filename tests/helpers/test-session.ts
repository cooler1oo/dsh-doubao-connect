/**
 * Explicit per-test AccountSession + UpstreamTransport factory and shared
 * test fixtures (zero module-level singletons, portable temp paths).
 */
import { join } from 'node:path'
import {
  CODE_RATE_LIMITED,
  DoubaoUpstreamError,
  buildChatBody as domainBuildChatBody,
  buildGeneralTaskParam as domainBuildGeneralTaskParam,
  taskModeEnabled as domainTaskModeEnabled,
  type ChatRequestOptions,
  type DoubaoChatResult,
  type StreamCallbacks,
} from '../../src/domain/wire/index.ts'
import {
  AccountSession,
  RiskCircuitBlockedError,
  SingleAccountSessionProvider,
  buildApiHeaders,
  buildApiQueryUrl,
  readAccountFingerprint,
  type WebFingerprint,
  type AccountSessionOptions,
  type DoubaoCredentials,
} from '../../src/infra/account/index.ts'
import {
  UpstreamTransport,
  applyTaskBookkeeping,
  resolveTaskEnvContext,
} from '../../src/infra/upstream/index.ts'
import { createDoubaoShim, type DoubaoShim, type DoubaoShimOptions } from '../../src/app/shim/index.ts'
export { applyTaskBookkeeping }

export const TEST_FINGERPRINT: WebFingerprint = {
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36',
  referer: 'https://www.doubao.com/chat/',
  secChUa: '"Google Chrome";v="135", "Chromium";v="135"',
  query: { aid: '497858', device_id: 'dev-1', device_platform: 'web', client_platform: 'web' },
}

export function makeTestCredentials(tag = 'default', msToken = `ms-${tag}`): DoubaoCredentials {
  const pairs = new Map<string, string>([
    ['sessionid', `sid-${tag}`],
    ['sessionid_ss', `sidss-${tag}`],
    ['sid_tt', `sidtt-${tag}`],
    ['uid_tt', `uid-${tag}`],
    ['msToken', msToken],
  ])
  const header = [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  return { ok: true, header, pairs }
}

export const TEST_CREDS: DoubaoCredentials = makeTestCredentials('default', 'ms1')

export function makeTestSession(options: {
  tag: string
  tempDir: string
  credentials?: DoubaoCredentials
  fingerprint?: WebFingerprint | null
  riskCooldownMs?: number
  minIntervalMs?: number
  jitterMaxMs?: number
  fetch?: AccountSessionOptions['fetch']
}): AccountSession {
  const creds = options.credentials ?? TEST_CREDS
  const fp = options.fingerprint === null ? undefined : (options.fingerprint ?? TEST_FINGERPRINT)
  return new AccountSession({
    accountId: `acc-${options.tag}`,
    loadCredentials: () => creds,
    loadFingerprint: () => fp,
    riskStatePath: join(options.tempDir, `risk-${options.tag}.json`),
    ...(options.riskCooldownMs === undefined ? {} : { riskCooldownMs: options.riskCooldownMs }),
    minIntervalMs: options.minIntervalMs ?? 0,
    jitterMaxMs: options.jitterMaxMs ?? 0,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  })
}

export function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers)
  if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  return new Response(JSON.stringify(body), { status: 200, ...init, headers })
}

export function sseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

export function sseResponse(chunks: string[], init: ResponseInit = {}): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  const headers = new Headers(init.headers)
  headers.set('content-type', 'text/event-stream')
  return new Response(body, { status: 200, ...init, headers })
}

export function createTestUpstream(options: AccountSessionOptions = {}) {
  const session = new AccountSession(options)
  const transport = new UpstreamTransport()

  const streamChat = async (
    prompt: string,
    chatOptions: ChatRequestOptions & {
      signal?: AbortSignal
      callbacks?: StreamCallbacks
      credentials?: DoubaoCredentials
    } = {},
  ): Promise<DoubaoChatResult> => {
    try {
      return await session.withTurnSlot(chatOptions.signal, (lease) =>
        transport.sendTurn(lease, session, prompt, chatOptions),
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

  return { session, transport, streamChat }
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

export function buildGeneralTaskParam(localMessageId: string, workspace: string, prompt?: string) {
  const env = resolveTaskEnvContext({ workspace }, readAccountFingerprint())
  return domainBuildGeneralTaskParam(localMessageId, env, prompt)
}

export function taskModeEnabled(options: ChatRequestOptions): boolean {
  return domainTaskModeEnabled(options, process.env.DSH_DOUBAO_CONNECT_TASK)
}

export function buildHeaders(
  credentials: DoubaoCredentials,
  extra: Record<string, string> = {},
  fingerprint: Partial<WebFingerprint> | null = null,
): Record<string, string> {
  const fp = fingerprint && fingerprint.userAgent && fingerprint.referer && fingerprint.secChUa
    ? { userAgent: fingerprint.userAgent, referer: fingerprint.referer, secChUa: fingerprint.secChUa, query: fingerprint.query ?? {} }
    : readAccountFingerprint()
  return buildApiHeaders({ fingerprint: fp, cookieHeader: credentials.header, extra })
}

export function buildQueryUrl(
  endpoint: string,
  msToken?: string,
  fingerprint: Partial<WebFingerprint> | null = null,
): string {
  const fp = fingerprint && fingerprint.userAgent && fingerprint.referer && fingerprint.secChUa
    ? { userAgent: fingerprint.userAgent, referer: fingerprint.referer, secChUa: fingerprint.secChUa, query: fingerprint.query ?? {} }
    : readAccountFingerprint()
  return buildApiQueryUrl(endpoint, fp, msToken)
}

export function makeTestSessionProvider(
  credentials: DoubaoCredentials | (() => DoubaoCredentials),
  options: Omit<AccountSessionOptions, 'loadCredentials'> = {},
): SingleAccountSessionProvider {
  const loadCredentials = typeof credentials === 'function' ? credentials : () => credentials
  return new SingleAccountSessionProvider(new AccountSession({
    minIntervalMs: 0,
    jitterMaxMs: 0,
    ...options,
    loadCredentials,
  }))
}

export function createTestShim(
  options: DoubaoShimOptions & { credentials?: DoubaoCredentials | (() => DoubaoCredentials) } = {},
): DoubaoShim {
  const { credentials, ...rest } = options
  return createDoubaoShim({
    ...rest,
    ...(rest.sessionProvider !== undefined || credentials === undefined
      ? {}
      : { sessionProvider: makeTestSessionProvider(credentials) }),
  })
}
