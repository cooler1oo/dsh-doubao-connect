/**
 * Private bounded TaskMode watchdog for `UpstreamTransport`
 * (`src/infra/upstream/task-watchdog.ts`).
 *
 * Encapsulates:
 *   - Slow-thinking idle ceiling (`idleTimeoutMs`, default 120s)
 *   - Post-`STREAM_TIMEOUT_CONTROL` grace window (`graceTimeoutMs`, default 15s)
 *   - Synchronous abort of both SSE stream and Lane B `tool_local` polling on timeout
 *   - Clean timer teardown
 *
 * @module dsh-doubao-connect/infra/upstream/task-watchdog
 */
import { DoubaoUpstreamError } from '../../domain/wire/index.ts'

export interface TaskWatchdogOptions {
  enabled: boolean
  idleTimeoutMs: number
  graceTimeoutMs: number
  sseStopAbort: AbortController
  laneBAbort: AbortController
}

export interface TaskWatchdog {
  start(): void
  refreshActivity(clearGrace?: boolean): void
  armGraceTimer(): void
  clear(): void
  getTimeoutError(): DoubaoUpstreamError | undefined
}

export function createTaskWatchdog(options: TaskWatchdogOptions): TaskWatchdog {
  const { enabled, idleTimeoutMs, graceTimeoutMs, sseStopAbort, laneBAbort } = options
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let boundedTimeoutError: DoubaoUpstreamError | undefined

  const clear = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer)
      graceTimer = undefined
    }
  }

  const triggerBoundedTimeout = (reason: string): void => {
    if (boundedTimeoutError !== undefined || sseStopAbort.signal.aborted) return
    clear()
    boundedTimeoutError = new DoubaoUpstreamError(reason, undefined, false, {
      kind: 'network',
      transport: true,
    })
    // Synchronously abort both SSE and Lane B tool_local polling.
    laneBAbort.abort(boundedTimeoutError)
    sseStopAbort.abort(boundedTimeoutError)
  }

  const refreshActivity = (clearGrace = true): void => {
    if (!enabled || sseStopAbort.signal.aborted) return
    if (clearGrace && graceTimer !== undefined) {
      clearTimeout(graceTimer)
      graceTimer = undefined
    }
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      triggerBoundedTimeout(
        `Doubao TaskMode stream remained idle for ${Math.round(idleTimeoutMs / 1000)}s without progress; retry the turn.`,
      )
    }, idleTimeoutMs)
    idleTimer.unref?.()
  }

  const armGraceTimer = (): void => {
    if (!enabled || sseStopAbort.signal.aborted || graceTimer !== undefined) return
    graceTimer = setTimeout(() => {
      triggerBoundedTimeout(
        `Doubao TaskMode stream stalled ${Math.round(graceTimeoutMs / 1000)}s after STREAM_TIMEOUT_CONTROL; retry the turn.`,
      )
    }, graceTimeoutMs)
    graceTimer.unref?.()
  }

  return {
    start() {
      if (enabled) refreshActivity(false)
    },
    refreshActivity,
    armGraceTimer,
    clear,
    getTimeoutError: () => boundedTimeoutError,
  }
}
