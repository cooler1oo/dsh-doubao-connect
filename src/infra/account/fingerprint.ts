/**
 * WebFingerprint persistence, validation, and Fail-Closed gate (ADR-0001).
 *
 * Production risk-bearing endpoints MUST present a valid WebFingerprint
 * captured from the same LoginProfile browser window; when absent or invalid,
 * requests fail closed with `fingerprint_missing` instead of falling back to
 * forged desktop constants.
 *
 * @module dsh-doubao-connect/infra/account/fingerprint
 */
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export interface WebFingerprint {
  userAgent: string
  referer: string
  secChUa?: string
  secChUaMobile?: string
  secChUaPlatform?: string
  query: Record<string, string>
}

/** Legacy alias preserved for existing callers during expand-contract. */
export type BrowserFingerprint = WebFingerprint

export const FINGERPRINT_MISSING_CODE = 'fingerprint_missing' as const

export class FingerprintMissingError extends Error {
  readonly code = FINGERPRINT_MISSING_CODE
  readonly endpoint: string | undefined

  constructor(endpoint?: string) {
    const scope = endpoint ? `（${endpoint}）` : ''
    super(
      `缺少有效的网页身份指纹（WebFingerprint）${scope}，已拒绝向上游发送请求以避免触发 710022004 风控。` +
      '请重新扫码登录或运行 dsh-doubao-connect-doctor --fingerprint 抓取网页指纹。',
    )
    this.name = 'FingerprintMissingError'
    this.endpoint = endpoint
  }
}

/** Per-request signatures / ephemeral tab ids that must never be persisted. */
const VOLATILE_QUERY = new Set([
  'mstoken',
  'ms_token',
  'a_bogus',
  'x-bogus',
  '_signature',
  'web_tab_id',
])

/** Drop per-request/secret params, keep the stable identity. */
export function sanitizeFingerprintQuery(
  input: URLSearchParams | Record<string, string> | string,
): Record<string, string> {
  const entries = typeof input === 'string'
    ? [...new URLSearchParams(input).entries()]
    : input instanceof URLSearchParams
      ? [...input.entries()]
      : Object.entries(input)
  const out: Record<string, string> = {}
  for (const [rawKey, value] of entries) {
    const key = rawKey.trim()
    if (key === '' || value === '') continue
    if (VOLATILE_QUERY.has(key.toLowerCase())) continue
    out[key] = value
  }
  return out
}

/**
 * Build a WebFingerprint from ONE observed same-origin Doubao web app request.
 */
export function fingerprintFromRequest(
  url: string,
  headers: Record<string, string>,
): WebFingerprint | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.hostname !== 'www.doubao.com') return undefined
  const query = sanitizeFingerprintQuery(parsed.searchParams)
  if (query.aid === undefined || query.aid.trim() === '') return undefined
  const userAgent = headers['User-Agent'] ?? headers['user-agent'] ?? ''
  if (userAgent.trim() === '') return undefined
  const referer = headers.Referer ?? headers.referer ?? `${parsed.origin}/chat/`
  const secChUa = headers['sec-ch-ua'] ?? headers['Sec-CH-UA']
  const secChUaMobile = headers['sec-ch-ua-mobile'] ?? headers['Sec-CH-UA-Mobile']
  const secChUaPlatform = headers['sec-ch-ua-platform'] ?? headers['Sec-CH-UA-Platform']
  return {
    userAgent,
    referer,
    ...(secChUa === undefined ? {} : { secChUa }),
    ...(secChUaMobile === undefined ? {} : { secChUaMobile }),
    ...(secChUaPlatform === undefined ? {} : { secChUaPlatform }),
    query,
  }
}

/** True when `fingerprint` satisfies the minimum Fail-Closed identity contract. */
export function isValidWebFingerprint(fingerprint: WebFingerprint | null | undefined): fingerprint is WebFingerprint {
  if (fingerprint === null || fingerprint === undefined) return false
  if (typeof fingerprint.userAgent !== 'string' || fingerprint.userAgent.trim() === '') return false
  if (typeof fingerprint.referer !== 'string' || fingerprint.referer.trim() === '') return false
  if (fingerprint.query === undefined || typeof fingerprint.query !== 'object' || Array.isArray(fingerprint.query)) {
    return false
  }
  const aid = fingerprint.query.aid
  return typeof aid === 'string' && aid.trim() !== ''
}

/** Fail-Closed assertion: throws `FingerprintMissingError` when identity is absent or malformed. */
export function requireWebFingerprint(
  fingerprint: WebFingerprint | null | undefined,
  endpoint?: string,
): WebFingerprint {
  if (!isValidWebFingerprint(fingerprint)) {
    throw new FingerprintMissingError(endpoint)
  }
  return fingerprint
}

/** Default path where the captured identity lives under `~/.dsh`. */
export function browserFingerprintPath(): string {
  return join(homedir(), '.dsh', 'dsh-doubao-connect-browser-fingerprint.json')
}

/** Persist the fingerprint to disk (default or custom path). Contains no credentials. */
export function writeBrowserFingerprint(fingerprint: WebFingerprint, filePath = browserFingerprintPath()): string {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(fingerprint, null, 2) + '\n', 'utf8')
  return filePath
}

function parseFingerprintJson(raw: string): WebFingerprint | undefined {
  const parsed = JSON.parse(raw) as Partial<WebFingerprint>
  const query = parsed.query
  if (typeof parsed.userAgent !== 'string' || typeof parsed.referer !== 'string') return undefined
  if (query === undefined || typeof query !== 'object' || Array.isArray(query)) return undefined
  const pairs = Object.entries(query as Record<string, unknown>)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  const candidate: WebFingerprint = {
    userAgent: parsed.userAgent,
    referer: parsed.referer,
    ...(typeof parsed.secChUa === 'string' ? { secChUa: parsed.secChUa } : {}),
    ...(typeof parsed.secChUaMobile === 'string' ? { secChUaMobile: parsed.secChUaMobile } : {}),
    ...(typeof parsed.secChUaPlatform === 'string' ? { secChUaPlatform: parsed.secChUaPlatform } : {}),
    query: Object.fromEntries(pairs),
  }
  return isValidWebFingerprint(candidate) ? candidate : undefined
}

/** Read a captured identity from disk, or undefined when absent/malformed. */
export function readBrowserFingerprint(filePath = browserFingerprintPath()): WebFingerprint | undefined {
  try {
    return parseFingerprintJson(readFileSync(filePath, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Resolve the active AccountSession fingerprint path:
 * explicit `customPath` > `DSH_DOUBAO_CONNECT_FINGERPRINT_FILE` (test fixture) > default `~/.dsh` path.
 */
export function readAccountFingerprint(customPath?: string): WebFingerprint | undefined {
  const resolved = customPath ?? process.env.DSH_DOUBAO_CONNECT_FINGERPRINT_FILE ?? browserFingerprintPath()
  return readBrowserFingerprint(resolved)
}

/** Delete persisted fingerprint file if present. */
export function clearBrowserFingerprint(filePath = browserFingerprintPath()): void {
  try { unlinkSync(filePath) } catch { /* already gone */ }
}
