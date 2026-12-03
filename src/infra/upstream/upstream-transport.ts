/**
 * Pure HTTP upstream transport for Doubao `/chat/completion` & account probe
 * (`src/infra/upstream/upstream-transport.ts`, ADR-0001 & ADR-0003).
 *
 *   - Reuses the outer Lane A `TurnLease` — NEVER re-enters `withTurnSlot`.
 *   - Uses `AccountSession.buildApiHeaders()` / `buildApiQueryUrl()` (Fail-Closed).
 *   - Zero automatic `browser-relay` fallback (ADR-0003).
 *   - Opens `RiskCircuit` on upstream `710022004`; clears it on healthy reply.
 *
 * @module dsh-doubao-connect/infra/upstream/upstream-transport
 */
import type { EmulatedToolCall } from '../../domain/tools/index.ts'
import {
  ACCOUNT_ENDPOINT,
  CHAT_ENDPOINT,
  CODE_RATE_LIMITED,
  CODE_TASK_RUNTIME_UNAVAILABLE,
  DoubaoUpstreamError,
  StreamAssembler,
  buildChatBody,
  parseFrames,
  taskModeEnabled,
  type ChatRequestOptions,
  type DoubaoChatResult,
  type StreamCallbacks,
} from '../../domain/wire/index.ts'
import {
  CORE_AUTH_COOKIE_NAMES,
  buildApiHeaders,
  buildApiQueryUrl,
  readAccountFingerprint,
  type AccountSession,
  type DoubaoCredentials,
  type TurnLease,
} from '../account/index.ts'
import { resolveTaskEnvContext, taskWorkspaceOf } from './task-env.ts'
import { runToolLocalResponder } from './tool-local-responder.ts'

export interface SendTurnOptions extends ChatRequestOptions {
  callbacks?: StreamCallbacks
  credentials?: DoubaoCredentials
}

function assertValidLease(lease: TurnLease, session: AccountSession): void {
  if (!lease.isActive()) {
    throw new Error(`TurnLease for AccountSession(${session.accountId}) is no longer active`)
  }
}

async function consumeStream(
  response: Response,
  callbacks?: StreamCallbacks,
): Promise<DoubaoChatResult> {
  const reader = response.body?.getReader()
  if (!reader) throw new DoubaoUpstreamError('Doubao returned an empty response body.')
  const decoder = new TextDecoder()
  const assembler = new StreamAssembler(callbacks)
  let buffer = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const { frames, rest } = parseFrames(buffer)
      buffer = rest
      for (const frame of frames) {
        if (process.env.DSH_DOUBAO_CONNECT_DEBUG_FRAMES === '1' && frame.data) {
          process.stderr.write(`[frame ${frame.event || '(none)'}] ${frame.data.slice(0, 1500)}\n`)
        }
        assembler.handleFrame(frame)
      }
      if (assembler.isEnded) break
    }
    const tail = decoder.decode()
    if (tail) {
      const { frames, rest } = parseFrames(buffer + tail)
      buffer = rest
      for (const frame of frames) assembler.handleFrame(frame)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }

  return assembler.finalize()
}

export class UpstreamTransport {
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
        { kind: 'session_dead' },
      )
    }
    const missing = CORE_AUTH_COOKIE_NAMES.filter((name) => !credentials.pairs.get(name))
    if (missing.length > 0) {
      throw new DoubaoUpstreamError(
        `Doubao session cookies missing: ${missing.join(', ')}`,
        undefined,
        false,
        { kind: 'session_dead' },
      )
    }

    const msToken = credentials.pairs.get('msToken')
    const isTask = taskModeEnabled(options, process.env.DSH_DOUBAO_CONNECT_TASK)
    const fingerprint = session.getFingerprint()
    const url = session.buildApiQueryUrl(CHAT_ENDPOINT, msToken)
    const headers = options.credentials !== undefined
      ? buildApiHeaders({
          fingerprint,
          cookieHeader: session.applyRenewals(credentials.header),
          extra: { 'content-type': 'application/json' },
        })
      : session.buildApiHeaders({ 'content-type': 'application/json' })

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
    const combinedSignal = AbortSignal.any([lease.signal, laneBAbort.signal])
    let laneBFatalError: DoubaoUpstreamError | undefined

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: combinedSignal,
      })
    } catch (error) {
      if (laneBFatalError !== undefined) throw laneBFatalError
      if (lease.signal.aborted) throw error
      throw new DoubaoUpstreamError(
        `Doubao request did not reach the server: ${(error as Error).message}`,
        undefined,
        false,
        { transport: true },
      )
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new DoubaoUpstreamError(
        `Doubao chat request failed with HTTP ${response.status}. ${detail.slice(0, 200)}`,
        undefined,
        false,
        { httpStatus: response.status },
      )
    }

    session.absorbSetCookies(lease.epoch, response.headers)

    let streamDone = false
    let taskToolCalls: EmulatedToolCall[] = []
    let localOperationRejected = false

    const responderPromise = isTask
      ? runToolLocalResponder({
          uniqueKey,
          session,
          capturedEpoch: lease.epoch,
          isStreamDone: () => streamDone,
          signal: combinedSignal,
          declaredTools: options.declaredTools ?? [],
          onToolCalls: (calls) => { taskToolCalls = calls },
          onFatalError: (err) => {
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
      result = await consumeStream(response, options.callbacks)
    } catch (error) {
      streamError = error
    } finally {
      streamDone = true
      await responderPromise
    }

    if (laneBFatalError !== undefined) throw laneBFatalError
    if (localOperationRejected && taskToolCalls.length === 0) {
      throw new DoubaoUpstreamError(
        'LOCAL_EXECUTION_UNAVAILABLE: Doubao task mode requested a local operation, but this plugin did not execute it through DSH tools.',
        undefined,
        false,
        { kind: 'upstream' },
      )
    }
    if (streamError !== undefined) throw streamError
    if (result === undefined) throw new Error('Doubao stream ended without a result')
    return taskToolCalls.length > 0 ? { ...result, toolCalls: taskToolCalls } : result
  }

  /**
   * Send a chat turn reusing the outer Lane A lease.
   * Opens RiskCircuit on 710022004 (no browser-relay fallback); falls back
   * once from task mode to plain chat only on 710010702 before any delta.
   */
  async sendTurn(
    lease: TurnLease,
    session: AccountSession,
    prompt: string,
    options: SendTurnOptions = {},
  ): Promise<DoubaoChatResult> {
    assertValidLease(lease, session)
    let emittedText = false
    const wrapped: StreamCallbacks = {
      onText: (delta) => {
        if (delta) emittedText = true
        options.callbacks?.onText?.(delta)
      },
      onThinking: (delta) => options.callbacks?.onThinking?.(delta),
      onEvent: (event) => options.callbacks?.onEvent?.(event),
    }

    const executeAttempt = async (taskMode: boolean): Promise<DoubaoChatResult> => {
      try {
        const res = await this.sendOnce(lease, session, prompt, {
          ...options,
          callbacks: wrapped,
          taskMode,
        })
        session.clearRiskCircuit(lease.epoch)
        return res
      } catch (error) {
        if (error instanceof DoubaoUpstreamError && !error.local && error.code === CODE_RATE_LIMITED) {
          session.openRiskCircuit(lease.epoch, error.message)
        }
        throw error
      }
    }

    const wantedTask = taskModeEnabled(options, process.env.DSH_DOUBAO_CONNECT_TASK)
    try {
      return await executeAttempt(wantedTask)
    } catch (error) {
      const taskRuntimeMissing = error instanceof DoubaoUpstreamError
        && (error.code === CODE_TASK_RUNTIME_UNAVAILABLE || /agent_err_real_answer/.test(error.message))
      if (!wantedTask || !taskRuntimeMissing || emittedText) throw error
      return await executeAttempt(false)
    }
  }
}

/** Quick Lane C reachability probe that does not consume inference quota. */
export async function probeAccount(
  credentials: DoubaoCredentials,
  session?: AccountSession,
): Promise<{ ok: boolean; detail: string }> {
  if (!credentials.ok) return { ok: false, detail: credentials.reason ?? 'no credentials' }
  const fingerprint = session?.getFingerprint() ?? readAccountFingerprint()
  const url = session !== undefined
    ? session.buildApiQueryUrl(ACCOUNT_ENDPOINT)
    : buildApiQueryUrl(ACCOUNT_ENDPOINT, fingerprint)
  const headers = buildApiHeaders({
    fingerprint,
    cookieHeader: session !== undefined ? session.applyRenewals(credentials.header) : credentials.header,
  })
  delete headers['content-type']
  delete headers['last-event-id']
  try {
    const response = await fetch(url, { method: 'GET', headers })
    const payload = (await response.json()) as { data?: { name?: string; is_blocked?: number } }
    if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` }
    if (payload.data?.name) return { ok: true, detail: 'signed in' }
    return { ok: false, detail: 'session rejected by server' }
  } catch (error) {
    return { ok: false, detail: (error as Error).message }
  }
}
