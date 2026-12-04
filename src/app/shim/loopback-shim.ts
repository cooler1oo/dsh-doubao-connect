/**
 * Slim loopback OpenAI-compatible HTTP shim (`src/app/shim/loopback-shim.ts`).
 *
 * Responsibilities strictly scoped to:
 *   - Loopback HTTP security gate (`LoopbackGuard`)
 *   - Request body reading & per-request cancellation/idle watchdog
 *   - `/healthz` and `/v1/chat/completions` routing (obsolete `/quota` removed)
 *   - Delegating turn orchestration to `TurnExecutor`
 *   - OpenAI SSE chunk and JSON response formatting
 *
 * @module dsh-doubao-connect/app/shim/loopback-shim
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  ConversationStore,
  PURPOSE_HEADER,
  SESSION_HEADER,
} from '../../domain/session/index.ts'
import { DoubaoStatsTracker, type DoubaoStatsView } from '../../domain/stats/index.ts'
import {
  DoubaoUpstreamError,
  KIND_STATUS,
  classifyDoubaoFailure,
  errorCodeFor,
  isRetryableFailure,
  type DoubaoErrorKind,
} from '../../domain/wire/index.ts'
import {
  AccountSession,
  FingerprintMissingError,
  SingleAccountSessionProvider,
  type AccountSessionProvider,
} from '../../infra/account/index.ts'
import { UpstreamTransport } from '../../infra/upstream/index.ts'
import type { DoubaoModelInfo } from '../../domain/catalog/index.ts'
import type { HostBridge } from '../host-bridge.ts'
import {
  TurnExecutor,
  type InboundChatRequest,
} from '../turn/index.ts'
import {
  bearerMatches,
  hostIsLoopback,
  isJsonContentType,
  originIsLoopback,
  singleHeader,
  writeJson,
  writeOpenAIError,
} from './loopback-guard.ts'

/** Cap on an inbound chat body (64 MiB per Spec §3 to support up to 20 base64 images). */
export const MAX_BODY_BYTES = 64 * 1024 * 1024

/** Streaming idle ceiling while one read is outstanding. */
export const DOUBAO_STREAM_IDLE_TIMEOUT_MS = 300_000

export interface DoubaoShim {
  baseUrl(): Promise<string>
  token(): string
  baseUrlSync(): string | undefined
  stats(): DoubaoStatsView
  resetStats(): void
  close(): Promise<void>
}

export interface DoubaoShimOptions {
  hostBridge?: HostBridge
  toolEmulation?: () => boolean
  getLiveModels?: () => readonly DoubaoModelInfo[]
  stats?: DoubaoStatsTracker
  sessionProvider?: AccountSessionProvider
  sessions?: ConversationStore
  transport?: UpstreamTransport
  turnExecutor?: TurnExecutor
  streamIdleTimeoutMs?: number
}

/** Per-request cancellation and idle-timeout watchdog. */
export function createRequestLifecycle(
  res: ServerResponse,
  options: { idleMs?: number } = {},
): { signal: AbortSignal; onActivity: () => void; clientGone: () => boolean; release: () => void } {
  const idleMs = options.idleMs ?? DOUBAO_STREAM_IDLE_TIMEOUT_MS
  const abort = new AbortController()
  let gone = false
  const onClose = (): void => {
    if (res.writableEnded) return
    gone = true
    abort.abort()
  }
  res.on('close', onClose)
  let timer: ReturnType<typeof setTimeout> | undefined
  const disarm = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const onActivity = (): void => {
    disarm()
    timer = setTimeout(() => {
      abort.abort(new Error(
        `豆包 ${Math.round(idleMs / 1000)} 秒内没有返回任何数据，已中止本次请求。`,
      ))
    }, idleMs)
    timer.unref?.()
  }
  const release = (): void => {
    disarm()
    res.off('close', onClose)
  }
  res.once('finish', release)
  res.once('close', release)
  onActivity()
  return { signal: abort.signal, onActivity, clientGone: () => gone, release }
}

function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let aborted = false
    req.on('data', (chunk: Buffer) => {
      if (aborted) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        aborted = true
        resolve(undefined)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { if (!aborted) resolve(Buffer.concat(chunks)) })
    req.on('error', () => { if (!aborted) resolve(undefined) })
  })
}

function isRetryForbidden(error: unknown, kind: DoubaoErrorKind): boolean {
  if (kind === 'rate_limited') return true
  if (error instanceof DoubaoUpstreamError && error.local) return true
  const message = (error as Error)?.message ?? ''
  return /TaskMode|STREAM_TIMEOUT_CONTROL/i.test(message)
}

function writeFailure(res: ServerResponse, error: unknown): void {
  if (res.writableEnded || res.destroyed) return
  const kind: DoubaoErrorKind = error instanceof DoubaoUpstreamError
    ? classifyDoubaoFailure(error)
    : error instanceof FingerprintMissingError
      ? 'fingerprint_missing'
      : 'network'
  const message = (error as Error)?.message ?? 'Doubao upstream failed'
  const status = KIND_STATUS[kind]
  const retryable = isRetryableFailure(error)
  const shouldRetry = !isRetryForbidden(error, kind) && retryable
  if (!res.headersSent) res.setHeader('x-should-retry', shouldRetry ? 'true' : 'false')
  writeOpenAIError(res, status, errorCodeFor(kind, retryable), message)
}

export function createLoopbackShim(options: DoubaoShimOptions = {}): DoubaoShim {
  const sessions = options.sessions ?? new ConversationStore()
  const statsTracker = options.stats ?? new DoubaoStatsTracker()
  const sessionProvider = options.sessionProvider
    ?? new SingleAccountSessionProvider(new AccountSession())
  const transport = options.transport ?? new UpstreamTransport()
  const executor = options.turnExecutor ?? new TurnExecutor({
    sessionProvider,
    sessions,
    stats: statsTracker,
    transport,
    ...(options.toolEmulation !== undefined
      ? { toolEmulation: options.toolEmulation }
      : options.hostBridge !== undefined
        ? { toolEmulation: () => options.hostBridge!.isToolEmulationEnabled() }
        : {}),
    ...(options.getLiveModels !== undefined
      ? { getLiveModels: options.getLiveModels }
      : options.hostBridge !== undefined
        ? { getLiveModels: () => options.hostBridge!.getLiveModels() }
        : {}),
  })

  const SHARED_SECRET = randomBytes(32).toString('base64url')

  const server: Server = createServer((req, res) => {
    void handle(req, res)
  })

  const ready = new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })
  server.listen(0, '127.0.0.1')

  const baseUrl = async (): Promise<string> => {
    await ready.catch(() => {})
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('doubao shim has no listening address')
    }
    return `http://127.0.0.1:${address.port}`
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!hostIsLoopback(req.headers.host)) {
        writeOpenAIError(res, 403, 'host_not_allowed', 'Host header must name the loopback interface')
        return
      }
      if (!originIsLoopback(req.headers.origin)) {
        writeOpenAIError(res, 403, 'origin_not_allowed', 'Origin must be a loopback origin')
        return
      }
      if (!bearerMatches(req, SHARED_SECRET)) {
        writeOpenAIError(res, 401, 'unauthorized', 'missing or invalid Authorization bearer')
        return
      }

      const url = req.url ?? '/'
      if (req.method === 'GET' && (url === '/healthz' || url === '/healthz/')) {
        writeJson(res, 200, { ok: true })
        return
      }

      const isChat = url.startsWith('/v1/chat/completions')
      if (!isChat || req.method !== 'POST') {
        writeOpenAIError(res, 404, 'not_found', 'unsupported route')
        return
      }
      if (!isJsonContentType(req)) {
        writeOpenAIError(res, 415, 'unsupported_media_type', 'chat requests must be application/json')
        return
      }

      const raw = await readBody(req)
      if (raw === undefined) {
        writeOpenAIError(res, 413, 'payload_too_large', 'request body exceeds the size limit')
        return
      }

      let parsed: InboundChatRequest
      try {
        parsed = JSON.parse(raw.toString('utf8')) as InboundChatRequest
      } catch {
        writeOpenAIError(res, 400, 'invalid_request', 'request body is not valid JSON')
        return
      }

      const hostSessionId = singleHeader(req, SESSION_HEADER)
      const purpose = singleHeader(req, PURPOSE_HEADER)
      const lifecycle = createRequestLifecycle(res, options.streamIdleTimeoutMs === undefined ? {} : { idleMs: options.streamIdleTimeoutMs })

      if (parsed.stream === false) {
        const turn = await executor.execute({
          request: parsed,
          ...(hostSessionId === undefined ? {} : { hostSessionId }),
          ...(purpose === undefined ? {} : { purpose }),
          signal: lifecycle.signal,
          onEvent: () => { lifecycle.onActivity() },
        })
        writeJson(res, 200, {
          id: `doubao-${turn.completedAt}`,
          object: 'chat.completion',
          created: Math.floor(turn.completedAt / 1000),
          model: turn.modelId,
          requested_model: turn.requestedModel,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: turn.content === '' && turn.toolCalls.length > 0 ? null : turn.content,
              ...(turn.reasoningText !== undefined && turn.reasoningText !== ''
                ? { reasoning_content: turn.reasoningText }
                : {}),
              ...(turn.toolCalls.length > 0
                ? {
                    tool_calls: turn.toolCalls.map((call) => ({
                      id: call.id,
                      type: 'function',
                      function: { name: call.name, arguments: call.arguments },
                    })),
                  }
                : {}),
            },
            finish_reason: turn.finishReason,
          }],
          usage: turn.usage.openai,
        })
        return
      }

      // Streaming SSE path
      const chunkId = `doubao-${randomBytes(8).toString('hex')}`
      const created = Math.floor(Date.now() / 1000)
      let headersWritten = false
      let roleSent = false
      const modelIdForStream = parsed.model ?? '0'

      const ensureSseHeaders = (): void => {
        if (headersWritten || res.headersSent) return
        headersWritten = true
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
      }
      const sendRaw = (payload: unknown): void => {
        ensureSseHeaders()
        if (!res.writableEnded && !res.destroyed) {
          res.write(`data: ${JSON.stringify(payload)}\n\n`)
        }
      }
      const sendChunk = (modelId: string, payload: { choices: unknown[]; usage?: unknown }): void => {
        sendRaw({
          id: chunkId,
          object: 'chat.completion.chunk',
          created,
          model: modelId,
          ...payload,
        })
      }

      const ensureRole = (modelId: string): void => {
        if (roleSent) return
        sendChunk(modelId, { choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })
        roleSent = true
      }

      try {
        await executor.execute({
          request: parsed,
          ...(hostSessionId === undefined ? {} : { hostSessionId }),
          ...(purpose === undefined ? {} : { purpose }),
          signal: lifecycle.signal,
          onEvent: (event) => {
            lifecycle.onActivity()
            if (event.type === 'activity') return
            if (event.type === 'thinking') {
              ensureRole(modelIdForStream)
              sendChunk(modelIdForStream, { choices: [{ index: 0, delta: { reasoning_content: event.delta }, finish_reason: null }] })
              return
            }
            if (event.type === 'text') {
              ensureRole(modelIdForStream)
              sendChunk(modelIdForStream, { choices: [{ index: 0, delta: { content: event.delta }, finish_reason: null }] })
              return
            }
            if (event.type === 'tool_calls') {
              ensureRole(modelIdForStream)
              event.calls.forEach((call, index) => {
                sendChunk(modelIdForStream, {
                  choices: [{
                    index: 0,
                    delta: {
                      tool_calls: [{
                        index,
                        id: call.id,
                        type: 'function',
                        function: { name: call.name, arguments: call.arguments },
                      }],
                    },
                    finish_reason: null,
                  }],
                })
              })
              return
            }
            ensureSseHeaders()
            ensureRole(event.modelId)
            sendChunk(event.modelId, { choices: [{ index: 0, delta: {}, finish_reason: event.finishReason }] })
            if (parsed.stream_options?.include_usage !== false) {
              sendChunk(event.modelId, { choices: [], usage: event.usage.openai })
            }
          },
        })
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n')
          res.end()
        }
      } catch (error) {
        if (lifecycle.clientGone()) return
        if (!headersWritten && !res.headersSent) {
          writeFailure(res, error)
          return
        }
        const kind: DoubaoErrorKind = error instanceof DoubaoUpstreamError
          ? classifyDoubaoFailure(error)
          : 'network'
        sendRaw({
          error: {
            message: (error as Error)?.message ?? 'Doubao upstream failed',
            type: errorCodeFor(kind, isRetryableFailure(error)),
          },
        })
        if (!res.writableEnded && !res.destroyed) {
          res.end()
        }
      }
    } catch (error) {
      writeFailure(res, error)
    }
  }

  const baseUrlSync = (): string | undefined => {
    const address = server.address()
    if (address === null || typeof address === 'string') return undefined
    return `http://127.0.0.1:${address.port}`
  }

  return {
    baseUrl,
    baseUrlSync,
    token: () => SHARED_SECRET,
    stats: () => statsTracker.snapshot(sessions.size),
    resetStats: () => { statsTracker.reset() },
    async close() {
      await ready.catch(() => {})
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000)
        timer.unref?.()
        server.close(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}
