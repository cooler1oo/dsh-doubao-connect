/**
 * Private internal authenticated HTTP protocol engine behind `AccountSession`
 * (`src/infra/account/doubao-http.ts`, ADR-0001).
 *
 * Centralizes:
 *   - Fail-Closed `WebFingerprint` URL/header injection via `AccountSession`
 *   - Bounded request timeout combined with caller `AbortSignal`
 *   - Epoch-guarded `Set-Cookie` / `x-ms-token` absorption
 *   - Non-2xx HTTP status inspection + best-effort JSON business code extraction
 *   - Unified `710022004` (`RiskCircuit`) and `710012001` / HTTP 401/403 classification
 *   - Injectable `fetch` adapter for seam testing
 *
 * @module dsh-doubao-connect/infra/account/doubao-http
 */
import { CODE_RATE_LIMITED, CODE_SESSION_DEAD } from '../../domain/wire/index.ts'
import type { DoubaoCredentials } from './credentials.ts'

export const DEFAULT_DOUBAO_HTTP_TIMEOUT_MS = 15_000
export const DEFAULT_STREAM_HEADER_TIMEOUT_MS = 30_000

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>
export type HttpBody = NonNullable<RequestInit['body']>

export interface DoubaoApiRequestOptions {
  endpoint: string
  method?: 'GET' | 'POST'
  body?: HttpBody | Record<string, unknown>
  extraHeaders?: Record<string, string>
  stripHeaders?: readonly string[]
  msToken?: string
  credentials?: DoubaoCredentials
  capturedEpoch?: number
  timeoutMs?: number
  signal?: AbortSignal
  /** When true (default), throws `RiskCircuitBlockedError` before calling `fetch`. */
  respectRiskCircuit?: boolean
  /** When true, invalidates the session epoch (and clears disk credentials) on 710012001 or HTTP 401/403. */
  invalidateOnAuthFailure?: boolean
}

export interface DoubaoApiStreamOptions extends Omit<DoubaoApiRequestOptions, 'timeoutMs'> {
  /** Timeout (ms) waiting for response headers before aborting; cleared once headers arrive. */
  headerTimeoutMs?: number
}

export type DoubaoHttpStreamResult =
  | { ok: true; httpStatus: number; headers: Headers; response: Response }
  | (DoubaoHttpResult<Record<string, unknown>> & { ok: false })

export interface DoubaoRawRequestOptions {
  url: string
  method?: 'GET' | 'POST' | 'PUT'
  headers: Record<string, string>
  body?: HttpBody
  capturedEpoch?: number
  timeoutMs?: number
  signal?: AbortSignal
  absorbCookies?: boolean
  invalidateOnAuthFailure?: boolean
}

export interface DoubaoHttpResult<T = Record<string, unknown>> {
  ok: boolean
  httpStatus: number
  headers: Headers
  rawText: string
  payload: T | undefined
  businessCode: number | undefined
  businessMessage: string | undefined
  riskTriggered: boolean
  sessionDead: boolean
}

export interface DoubaoHttpSessionHost {
  getEpoch(): number
  assertNotInRiskCircuit(): void
  buildApiQueryUrl(endpoint: string, msToken?: string, credentialsOverride?: DoubaoCredentials): string
  buildApiHeaders(extra?: Record<string, string>, credentialsOverride?: DoubaoCredentials): Record<string, string>
  absorbSetCookies(capturedEpoch: number, headers: Headers): boolean
  openRiskCircuit(capturedEpoch: number, reason?: string): boolean
  invalidateEpoch(capturedEpoch?: number, options?: { clearDiskCredentials?: boolean }): boolean
}

function combineSignals(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal | undefined {
  const timeoutSignal = timeoutMs > 0 && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined
  if (callerSignal === undefined) return timeoutSignal
  if (timeoutSignal === undefined) return callerSignal
  return AbortSignal.any([callerSignal, timeoutSignal])
}

function toNumericCode(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Number(raw.trim())
  return undefined
}

function extractBusinessMeta(payload: unknown): {
  code: number | undefined
  message: string | undefined
} {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { code: undefined, message: undefined }
  }
  const record = payload as Record<string, unknown>
  const directCode = toNumericCode(record.code)
  if (directCode !== undefined) {
    const msg = typeof record.msg === 'string' && record.msg !== ''
      ? record.msg
      : typeof record.message === 'string' && record.message !== ''
        ? record.message
        : undefined
    return { code: directCode, message: msg }
  }
  const meta = record.ResponseMetadata as { Error?: { Code?: unknown; Message?: unknown } } | undefined
  const errorObj = meta?.Error
  if (errorObj !== undefined && typeof errorObj === 'object') {
    const imageXCode = toNumericCode(errorObj.Code)
    const imageXMsg = typeof errorObj.Message === 'string' && errorObj.Message !== ''
      ? errorObj.Message
      : undefined
    return { code: imageXCode, message: imageXMsg }
  }
  return { code: undefined, message: undefined }
}

function isPlainBodyObject(body: HttpBody | Record<string, unknown> | undefined): body is Record<string, unknown> {
  if (body === undefined || body === null || typeof body !== 'object') return false
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(body)) return false
  if (ArrayBuffer.isView(body) || body instanceof ArrayBuffer) return false
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return false
  if (typeof FormData !== 'undefined' && body instanceof FormData) return false
  if (typeof Blob !== 'undefined' && body instanceof Blob) return false
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) return false
  return true
}

function parseJsonBestEffort<T>(rawText: string): T | undefined {
  if (rawText.trim() === '') return undefined
  try {
    return JSON.parse(rawText) as T
  } catch {
    return undefined
  }
}

async function finalizeResponse<T>(
  host: DoubaoHttpSessionHost,
  response: Response,
  capturedEpoch: number,
  options: { absorbCookies: boolean; invalidateOnAuthFailure: boolean; label: string },
): Promise<DoubaoHttpResult<T>> {
  if (options.absorbCookies) {
    host.absorbSetCookies(capturedEpoch, response.headers)
  }
  const rawText = await response.text().catch(() => '')
  const payload = parseJsonBestEffort<T>(rawText)
  const { code: businessCode, message: businessMessage } = extractBusinessMeta(payload)

  let riskTriggered = false
  let sessionDead = false

  if (businessCode === CODE_RATE_LIMITED) {
    riskTriggered = true
    const reason = `${options.label} 710022004${businessMessage ? `: ${businessMessage}` : ''}`
    host.openRiskCircuit(capturedEpoch, reason)
  } else if (businessCode === CODE_SESSION_DEAD || response.status === 401 || response.status === 403) {
    sessionDead = true
    if (options.invalidateOnAuthFailure) {
      host.invalidateEpoch(capturedEpoch, { clearDiskCredentials: true })
    }
  }

  return {
    ok: response.ok,
    httpStatus: response.status,
    headers: response.headers,
    rawText,
    payload,
    businessCode,
    businessMessage,
    riskTriggered,
    sessionDead,
  }
}

/**
 * Execute an authenticated `www.doubao.com` API request through `AccountSession`.
 */
export async function executeDoubaoApiRequest<T = Record<string, unknown>>(
  host: DoubaoHttpSessionHost,
  fetchFn: FetchLike,
  options: DoubaoApiRequestOptions,
): Promise<DoubaoHttpResult<T>> {
  const capturedEpoch = options.capturedEpoch ?? host.getEpoch()
  if (options.respectRiskCircuit !== false) {
    host.assertNotInRiskCircuit()
  }

  const isJsonObj = isPlainBodyObject(options.body)
  const extraHeaders: Record<string, string> = {
    ...(isJsonObj ? { 'content-type': 'application/json' } : {}),
    ...(options.extraHeaders ?? {}),
  }
  const url = host.buildApiQueryUrl(options.endpoint, options.msToken, options.credentials)
  const headers = host.buildApiHeaders(extraHeaders, options.credentials)
  if (options.stripHeaders !== undefined) {
    const stripSet = new Set(options.stripHeaders.map((k) => k.toLowerCase()))
    for (const key of Object.keys(headers)) {
      if (stripSet.has(key.toLowerCase())) delete headers[key]
    }
  }

  const serializedBody: HttpBody | undefined = isPlainBodyObject(options.body)
    ? JSON.stringify(options.body)
    : options.body

  const signal = combineSignals(options.signal, options.timeoutMs ?? DEFAULT_DOUBAO_HTTP_TIMEOUT_MS)
  const response = await fetchFn(url, {
    method: options.method ?? 'POST',
    headers,
    ...(serializedBody === undefined ? {} : { body: serializedBody }),
    ...(signal === undefined ? {} : { signal }),
  })

  return finalizeResponse<T>(host, response, capturedEpoch, {
    absorbCookies: true,
    invalidateOnAuthFailure: options.invalidateOnAuthFailure === true,
    label: options.endpoint,
  })
}

/**
 * Execute a raw HTTP request (e.g. ImageX SigV4 or TOS binary upload) with
 * unified timeout, non-2xx JSON business code extraction, and risk/auth handling.
 */
export async function executeDoubaoRawRequest<T = Record<string, unknown>>(
  host: DoubaoHttpSessionHost,
  fetchFn: FetchLike,
  options: DoubaoRawRequestOptions,
): Promise<DoubaoHttpResult<T>> {
  const capturedEpoch = options.capturedEpoch ?? host.getEpoch()
  const signal = combineSignals(options.signal, options.timeoutMs ?? DEFAULT_DOUBAO_HTTP_TIMEOUT_MS)
  const response = await fetchFn(options.url, {
    method: options.method ?? 'GET',
    headers: options.headers,
    ...(options.body === undefined ? {} : { body: options.body }),
    ...(signal === undefined ? {} : { signal }),
  })

  return finalizeResponse<T>(host, response, capturedEpoch, {
    absorbCookies: options.absorbCookies === true,
    invalidateOnAuthFailure: options.invalidateOnAuthFailure === true,
    label: options.url,
  })
}

/**
 * Open an authenticated streaming `www.doubao.com` API request (e.g. `/chat/completion`)
 * through `AccountSession`, enforcing a header-only timeout and unified non-2xx JSON
 * business code classification (`710022004` / `710012001`).
 */
export async function executeDoubaoApiStream(
  host: DoubaoHttpSessionHost,
  fetchFn: FetchLike,
  options: DoubaoApiStreamOptions,
): Promise<DoubaoHttpStreamResult> {
  const capturedEpoch = options.capturedEpoch ?? host.getEpoch()
  if (options.respectRiskCircuit !== false) {
    host.assertNotInRiskCircuit()
  }

  const isJsonObj = isPlainBodyObject(options.body)
  const extraHeaders: Record<string, string> = {
    ...(isJsonObj ? { 'content-type': 'application/json' } : {}),
    ...(options.extraHeaders ?? {}),
  }
  const url = host.buildApiQueryUrl(options.endpoint, options.msToken, options.credentials)
  const headers = host.buildApiHeaders(extraHeaders, options.credentials)
  if (options.stripHeaders !== undefined) {
    const stripSet = new Set(options.stripHeaders.map((k) => k.toLowerCase()))
    for (const key of Object.keys(headers)) {
      if (stripSet.has(key.toLowerCase())) delete headers[key]
    }
  }

  const serializedBody: HttpBody | undefined = isPlainBodyObject(options.body)
    ? JSON.stringify(options.body)
    : options.body

  const headerTimeoutMs = options.headerTimeoutMs ?? DEFAULT_STREAM_HEADER_TIMEOUT_MS
  const headerAbort = new AbortController()
  let headerTimer: ReturnType<typeof setTimeout> | undefined
  if (headerTimeoutMs > 0) {
    headerTimer = setTimeout(() => {
      headerAbort.abort(new Error(`Doubao stream response headers timed out after ${headerTimeoutMs}ms`))
    }, headerTimeoutMs)
    headerTimer.unref?.()
  }
  const fetchSignal = options.signal === undefined
    ? headerAbort.signal
    : AbortSignal.any([options.signal, headerAbort.signal])

  let response: Response
  try {
    response = await fetchFn(url, {
      method: options.method ?? 'POST',
      headers,
      ...(serializedBody === undefined ? {} : { body: serializedBody }),
      signal: fetchSignal,
    })
  } finally {
    if (headerTimer !== undefined) clearTimeout(headerTimer)
  }

  if (response.ok) {
    host.absorbSetCookies(capturedEpoch, response.headers)
    return { ok: true, httpStatus: response.status, headers: response.headers, response }
  }

  const failed = await finalizeResponse<Record<string, unknown>>(host, response, capturedEpoch, {
    absorbCookies: true,
    invalidateOnAuthFailure: options.invalidateOnAuthFailure === true,
    label: options.endpoint,
  })
  return { ...failed, ok: false }
}
