/**
 * Three strictly separated outbound header builders (ADR-0005).
 *
 *   1. `buildApiHeaders()`    -> `www.doubao.com/alice/*`, `/chat/completion`
 *   2. `buildImageXHeaders()` -> `www.doubao.com/top/v1` (SigV4 + WebFingerprint UA/Referer/sec-ch-ua*, no last-event-id / agw-js-conv / cookie)
 *   3. `buildTosHeaders()`    -> `tos-*.snssdk.com` (Authorization + Content-CRC32 + Content-Type + uploadHeader, NEVER cookie)
 *
 * Both `buildApiHeaders` and `buildImageXHeaders` (as well as `buildApiQueryUrl`)
 * enforce Fail-Closed `WebFingerprint` validation and throw `FingerprintMissingError`
 * (`fingerprint_missing`) when no valid fingerprint is present.
 *
 * @module dsh-doubao-connect/infra/account/headers
 */
import { randomUUID } from 'node:crypto'
import { requireWebFingerprint, type WebFingerprint } from './fingerprint.ts'

export interface ApiHeadersInput {
  fingerprint: WebFingerprint | null | undefined
  cookieHeader: string
  extra?: Record<string, string>
}

export interface ImageXHeadersInput {
  fingerprint: WebFingerprint | null | undefined
  sigV4Headers: Record<string, string>
  extra?: Record<string, string>
}

export interface TosHeadersInput {
  auth: string
  contentCrc32: string
  contentType: string
  uploadHeader?: Record<string, string>
}

const DEFAULT_SEC_CH_UA_MOBILE = '?0'
const DEFAULT_SEC_CH_UA_PLATFORM = '"Windows"'

function stripForbiddenKeys(
  record: Record<string, string>,
  forbiddenLower: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(record)) {
    if (forbiddenLower.has(key.toLowerCase())) continue
    out[key] = value
  }
  return out
}

/**
 * Headers for `www.doubao.com/alice/*` and `/chat/completion`.
 * Requires a valid WebFingerprint (Fail-Closed).
 */
export function buildApiHeaders(input: ApiHeadersInput): Record<string, string> {
  const fp = requireWebFingerprint(input.fingerprint, 'www.doubao.com API')
  const headers: Record<string, string> = {
    'User-Agent': fp.userAgent,
    Referer: fp.referer,
    accept: '*/*',
    'accept-language': 'zh-CN,zh;q=0.9',
    ...(fp.secChUa === undefined ? {} : { 'sec-ch-ua': fp.secChUa }),
    'sec-ch-ua-mobile': fp.secChUaMobile ?? DEFAULT_SEC_CH_UA_MOBILE,
    'sec-ch-ua-platform': fp.secChUaPlatform ?? DEFAULT_SEC_CH_UA_PLATFORM,
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'agw-js-conv': 'str',
    'x-flow-trace': `${randomUUID().replace(/-/g, '')}-${randomUUID().replace(/-/g, '')}-01`,
    'last-event-id': 'undefined',
    cookie: input.cookieHeader,
  }
  if (input.extra !== undefined) {
    Object.assign(headers, input.extra)
  }
  return headers
}

/**
 * Build a Fail-Closed query URL for `www.doubao.com` API endpoints using only
 * the captured `WebFingerprint.query` plus a fresh `web_tab_id`.
 */
export function buildApiQueryUrl(
  endpoint: string,
  fingerprint: WebFingerprint | null | undefined,
  msToken?: string,
): string {
  const fp = requireWebFingerprint(fingerprint, endpoint)
  const params = new URLSearchParams({ ...fp.query, web_tab_id: randomUUID() })
  if (msToken) params.set('msToken', msToken)
  return `${endpoint}?${params.toString()}`
}

const IMAGEX_FORBIDDEN_HEADERS = new Set(['last-event-id', 'agw-js-conv', 'cookie'])

/**
 * Headers for `www.doubao.com/top/v1` ImageX control calls.
 *
 * Carries AWS SigV4 headers + WebFingerprint `User-Agent`/`Referer`/`sec-ch-ua*`
 * and explicitly excludes `last-event-id`, `agw-js-conv`, and `cookie`.
 */
export function buildImageXHeaders(input: ImageXHeadersInput): Record<string, string> {
  const fp = requireWebFingerprint(input.fingerprint, 'www.doubao.com/top/v1')
  const base: Record<string, string> = {
    'User-Agent': fp.userAgent,
    Referer: fp.referer,
    ...(fp.secChUa === undefined ? {} : { 'sec-ch-ua': fp.secChUa }),
    'sec-ch-ua-mobile': fp.secChUaMobile ?? DEFAULT_SEC_CH_UA_MOBILE,
    'sec-ch-ua-platform': fp.secChUaPlatform ?? DEFAULT_SEC_CH_UA_PLATFORM,
  }
  const merged = {
    ...base,
    ...stripForbiddenKeys(input.sigV4Headers, IMAGEX_FORBIDDEN_HEADERS),
    ...(input.extra === undefined ? {} : stripForbiddenKeys(input.extra, IMAGEX_FORBIDDEN_HEADERS)),
  }
  return merged
}

const TOS_FORBIDDEN_HEADERS = new Set(['cookie'])

/**
 * Headers for binary uploads to `tos-*.snssdk.com`.
 *
 * Carries `Authorization`, `Content-CRC32`, `Content-Type`, and any non-cookie
 * `uploadHeader` entries. NEVER includes `cookie`.
 */
export function buildTosHeaders(input: TosHeadersInput): Record<string, string> {
  const extra = input.uploadHeader === undefined
    ? {}
    : stripForbiddenKeys(input.uploadHeader, TOS_FORBIDDEN_HEADERS)
  return {
    Authorization: input.auth,
    'Content-CRC32': input.contentCrc32,
    'Content-Type': input.contentType,
    ...extra,
  }
}
