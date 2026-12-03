/**
 * Shared types and helpers for `AccountSession`.
 *
 * @module dsh-doubao-connect/infra/account/session-types
 */
import type { DoubaoCredentials } from './credentials.ts'
import type { WebFingerprint } from './fingerprint.ts'

export class TurnSlotReentrancyError extends Error {
  readonly accountId: string

  constructor(accountId: string) {
    super(`AccountSession(${accountId}) Lane A withTurnSlot does not allow reentrant acquisition`)
    this.name = 'TurnSlotReentrancyError'
    this.accountId = accountId
  }
}

export interface TurnLease {
  readonly accountId: string
  readonly epoch: number
  readonly signal: AbortSignal
  readonly isActive: () => boolean
  waitRetryDelay(signal?: AbortSignal): Promise<void>
}

export interface AccountSessionOptions {
  accountId?: string
  credentialsPath?: string
  fingerprintPath?: string
  riskStatePath?: string
  riskCooldownMs?: number
  minIntervalMs?: number
  jitterMaxMs?: number
  now?: () => number
  random?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  loadCredentials?: () => DoubaoCredentials
  loadFingerprint?: () => WebFingerprint | undefined
  onReloadProfile?: () => void
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      reject(error)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal?.aborted === true) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
