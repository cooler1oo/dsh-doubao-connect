/**
 * Shared types and helpers for `AccountSession`.
 *
 * @module dsh-doubao-connect/infra/account/session-types
 */
import { formatCookieHeader, type DoubaoCredentials } from './credentials.ts'
import type { FetchLike } from './doubao-http.ts'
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
  fetch?: FetchLike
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

export function readEnvNonNegative(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

export function applyCookieRenewals(baseCookieHeader: string, renewals: ReadonlyMap<string, string>): string {
  if (renewals.size === 0) return baseCookieHeader
  const pairs = new Map<string, string>()
  for (const part of baseCookieHeader.split(/;\s*/)) {
    const eq = part.indexOf('=')
    if (eq > 0) pairs.set(part.slice(0, eq).trim(), part.slice(eq + 1))
  }
  for (const [name, value] of renewals) pairs.set(name, value)
  return formatCookieHeader(pairs)
}

export function absorbResponseCookieHeaders(headers: Headers, renewals: Map<string, string>): void {
  const msToken = headers.get('x-ms-token')
  if (msToken) renewals.set('msToken', msToken)
  const setCookie = headers.get('set-cookie')
  if (!setCookie) return
  for (const part of setCookie.split(/,\s*(?=[A-Za-z0-9_-]+=)/)) {
    const [pair] = part.split(';')
    if (!pair) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (name && value) renewals.set(name, value)
  }
}
