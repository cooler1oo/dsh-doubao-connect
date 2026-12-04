/**
 * AccountSession — single-account runtime state & three-lane risk-control core
 * (ADR-0001, ADR-0005).
 *
 *   Lane A: exclusive outer turn lease (`withTurnSlot`, 2000ms + 0..400ms jitter, non-reentrant)
 *   Lane B: queue-free `createTurnAbortSignal` bound via `AbortSignal.any`
 *   Lane C: read-only control plane queries that never block Lane A
 *
 * @module dsh-doubao-connect/infra/account/account-session
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  CREDENTIAL_TTL_MS,
  browserCachePath,
  clearBrowserCredentials,
  formatCookieHeader,
  parseSidGuardExpiry,
  readBrowserCredentials,
  saveBrowserCredentials,
  type DoubaoCredentials,
} from './credentials.ts'
import {
  executeDoubaoApiRequest,
  executeDoubaoApiStream,
  executeDoubaoRawRequest,
  type DoubaoApiRequestOptions,
  type DoubaoApiStreamOptions,
  type DoubaoHttpResult,
  type DoubaoHttpStreamResult,
  type DoubaoRawRequestOptions,
  type FetchLike,
} from './doubao-http.ts'
import { readAccountFingerprint, type WebFingerprint } from './fingerprint.ts'
import {
  buildApiHeaders,
  buildApiQueryUrl,
  buildImageXHeaders,
  buildTosHeaders,
  type TosHeadersInput,
} from './headers.ts'
import { QuotaCacheSlot } from './quota-cache.ts'
import {
  TurnSlotReentrancyError,
  abortableSleep,
  absorbResponseCookieHeaders,
  applyCookieRenewals,
  readEnvNonNegative,
  type AccountSessionOptions,
  type TurnLease,
} from './session-types.ts'
import { RiskCircuitStore } from './risk-circuit.ts'
import {
  TosMetadataCache,
  isStsTicketUsable,
  type StsUploadTicket,
  type TosObjectMetadata,
} from './tos-cache.ts'

export const DEFAULT_TURN_INTERVAL_MS = 2_000
export const DEFAULT_TURN_JITTER_MS = 400
const DPAPI_FAILURE_CACHE_TTL_MS = 15_000

const activeTurnSessions = new AsyncLocalStorage<Set<AccountSession>>()

export {
  TurnSlotReentrancyError,
  abortableSleep,
  type AccountSessionOptions,
  type DoubaoApiRequestOptions,
  type DoubaoApiStreamOptions,
  type DoubaoHttpResult,
  type DoubaoHttpStreamResult,
  type DoubaoRawRequestOptions,
  type TurnLease,
}

export class AccountSession {
  readonly accountId: string
  private readonly credentialsPath: string
  private readonly fingerprintPath: string | undefined
  private readonly riskCircuit: RiskCircuitStore
  private readonly quotaCache: QuotaCacheSlot
  private readonly tosCache: TosMetadataCache
  private readonly renewals = new Map<string, string>()
  private readonly now: () => number
  private readonly random: () => number
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly customFetch: FetchLike | undefined
  private readonly customMinIntervalMs: number | undefined
  private readonly customJitterMaxMs: number | undefined
  private readonly customLoadCredentials: (() => DoubaoCredentials) | undefined
  private readonly customLoadFingerprint: (() => WebFingerprint | undefined) | undefined
  private readonly onReloadProfileHook: (() => void) | undefined

  private _epoch = 1
  private _epochAbortController = new AbortController()
  private _credentialsCache: { at: number; value: DoubaoCredentials; ttlMs: number } | undefined
  private _fingerprint: WebFingerprint | undefined
  private _fingerprintLoaded = false
  private _stsTicket: StsUploadTicket | undefined
  private _turnQueue: Promise<unknown> = Promise.resolve()
  private _lastTurnAttemptAt = 0

  constructor(options: AccountSessionOptions = {}) {
    this.accountId = options.accountId ?? 'primary'
    this.credentialsPath = options.credentialsPath ?? browserCachePath(this.accountId)
    this.fingerprintPath = options.fingerprintPath
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
    this.sleepFn = options.sleep ?? abortableSleep
    this.customFetch = options.fetch
    this.customMinIntervalMs = options.minIntervalMs
    this.customJitterMaxMs = options.jitterMaxMs
    this.customLoadCredentials = options.loadCredentials
    this.customLoadFingerprint = options.loadFingerprint
    this.onReloadProfileHook = options.onReloadProfile
    this.riskCircuit = new RiskCircuitStore(this.accountId, {
      ...(options.riskStatePath === undefined ? {} : { statePath: options.riskStatePath }),
      ...(options.riskCooldownMs === undefined ? {} : { cooldownMs: options.riskCooldownMs }),
      now: this.now,
    })
    this.quotaCache = new QuotaCacheSlot(this.now)
    this.tosCache = new TosMetadataCache({ now: this.now })
  }

  /* Lane C: Control-plane read-only accessors (never block Lane A) */

  getAccountId(): string { return this.accountId }
  getEpoch(): number { return this._epoch }
  getEpochSignal(): AbortSignal { return this._epochAbortController.signal }

  getCredentials(options: { force?: boolean } = {}): DoubaoCredentials {
    const nowMs = this.now()
    if (!options.force && this._credentialsCache !== undefined && nowMs - this._credentialsCache.at < this._credentialsCache.ttlMs) {
      return this._credentialsCache.value
    }
    if (this.customLoadCredentials !== undefined) {
      const value = this.customLoadCredentials()
      this._credentialsCache = { at: nowMs, value, ttlMs: CREDENTIAL_TTL_MS }
      return value
    }
    const read = readBrowserCredentials(this.credentialsPath)
    const value: DoubaoCredentials = read.ok
      ? read.credentials
      : { ok: false, failureKind: read.kind, reason: read.reason, header: '', pairs: new Map() }
    if (read.ok) {
      this._credentialsCache = { at: nowMs, value, ttlMs: CREDENTIAL_TTL_MS }
    } else if (read.kind === 'dpapi') {
      this._credentialsCache = { at: nowMs, value, ttlMs: DPAPI_FAILURE_CACHE_TTL_MS }
    } else {
      this._credentialsCache = undefined
    }
    return value
  }

  getSidGuardExpiry(): number | null {
    const creds = this.getCredentials()
    return creds.ok ? parseSidGuardExpiry(creds.pairs) : null
  }

  getEffectiveMsToken(credentialsOverride?: DoubaoCredentials): string | undefined {
    const rotated = this.renewals.get('msToken')
    if (rotated !== undefined && rotated !== '') return rotated
    const creds = credentialsOverride ?? this.getCredentials()
    return creds.pairs.get('msToken')
  }

  getQuotaCache<T>(ttlMs: number): T | undefined { return this.quotaCache.get<T>(ttlMs) }

  setQuotaCache<T>(capturedEpoch: number, value: T): boolean {
    if (capturedEpoch !== this._epoch) return false
    this.quotaCache.set(value)
    return true
  }

  getQuotaFailureCache<T>(ttlMs: number): T | undefined { return this.quotaCache.getFailure<T>(ttlMs) }

  setQuotaFailureCache<T>(capturedEpoch: number, value: T): boolean {
    if (capturedEpoch !== this._epoch) return false
    this.quotaCache.setFailure(value)
    return true
  }

  invalidateQuotaCache(capturedEpoch?: number): boolean {
    if (capturedEpoch !== undefined && capturedEpoch !== this._epoch) return false
    this.quotaCache.clear()
    return true
  }

  getFingerprint(options: { reload?: boolean } = {}): WebFingerprint | undefined {
    if (options.reload || !this._fingerprintLoaded) {
      this._fingerprint = this.customLoadFingerprint !== undefined
        ? this.customLoadFingerprint()
        : readAccountFingerprint(this.fingerprintPath)
      this._fingerprintLoaded = true
    }
    return this._fingerprint
  }

  riskCircuitRemainingMs(): number { return this.riskCircuit.remainingMs() }
  isRiskCircuitOpen(): boolean { return this.riskCircuit.isOpen() }
  assertNotInRiskCircuit(): void { this.riskCircuit.assertNotOpen() }

  getStsTicket(): StsUploadTicket | undefined {
    if (!isStsTicketUsable(this._stsTicket, this.now())) {
      this._stsTicket = undefined
      return undefined
    }
    return this._stsTicket
  }

  getTosCache(md5: string): TosObjectMetadata | undefined { return this.tosCache.get(this._epoch, md5) }

  applyRenewals(baseCookieHeader: string): string { return applyCookieRenewals(baseCookieHeader, this.renewals) }

  /* Three outbound header builders (Fail-Closed on WebFingerprint) */

  buildApiHeaders(
    extra?: Record<string, string>,
    credentialsOverride?: DoubaoCredentials,
  ): Record<string, string> {
    const creds = credentialsOverride ?? this.getCredentials()
    return buildApiHeaders({
      fingerprint: this.getFingerprint(),
      cookieHeader: this.applyRenewals(creds.header),
      ...(extra === undefined ? {} : { extra }),
    })
  }

  buildApiQueryUrl(endpoint: string, msToken?: string, credentialsOverride?: DoubaoCredentials): string {
    const effectiveToken = msToken ?? this.getEffectiveMsToken(credentialsOverride)
    return buildApiQueryUrl(endpoint, this.getFingerprint(), effectiveToken)
  }

  buildImageXHeaders(sigV4Headers: Record<string, string>, extra?: Record<string, string>): Record<string, string> {
    return buildImageXHeaders({ fingerprint: this.getFingerprint(), sigV4Headers, ...(extra === undefined ? {} : { extra }) })
  }
  buildTosHeaders(input: TosHeadersInput): Record<string, string> { return buildTosHeaders(input) }

  /* Unified authenticated HTTP protocol gateway (backed by private doubao-http.ts) */

  private resolveFetch(): FetchLike {
    return this.customFetch ?? ((input, init) => globalThis.fetch(input, init))
  }

  requestApi<T = Record<string, unknown>>(options: DoubaoApiRequestOptions): Promise<DoubaoHttpResult<T>> {
    return executeDoubaoApiRequest<T>(this, this.resolveFetch(), options)
  }

  openApiStream(options: DoubaoApiStreamOptions): Promise<DoubaoHttpStreamResult> {
    return executeDoubaoApiStream(this, this.resolveFetch(), options)
  }

  requestRaw<T = Record<string, unknown>>(options: DoubaoRawRequestOptions): Promise<DoubaoHttpResult<T>> {
    return executeDoubaoRawRequest<T>(this, this.resolveFetch(), options)
  }

  /* Lane B: Queue-free turn AbortSignal bound to epochAbortController */

  createTurnAbortSignal(turnSignal?: AbortSignal): AbortSignal {
    if (turnSignal === undefined) return this._epochAbortController.signal
    return AbortSignal.any([turnSignal, this._epochAbortController.signal])
  }

  /* Lane A: Exclusive outer turn lease (2000ms + 0..400ms jitter) */

  private resolveTurnDelayMs(): number {
    if (this._lastTurnAttemptAt <= 0) return 0
    const baseInterval = this.customMinIntervalMs
      ?? readEnvNonNegative('DSH_DOUBAO_CONNECT_MIN_INTERVAL_MS', DEFAULT_TURN_INTERVAL_MS)
    const jitterMax = this.customJitterMaxMs ?? (baseInterval === 0 ? 0 : DEFAULT_TURN_JITTER_MS)
    const jitter = jitterMax > 0 ? Math.floor(this.random() * jitterMax) : 0
    return Math.max(0, this._lastTurnAttemptAt + baseInterval + jitter - this.now())
  }

  async withTurnSlot<T>(
    signal: AbortSignal | undefined,
    fn: (lease: TurnLease) => Promise<T>,
  ): Promise<T> {
    const held = activeTurnSessions.getStore()
    if (held?.has(this)) throw new TurnSlotReentrancyError(this.accountId)

    const execute = async (): Promise<T> => {
      const combinedSignal = this.createTurnAbortSignal(signal)
      this.assertNotInRiskCircuit()
      const waitMs = this.resolveTurnDelayMs()
      if (waitMs > 0) await this.sleepFn(waitMs, combinedSignal)
      this.assertNotInRiskCircuit()
      this._lastTurnAttemptAt = this.now()

      let active = true
      const lease: TurnLease = {
        accountId: this.accountId,
        epoch: this._epoch,
        signal: combinedSignal,
        isActive: () => active,
        waitRetryDelay: async (retrySignal?: AbortSignal): Promise<void> => {
          if (!active) {
            throw new Error(`TurnLease for AccountSession(${this.accountId}) is no longer active`)
          }
          const effectiveSignal = retrySignal === undefined
            ? combinedSignal
            : AbortSignal.any([combinedSignal, retrySignal])
          if (effectiveSignal.aborted) {
            const abortErr = new Error('The operation was aborted')
            abortErr.name = 'AbortError'
            throw abortErr
          }
          this.assertNotInRiskCircuit()
          const retryWaitMs = this.resolveTurnDelayMs()
          if (retryWaitMs > 0) await this.sleepFn(retryWaitMs, effectiveSignal)
          this.assertNotInRiskCircuit()
          this._lastTurnAttemptAt = this.now()
        },
      }
      const nextHeld = new Set(held ?? [])
      nextHeld.add(this)
      try {
        return await activeTurnSessions.run(nextHeld, () => fn(lease))
      } finally {
        active = false
      }
    }

    const run = this._turnQueue.then(execute, execute)
    this._turnQueue = run.catch(() => {})
    return run
  }

  /* Epoch-guarded state mutators (stale epoch writes silently ignored) */

  absorbSetCookies(capturedEpoch: number, headers: Headers): boolean {
    if (capturedEpoch !== this._epoch) return false
    absorbResponseCookieHeaders(headers, this.renewals)
    return true
  }

  openRiskCircuit(capturedEpoch: number, reason?: string): boolean {
    if (capturedEpoch !== this._epoch) return false
    this.riskCircuit.open(reason)
    return true
  }

  clearRiskCircuit(capturedEpoch: number): boolean {
    if (capturedEpoch !== this._epoch) return false
    this.riskCircuit.clear()
    return true
  }

  setStsTicket(capturedEpoch: number, ticket: StsUploadTicket): boolean {
    if (capturedEpoch !== this._epoch) return false
    this._stsTicket = ticket
    return true
  }

  putTosCache(capturedEpoch: number, md5: string, metadata: TosObjectMetadata): boolean {
    if (capturedEpoch !== this._epoch) return false
    this.tosCache.set(capturedEpoch, md5, metadata)
    return true
  }

  /* Epoch invalidation & relogin hot-reload */

  invalidateEpoch(
    capturedEpoch?: number,
    options: { clearDiskCredentials?: boolean } = {},
  ): boolean {
    if (capturedEpoch !== undefined && capturedEpoch !== this._epoch) return false
    const previousController = this._epochAbortController
    this._epoch += 1
    this._epochAbortController = new AbortController()
    this.renewals.clear()
    this._stsTicket = undefined
    this.tosCache.clear()
    this._credentialsCache = undefined
    this.quotaCache.clear()
    this._fingerprint = undefined
    this._fingerprintLoaded = false
    if (options.clearDiskCredentials === true) clearBrowserCredentials(this.credentialsPath)
    previousController.abort(new Error(`AccountSession(${this.accountId}) epoch invalidated`))
    this.onReloadProfileHook?.()
    return true
  }

  onRelogin(
    pairs?: Map<string, string>,
    fingerprint?: WebFingerprint,
    options: { persistToDisk?: boolean } = {},
  ): number {
    this.invalidateEpoch()
    this.clearRiskCircuit(this._epoch)
    if (pairs !== undefined) {
      if (options.persistToDisk === true) saveBrowserCredentials(pairs, this.credentialsPath)
      this._credentialsCache = {
        at: this.now(),
        value: { ok: true, header: formatCookieHeader(pairs), pairs: new Map(pairs) },
        ttlMs: CREDENTIAL_TTL_MS,
      }
    }
    if (fingerprint !== undefined) {
      this._fingerprint = fingerprint
      this._fingerprintLoaded = true
    } else {
      this.getFingerprint({ reload: true })
    }
    return this._epoch
  }
}
