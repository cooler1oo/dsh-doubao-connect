/**
 * Lane B `tool_local` responder for TaskMode (`Agent-GeneralTask`) turns
 * (ADR-0001, Spec §2.2, Adversarial Review Log #1 & #3, Rework #39).
 *
 *   - Routes HTTP through `AccountSession.requestApi()` (private `doubao-http.ts`).
 *   - Queue-free: never acquires Lane A `withTurnSlot` (zero deadlock).
 *   - Bound to `AbortSignal.any([turnSignal, epochSignal])` so relogin,
 *     bounded timeout, or cancellation immediately terminates polling.
 *   - On `710022004`: immediately opens RiskCircuit (`capturedEpoch`) and
 *     aborts the turn via `onFatalError`.
 *   - On `710012001` (or HTTP 401/403): immediately calls
 *     `invalidateEpoch(capturedEpoch, { clearDiskCredentials: true })` and
 *     aborts the turn via `onFatalError`.
 *   - Distinguishes normal "not ready" polling code (`710010702`) from
 *     unexpected errors: `710010702` never increments the consecutive error
 *     counter; unexpected errors use exponential backoff with a hard cap of 5.
 *   - Ack resilience (#39): once valid DSH tool calls are parsed, transient
 *     non-risk / non-auth failures on `upload_command_result` or `msg/complete`
 *     never discard the bridged tool calls.
 *
 * @module dsh-doubao-connect/infra/upstream/tool-local-responder
 */
import {
  isTaskBookkeeping,
  taskWorkspaceOperationsToDshCalls,
  type EmulatedToolCall,
  type InboundTool,
} from '../../domain/tools/index.ts'
import {
  CODE_RATE_LIMITED,
  CODE_SESSION_DEAD,
  CODE_TASK_RUNTIME_UNAVAILABLE,
  DoubaoUpstreamError,
  TOOL_LOCAL_ACK_ENDPOINT,
  TOOL_LOCAL_COMPLETE_ENDPOINT,
  TOOL_LOCAL_UPLOAD_ENDPOINT,
} from '../../domain/wire/index.ts'
import {
  RiskCircuitBlockedError,
  type AccountSession,
  type DoubaoCredentials,
  type DoubaoHttpResult,
} from '../account/index.ts'
import { applyTaskBookkeeping, logTaskBridgeFailure } from './task-env.ts'

export const DEFAULT_TOOL_LOCAL_POLL_MS = 180
export const DEFAULT_TOOL_LOCAL_BACKOFF_BASE_MS = 250
export const MAX_CONSECUTIVE_TOOL_LOCAL_ERRORS = 5
const TOOL_LOCAL_HTTP_TIMEOUT_MS = 15_000

/** Codes indicating the server simply has not created `seq` yet (normal polling). */
const NORMAL_NOT_READY_CODES = new Set<number>([CODE_TASK_RUNTIME_UNAVAILABLE])

export interface ToolLocalResponderOptions {
  uniqueKey: string
  session: AccountSession
  capturedEpoch: number
  isStreamDone: () => boolean
  signal: AbortSignal
  declaredTools: readonly InboundTool[]
  onToolCalls: (calls: EmulatedToolCall[]) => void
  onFatalError?: (error: DoubaoUpstreamError) => void
  onActivity?: () => void
  credentials?: DoubaoCredentials
  workspaceRoot?: string
  pollIntervalMs?: number
  baseBackoffMs?: number
  maxConsecutiveErrors?: number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return }
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

interface PostOutcome {
  ok: boolean
  fatal?: boolean
  httpStatus?: number
  payload?: Record<string, unknown>
}

export async function runToolLocalResponder(
  options: ToolLocalResponderOptions,
): Promise<boolean> {
  const {
    uniqueKey,
    session,
    capturedEpoch,
    isStreamDone,
    signal,
    declaredTools,
    onToolCalls,
    onFatalError,
    onActivity,
    workspaceRoot,
  } = options
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_TOOL_LOCAL_POLL_MS
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_TOOL_LOCAL_BACKOFF_BASE_MS
  const maxConsecutiveErrors = options.maxConsecutiveErrors ?? MAX_CONSECUTIVE_TOOL_LOCAL_ERRORS
  const sleep = options.sleep ?? abortableSleep

  const fp = session.getFingerprint()
  const deviceId = fp?.query?.device_id ?? ''
  const aid = fp?.query?.aid ?? ''

  let localOperationRejected = false

  const triggerRiskCircuit = (detail?: string): void => {
    const err = new DoubaoUpstreamError(
      detail
        ? `豆包请求触发风控（710022004）：${detail}`
        : '豆包请求触发风控（710022004）。请停止重试并等待风控缓解。',
      CODE_RATE_LIMITED,
      true,
      { kind: 'rate_limited' },
    )
    session.openRiskCircuit(capturedEpoch, `tool_local 710022004${detail ? `: ${detail}` : ''}`)
    onFatalError?.(err)
  }

  const triggerSessionDead = (detail?: string, httpStatus?: number): void => {
    const err = new DoubaoUpstreamError(
      detail ?? 'Doubao session rejected on tool_local (710012001).',
      httpStatus === undefined ? CODE_SESSION_DEAD : undefined,
      false,
      { kind: 'session_dead', ...(httpStatus === undefined ? {} : { httpStatus }) },
    )
    session.invalidateEpoch(capturedEpoch, { clearDiskCredentials: true })
    onFatalError?.(err)
  }

  const postToolJson = async (endpoint: string, payload: Record<string, unknown>): Promise<PostOutcome> => {
    let res: DoubaoHttpResult<Record<string, unknown>>
    try {
      res = await session.requestApi<Record<string, unknown>>({
        endpoint,
        method: 'POST',
        body: payload,
        extraHeaders: {
          'content-type': 'application/json',
          accept: 'application/json, text/plain, */*',
        },
        stripHeaders: ['last-event-id'],
        ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
        capturedEpoch,
        signal,
        timeoutMs: TOOL_LOCAL_HTTP_TIMEOUT_MS,
        respectRiskCircuit: true,
        invalidateOnAuthFailure: false,
      })
    } catch (error) {
      if (error instanceof RiskCircuitBlockedError) {
        onFatalError?.(
          new DoubaoUpstreamError(error.message, CODE_RATE_LIMITED, true, {
            kind: 'rate_limited',
            local: true,
          }),
        )
        return { ok: false, fatal: true }
      }
      throw error
    }

    if (res.riskTriggered) {
      triggerRiskCircuit(res.businessMessage)
      return { ok: false, fatal: true, httpStatus: res.httpStatus }
    }
    if (res.sessionDead) {
      const authStatus = res.httpStatus === 401 || res.httpStatus === 403 ? res.httpStatus : undefined
      triggerSessionDead(
        authStatus !== undefined ? `Doubao tool_local HTTP ${authStatus}` : res.businessMessage,
        authStatus,
      )
      return { ok: false, fatal: true, httpStatus: res.httpStatus }
    }
    if (!res.ok || res.payload === undefined) {
      return { ok: false, httpStatus: res.httpStatus }
    }
    return { ok: true, httpStatus: res.httpStatus, payload: res.payload }
  }

  const checkControlCode = (outcome: PostOutcome): 'fatal' | 'ok' | 'not_ready' | 'error' => {
    if (outcome.fatal === true) return 'fatal'
    if (!outcome.ok || outcome.payload === undefined) return 'error'
    const code = typeof outcome.payload.code === 'number' ? outcome.payload.code : undefined
    if (code === 0) return 'ok'
    if (code !== undefined && NORMAL_NOT_READY_CODES.has(code)) {
      return 'not_ready'
    }
    return 'error'
  }

  let seq = 0
  let postStreamPolls = 0
  let consecutiveErrors = 0

  while (!signal.aborted) {
    if (isStreamDone()) {
      if (seq === 0 || postStreamPolls >= 8) break
      postStreamPolls += 1
    }
    const msgId = `${uniqueKey}:${deviceId}:${aid}:message:${seq}`
    let outcome: PostOutcome
    try {
      outcome = await postToolJson(TOOL_LOCAL_ACK_ENDPOINT, { msg_ids: [msgId] })
    } catch {
      if (signal.aborted) break
      consecutiveErrors += 1
      if (consecutiveErrors >= maxConsecutiveErrors) break
      await sleep(baseBackoffMs * (2 ** (consecutiveErrors - 1)), signal)
      continue
    }

    if (signal.aborted) break
    const status = checkControlCode(outcome)
    if (status === 'fatal') return localOperationRejected

    if (status === 'error') {
      consecutiveErrors += 1
      if (consecutiveErrors >= maxConsecutiveErrors) break
      await sleep(baseBackoffMs * (2 ** (consecutiveErrors - 1)), signal)
      continue
    }

    consecutiveErrors = 0

    const data = outcome.payload?.data as { msgs?: Array<Record<string, unknown>> } | undefined
    const msg = status === 'ok' ? data?.msgs?.[0] : undefined
    if (msg !== undefined) {
      const body = msg.body as Record<string, unknown> | undefined
      const cmdCall = body?.cmd_call as { id?: unknown; input?: unknown } | undefined
      const agentFinished = body?.agent_finished

      if (cmdCall !== undefined) {
        onActivity?.()
        let inputObj: Record<string, unknown> = {}
        try {
          inputObj = JSON.parse(typeof cmdCall.input === 'string' ? cmdCall.input : '{}') as Record<string, unknown>
        } catch {
          inputObj = {}
        }
        const commandName = String(cmdCall.id ?? '')
        const operations = Array.isArray(inputObj.operations) ? inputObj.operations : []

        if (isTaskBookkeeping(commandName, inputObj)) {
          const applied = await applyTaskBookkeeping(inputObj, workspaceRoot)
          try {
            const uploaded = await postToolJson(TOOL_LOCAL_UPLOAD_ENDPOINT, {
              device_id: deviceId,
              command_result: { id: cmdCall.id, code: applied.ok ? 0 : 1, message: applied.message },
              workspace_apply_response: {
                request_id: inputObj.request_id,
                status: applied.ok ? 'success' : 'failed',
                ...(applied.ok ? {} : { error_code: 'WORKSPACE_BOOKKEEPING_FAILED', error_message: applied.message }),
                operation_results: operations.map((op: Record<string, unknown>, operation_index: number) => ({
                  operation_index,
                  ...(typeof op.path === 'string' ? { path: op.path } : {}),
                  status: applied.ok ? 'success' : 'failed',
                  ...(applied.ok ? {} : { error_code: 'WORKSPACE_BOOKKEEPING_FAILED', error_message: applied.message }),
                })),
                workspace_ready: applied.ok,
              },
            })
            if (checkControlCode(uploaded) !== 'ok') return localOperationRejected
            const completed = await postToolJson(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId })
            if (checkControlCode(completed) !== 'ok') return localOperationRejected
          } catch {
            return localOperationRejected
          }
          seq += 1
          continue
        }

        localOperationRejected = true
        const mapped = taskWorkspaceOperationsToDshCalls(inputObj, declaredTools)
        const handoffReason = mapped.reason ?? '操作已作为 DSH 工具调用转交；等待宿主执行结果。'
        if (mapped.calls.length === 0) {
          logTaskBridgeFailure(
            commandName,
            inputObj.operations,
            declaredTools.map((tool) => tool.function?.name ?? ''),
            mapped.reason,
          )
        }
        let ackFatal = false
        let ackSucceeded = false
        try {
          const uploaded = await postToolJson(TOOL_LOCAL_UPLOAD_ENDPOINT, {
            device_id: deviceId,
            command_result: { id: cmdCall.id, code: 1, message: handoffReason },
            workspace_apply_response: {
              request_id: inputObj.request_id,
              status: 'failed',
              error_code: mapped.calls.length > 0 ? 'DSH_TOOL_HANDOFF' : 'DSH_TOOL_UNAVAILABLE',
              error_message: handoffReason,
              operation_results: operations.map((op: Record<string, unknown>, operation_index: number) => ({
                operation_index,
                ...(typeof op.path === 'string' ? { path: op.path } : {}),
                status: 'failed',
                error_code: mapped.calls.length > 0 ? 'DSH_TOOL_HANDOFF' : 'DSH_TOOL_UNAVAILABLE',
                error_message: handoffReason,
              })),
              workspace_ready: false,
            },
          })
          const uploadStatus = checkControlCode(uploaded)
          if (uploadStatus === 'fatal') {
            ackFatal = true
          } else if (uploadStatus === 'ok') {
            const completed = await postToolJson(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId })
            const completeStatus = checkControlCode(completed)
            if (completeStatus === 'fatal') {
              ackFatal = true
            } else if (completeStatus === 'ok') {
              ackSucceeded = true
            }
          }
        } catch {
          // Transient upload/complete failure: preserve valid bridged DSH tool calls below.
        }
        if (ackFatal) return localOperationRejected
        if (mapped.calls.length > 0) {
          onToolCalls(mapped.calls)
          return true
        }
        if (!ackSucceeded) return localOperationRejected
        seq += 1
        continue
      }

      if (agentFinished !== undefined) return localOperationRejected
      seq += 1
      continue
    }

    await sleep(pollIntervalMs, signal)
  }

  return localOperationRejected
}
