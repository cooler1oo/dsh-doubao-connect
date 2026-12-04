/**
 * Pure HTTP upstream transport for Doubao `/chat/completion` & account probe
 * (`src/infra/upstream/upstream-transport.ts`, ADR-0001, ADR-0002 v2, ADR-0003 & Rework #39).
 *
 *   - Reuses the outer Lane A `TurnLease` — NEVER re-enters `withTurnSlot`.
 *   - Uses `AccountSession.buildApiHeaders()` / `buildApiQueryUrl()` (Fail-Closed).
 *   - TaskMode runs a bounded dual-channel state machine:
 *       * Immediate graceful SSE close once DSH tool calls are bridged.
 *       * Non-risk / non-auth tail stream errors never discard bridged tool calls.
 *       * 120s slow-thinking idle ceiling + 15s grace window after `STREAM_TIMEOUT_CONTROL`.
 *       * All valid server progress frames refresh the activity timer (empty chunks &
 *         duplicate timeout control frames do not).
 *       * Bounded timeout synchronously aborts Lane B `tool_local` polling.
 *       * Best-effort, non-blocking, RiskCircuit-safe `/chat/stop` finalize protocol
 *         on tool handoff or bounded timeout to prevent 10-minute zombie server tasks.
 *       * Zero silent downgrade to plain chat on `710010702` / timeout.
 *   - Opens `RiskCircuit` on upstream `710022004`; clears it on healthy reply.
 *
 * @module dsh-doubao-connect/infra/upstream/upstream-transport
 */
import type { EmulatedToolCall } from '../../domain/tools/index.ts'
import {
  CHAT_ENDPOINT,
  CHAT_STOP_ENDPOINT,
  CODE_RATE_LIMITED,
  CODE_SESSION_DEAD,
  DoubaoUpstreamError,
  StreamAssembler,
  buildChatBody,
  isProgressFrame,
  parseFrames,
  taskModeEnabled,
  type ChatRequestOptions,
  type DoubaoChatResult,
  type StreamCallbacks,
  type StreamFrame,
} from '../../domain/wire/index.ts'
import {
  CORE_AUTH_COOKIE_NAMES,
  type AccountSession,
  type DoubaoCredentials,
  type TurnLease,
} from '../account/index.ts'
import { resolveTaskEnvContext, taskWorkspaceOf } from './task-env.ts'
import { createTaskWatchdog } from './task-watchdog.ts'
import { runToolLocalResponder } from './tool-local-responder.ts'

export const DEFAULT_TASK_IDLE_TIMEOUT_MS = 120_000
export const DEFAULT_STREAM_TIMEOUT_GRACE_MS = 15_000
const DEFAULT_TASK_STOP_TIMEOUT_MS = 3_000

export interface UpstreamTransportOptions {
  taskIdleTimeoutMs?: number
  streamTimeoutGraceMs?: number
  headerTimeoutMs?: number
}

export interface SendTurnOptions extends ChatRequestOptions {
  callbacks?: StreamCallbacks
  credentials?: DoubaoCredentials
  taskIdleTimeoutMs?: number
  streamTimeoutGraceMs?: number
  headerTimeoutMs?: number
}

function assertValidLease(lease: TurnLease, session: AccountSession): void {
  if (!lease.isActive()) {
    throw new Error(`TurnLease for AccountSession(${session.accountId}) is no longer active`)
  }
}

function isRiskOrAuthError(error: unknown): boolean {
  if (!(error instanceof DoubaoUpstreamError)) return false
  if (error.rateLimited || error.code === CODE_RATE_LIMITED) return true
  if (error.code === CODE_SESSION_DEAD || error.kindHint === 'session_dead') return true
  return error.httpStatus === 401 || error.httpStatus === 403
}

function stopTaskBestEffort(
  session: AccountSession,
  lease: TurnLease,
  input: {
    conversationId: string | undefined
    messageId: string | undefined
    uniqueKey: string
    credentials?: DoubaoCredentials
  },
): void {
  // Never pierce an active RiskCircuit, stale epoch, caller abort, or pre-ACK turn.
  if (
    session.isRiskCircuitOpen()
    || session.getEpoch() !== lease.epoch
    || lease.signal.aborted
    || (input.conversationId === undefined && input.messageId === undefined)
  ) return
  const payload: Record<string, string> = {
    ...(input.conversationId ? { conversation_id: input.conversationId } : {}),
    ...(input.messageId ? { message_id: input.messageId } : {}),
    unique_key: input.uniqueKey,
  }
  void session
    .requestApi({
      endpoint: CHAT_STOP_ENDPOINT,
      method: 'POST',
      body: payload,
      stripHeaders: ['last-event-id'],
      ...(input.credentials === undefined ? {} : { credentials: input.credentials }),
      capturedEpoch: lease.epoch,
      timeoutMs: DEFAULT_TASK_STOP_TIMEOUT_MS,
      respectRiskCircuit: true,
      invalidateOnAuthFailure: false,
    })
    .catch(() => {})
}

async function consumeStream(
  response: Response,
  assembler: StreamAssembler,
  stopSignal: AbortSignal,
  onFrame?: (frame: StreamFrame) => void,
): Promise<DoubaoChatResult> {
  const reader = response.body?.getReader()
  if (!reader) throw new DoubaoUpstreamError('Doubao returned an empty response body.')
  const decoder = new TextDecoder()
  let buffer = ''

  const onStop = (): void => {
    void reader.cancel().catch(() => {})
  }
  if (stopSignal.aborted) {
    onStop()
  } else {
    stopSignal.addEventListener('abort', onStop, { once: true })
  }

  try {
    while (!stopSignal.aborted) {
      const { done, value } = await reader.read()
      if (done || stopSignal.aborted) break
      buffer += decoder.decode(value, { stream: true })
      const { frames, rest } = parseFrames(buffer)
      buffer = rest
      for (const frame of frames) {
        if (process.env.DSH_DOUBAO_CONNECT_DEBUG_FRAMES === '1' && frame.data) {
          process.stderr.write(`[frame ${frame.event || '(none)'}] ${frame.data.slice(0, 1500)}\n`)
        }
        onFrame?.(frame)
        assembler.handleFrame(frame)
      }
      if (assembler.isEnded) break
    }
    if (!stopSignal.aborted) {
      const tail = decoder.decode()
      if (tail) {
        const { frames, rest } = parseFrames(buffer + tail)
        buffer = rest
        for (const frame of frames) {
          onFrame?.(frame)
          assembler.handleFrame(frame)
        }
      }
    }
  } finally {
    stopSignal.removeEventListener('abort', onStop)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }

  return assembler.finalize()
}

export class UpstreamTransport {
  private readonly defaultTaskIdleTimeoutMs: number
  private readonly defaultStreamTimeoutGraceMs: number
  private readonly defaultHeaderTimeoutMs: number | undefined

  constructor(options: UpstreamTransportOptions = {}) {
    this.defaultTaskIdleTimeoutMs = options.taskIdleTimeoutMs ?? DEFAULT_TASK_IDLE_TIMEOUT_MS
    this.defaultStreamTimeoutGraceMs = options.streamTimeoutGraceMs ?? DEFAULT_STREAM_TIMEOUT_GRACE_MS
    this.defaultHeaderTimeoutMs = options.headerTimeoutMs
  }

  /** Execute a single attempt under an already-held Lane A `TurnLease`. */
  private async sendOnce(
    lease: TurnLease,
    session: AccountSession,
    prompt: string,
    options: SendTurnOptions,
  ): Promise<DoubaoChatResult> {
    assertValidLease(lease, session)
    const credentials = options.credentials ?? session.getCredentials()
    if (!credentials.ok) {
      throw new DoubaoUpstreamError(
        credentials.reason ?? 'Doubao credentials unavailable.',
        undefined,
        false,
        credentials.failureKind === 'dpapi'
          ? { kind: 'upstream', local: true }
          : { kind: 'session_dead', local: true },
      )
    }
    const missing = CORE_AUTH_COOKIE_NAMES.filter((name) => !credentials.pairs.get(name))
    if (missing.length > 0) {
      throw new DoubaoUpstreamError(
        `Doubao session cookies missing: ${missing.join(', ')}`,
        undefined,
        false,
        { kind: 'session_dead', local: true },
      )
    }

    const isTask = taskModeEnabled(options, process.env.DSH_DOUBAO_CONNECT_TASK)
    const fingerprint = session.getFingerprint()

    const bodyObj = buildChatBody(
      prompt,
      {
        ...options,
        taskMode: isTask,
        taskEnv: options.taskEnv ?? resolveTaskEnvContext(options, fingerprint),
      },
      {
        ...(process.env.DSH_DOUBAO_CONNECT_TASK === undefined ? {} : { taskEnvFlag: process.env.DSH_DOUBAO_CONNECT_TASK }),
        ...(process.env.DSH_DOUBAO_CONNECT_DEEP_THINK === undefined ? {} : { deepThinkEnvFlag: process.env.DSH_DOUBAO_CONNECT_DEEP_THINK }),
        ...(process.env.DSH_DOUBAO_CONNECT_MODE_ID === undefined ? {} : { modeIdEnvFlag: process.env.DSH_DOUBAO_CONNECT_MODE_ID }),
      },
    )
    const uniqueKey = bodyObj.option.unique_key
    const body = JSON.stringify(bodyObj)

    const laneBAbort = new AbortController()
    const sseStopAbort = new AbortController()
    const combinedSignal = AbortSignal.any([lease.signal, laneBAbort.signal])
    const sseSignal = AbortSignal.any([combinedSignal, sseStopAbort.signal])
    let laneBFatalError: DoubaoUpstreamError | undefined

    const headerTimeoutMs = options.headerTimeoutMs ?? this.defaultHeaderTimeoutMs
    let streamResult: Awaited<ReturnType<AccountSession['openApiStream']>>
    try {
      streamResult = await session.openApiStream({
        endpoint: CHAT_ENDPOINT,
        method: 'POST',
        body,
        extraHeaders: { 'content-type': 'application/json' },
        ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
        capturedEpoch: lease.epoch,
        signal: sseSignal,
        ...(headerTimeoutMs === undefined ? {} : { headerTimeoutMs }),
        respectRiskCircuit: true,
        invalidateOnAuthFailure: true,
      })
    } catch (error) {
      if (laneBFatalError !== undefined) throw laneBFatalError
      if (error instanceof DoubaoUpstreamError) throw error
      if (error instanceof Error && (error.name === 'FingerprintMissingError' || error.name === 'RiskCircuitBlockedError')) {
        throw error
      }
      if (lease.signal.aborted) throw error
      throw new DoubaoUpstreamError(
        `Doubao request did not reach the server: ${(error as Error).message}`,
        undefined,
        false,
        { transport: true },
      )
    }

    if (!streamResult.ok) {
      if (streamResult.riskTriggered) {
        throw new DoubaoUpstreamError(
          `豆包请求触发风控（${CODE_RATE_LIMITED}）：${streamResult.businessMessage ?? streamResult.rawText.slice(0, 160)}`.trim(),
          CODE_RATE_LIMITED,
          true,
          { httpStatus: streamResult.httpStatus, kind: 'rate_limited' },
        )
      }
      if (streamResult.sessionDead) {
        throw new DoubaoUpstreamError(
          `Doubao chat request failed with HTTP ${streamResult.httpStatus}. ${(streamResult.businessMessage ?? streamResult.rawText).slice(0, 200)}`.trim(),
          streamResult.businessCode === CODE_SESSION_DEAD ? CODE_SESSION_DEAD : undefined,
          false,
          { httpStatus: streamResult.httpStatus, kind: 'session_dead' },
        )
      }
      throw new DoubaoUpstreamError(
        `Doubao chat request failed with HTTP ${streamResult.httpStatus}. ${streamResult.rawText.slice(0, 200)}`,
        streamResult.businessCode,
        false,
        { httpStatus: streamResult.httpStatus },
      )
    }

    const response = streamResult.response
    let streamDone = false
    let laneBSawActivity = false
    let taskToolCalls: EmulatedToolCall[] = []
    let localOperationRejected = false

    const watchdog = createTaskWatchdog({
      enabled: isTask,
      idleTimeoutMs: options.taskIdleTimeoutMs ?? this.defaultTaskIdleTimeoutMs,
      graceTimeoutMs: options.streamTimeoutGraceMs ?? this.defaultStreamTimeoutGraceMs,
      sseStopAbort,
      laneBAbort,
    })
    watchdog.start()

    const assemblerCallbacks: StreamCallbacks = {
      onText: (delta) => {
        if (delta) watchdog.refreshActivity(true)
        options.callbacks?.onText?.(delta)
      },
      onThinking: (delta) => {
        if (delta) watchdog.refreshActivity(true)
        options.callbacks?.onThinking?.(delta)
      },
      onEvent: (event) => {
        options.callbacks?.onEvent?.(event)
      },
    }
    const assembler = new StreamAssembler(assemblerCallbacks)

    const responderPromise = isTask
      ? runToolLocalResponder({
          uniqueKey,
          session,
          capturedEpoch: lease.epoch,
          isStreamDone: () => streamDone || sseStopAbort.signal.aborted,
          signal: combinedSignal,
          declaredTools: options.declaredTools ?? [],
          onActivity: () => {
            laneBSawActivity = true
            watchdog.refreshActivity(true)
          },
          onToolCalls: (calls) => {
            if (calls.length === 0) return
            taskToolCalls = calls
            watchdog.clear()
            if (!sseStopAbort.signal.aborted) {
              sseStopAbort.abort(new Error('DSH_TOOL_HANDOFF'))
            }
          },
          onFatalError: (err) => {
            watchdog.clear()
            laneBFatalError = err
            laneBAbort.abort(err)
          },
          ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
          workspaceRoot: taskWorkspaceOf(options),
        })
          .then((rejected) => { localOperationRejected = rejected })
          .catch(() => {})
      : Promise.resolve()

    let result: DoubaoChatResult | undefined
    let streamError: unknown
    try {
      result = await consumeStream(response, assembler, sseSignal, (frame) => {
        if (frame.event === 'SSE_REPLY_END') {
          watchdog.clear()
        } else if (frame.event === 'STREAM_TIMEOUT_CONTROL') {
          watchdog.armGraceTimer()
        } else if (isProgressFrame(frame)) {
          watchdog.refreshActivity(true)
        }
      })
    } catch (error) {
      streamError = error
    } finally {
      watchdog.clear()
      streamDone = true
      const timeoutErr = watchdog.getTimeoutError()
      const shouldAbortLaneB = timeoutErr !== undefined
        || streamError !== undefined
        || taskToolCalls.length > 0
        || !laneBSawActivity
      if (shouldAbortLaneB && !laneBAbort.signal.aborted) {
        laneBAbort.abort(timeoutErr ?? streamError ?? new Error('SSE_STREAM_ENDED'))
      }
      await responderPromise
    }

    if (laneBFatalError !== undefined) throw laneBFatalError
    if (isRiskOrAuthError(streamError)) throw streamError

    const boundedTimeoutError = watchdog.getTimeoutError()
    const snapshot = result ?? assembler.partialResult()
    const shouldStopTask = isTask
      && !assembler.isEnded
      && (taskToolCalls.length > 0 || boundedTimeoutError !== undefined)
    if (shouldStopTask) {
      stopTaskBestEffort(session, lease, {
        conversationId: snapshot.conversationId,
        messageId: snapshot.messageId,
        uniqueKey,
        ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
      })
    }

    if (taskToolCalls.length > 0) {
      return { ...snapshot, toolCalls: taskToolCalls }
    }
    if (boundedTimeoutError !== undefined && !(assembler.isEnded && result !== undefined)) {
      throw boundedTimeoutError
    }
    if (localOperationRejected) {
      throw new DoubaoUpstreamError(
        'LOCAL_EXECUTION_UNAVAILABLE: Doubao task mode requested a local operation, but this plugin did not execute it through DSH tools.',
        undefined,
        false,
        { kind: 'upstream' },
      )
    }
    if (streamError !== undefined) throw streamError
    if (result === undefined) throw new Error('Doubao stream ended without a result')
    return result
  }

  /**
   * Send a chat turn reusing the outer Lane A lease.
   * Opens RiskCircuit on 710022004; never silently downgrades TaskMode to plain chat.
   */
  async sendTurn(
    lease: TurnLease,
    session: AccountSession,
    prompt: string,
    options: SendTurnOptions = {},
  ): Promise<DoubaoChatResult> {
    assertValidLease(lease, session)
    const wantedTask = taskModeEnabled(options, process.env.DSH_DOUBAO_CONNECT_TASK)
    try {
      const res = await this.sendOnce(lease, session, prompt, { ...options, taskMode: wantedTask })
      session.clearRiskCircuit(lease.epoch)
      return res
    } catch (error) {
      if (error instanceof DoubaoUpstreamError && !error.local && (error.code === CODE_RATE_LIMITED || error.rateLimited)) {
        session.openRiskCircuit(lease.epoch, error.message)
      }
      throw error
    }
  }
}
