/**
 * Lane B `tool_local` responder for TaskMode (`Agent-GeneralTask`) turns
 * (ADR-0001, Spec §2.2, Adversarial Review Log #1 & #3).
 *
 *   - Queue-free: never acquires Lane A `withTurnSlot` (zero deadlock).
 *   - Bound to `AbortSignal.any([turnSignal, epochSignal])` so relogin or
 *     cancellation immediately terminates polling.
 *   - On `710022004`: immediately opens RiskCircuit (`capturedEpoch`) and
 *     aborts the turn via `onFatalError`.
 *   - On `710012001` (or HTTP 401/403): immediately calls
 *     `invalidateEpoch(capturedEpoch, { clearDiskCredentials: true })` and
 *     aborts the turn via `onFatalError`.
 *   - Distinguishes normal "not ready" polling code (`710010702`) from
 *     unexpected errors: `710010702` never increments the consecutive error
 *     counter; unexpected errors use exponential backoff with a hard cap of 5.
 *
 * @module dsh-doubao-connect/infra/upstream/tool-local-responder
 */
import {
  isTaskBookkeeping,
  taskWorkspaceOperationsToDshCalls,
  unsupportedLocalTaskResult,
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
  buildApiHeaders,
  type AccountSession,
  type DoubaoCredentials,
} from '../account/index.ts'
import { applyTaskBookkeeping, logTaskBridgeFailure } from './task-env.ts'

export const DEFAULT_TOOL_LOCAL_POLL_MS = 180
export const DEFAULT_TOOL_LOCAL_BACKOFF_BASE_MS = 250
export const MAX_CONSECUTIVE_TOOL_LOCAL_ERRORS = 5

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
    workspaceRoot,
  } = options
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_TOOL_LOCAL_POLL_MS
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_TOOL_LOCAL_BACKOFF_BASE_MS
  const maxConsecutiveErrors = options.maxConsecutiveErrors ?? MAX_CONSECUTIVE_TOOL_LOCAL_ERRORS
  const sleep = options.sleep ?? abortableSleep

  const creds = options.credentials ?? session.getCredentials()
  const msToken = creds.pairs.get('msToken')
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

  const postToolJson = async (endpoint: string, payload: unknown): Promise<PostOutcome> => {
    const url = session.buildApiQueryUrl(endpoint, msToken)
    const headers = options.credentials !== undefined
      ? buildApiHeaders({
          fingerprint: session.getFingerprint(),
          cookieHeader: session.applyRenewals(creds.header),
          extra: {
            'content-type': 'application/json',
            accept: 'application/json, text/plain, */*',
          },
        })
      : session.buildApiHeaders({
          'content-type': 'application/json',
          accept: 'application/json, text/plain, */*',
        })
    delete headers['last-event-id']
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
    })
    session.absorbSetCookies(capturedEpoch, res.headers)
    if (res.status === 401 || res.status === 403) {
      triggerSessionDead(`Doubao tool_local HTTP ${res.status}`, res.status)
      return { ok: false, httpStatus: res.status }
    }
    const text = await res.text()
    if (!res.ok) return { ok: false, httpStatus: res.status }
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      return { ok: true, httpStatus: res.status, payload: parsed }
    } catch {
      return { ok: false, httpStatus: res.status }
    }
  }

  const checkControlCode = (payload: Record<string, unknown> | undefined): 'fatal' | 'ok' | 'not_ready' | 'error' => {
    if (payload === undefined) return 'error'
    const code = typeof payload.code === 'number' ? payload.code : undefined
    const msg = typeof payload.msg === 'string' ? payload.msg : typeof payload.message === 'string' ? payload.message : undefined
    if (code === 0) return 'ok'
    if (code === CODE_RATE_LIMITED) {
      triggerRiskCircuit(msg)
      return 'fatal'
    }
    if (code === CODE_SESSION_DEAD) {
      triggerSessionDead(msg)
      return 'fatal'
    }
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
    const status = outcome.ok ? checkControlCode(outcome.payload) : 'error'
    if (status === 'fatal') return localOperationRejected

    if (status === 'error') {
      consecutiveErrors += 1
      if (consecutiveErrors >= maxConsecutiveErrors) break
      await sleep(baseBackoffMs * (2 ** (consecutiveErrors - 1)), signal)
      continue
    }

    // Either code === 0 or normal not-ready (710010702): reset consecutive error count
    consecutiveErrors = 0

    const data = outcome.payload?.data as { msgs?: Array<Record<string, unknown>> } | undefined
    const msg = status === 'ok' ? data?.msgs?.[0] : undefined
    if (msg !== undefined) {
      const body = msg.body as Record<string, unknown> | undefined
      const cmdCall = body?.cmd_call as { id?: unknown; input?: unknown } | undefined
      const agentFinished = body?.agent_finished

      if (cmdCall !== undefined) {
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
            if (!uploaded.ok || checkControlCode(uploaded.payload) !== 'ok') return localOperationRejected
            const completed = await postToolJson(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId })
            if (!completed.ok || checkControlCode(completed.payload) !== 'ok') return localOperationRejected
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
        unsupportedLocalTaskResult(inputObj, handoffReason)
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
          if (!uploaded.ok || checkControlCode(uploaded.payload) !== 'ok') return localOperationRejected
          const completed = await postToolJson(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId })
          if (!completed.ok || checkControlCode(completed.payload) !== 'ok') return localOperationRejected
        } catch {
          return localOperationRejected
        }
        if (mapped.calls.length > 0) {
          onToolCalls(mapped.calls)
          return true
        }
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
