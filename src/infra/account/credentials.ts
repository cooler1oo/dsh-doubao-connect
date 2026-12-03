/**
 * Sealed browser credentials storage and `sid_guard` expiry parser.
 *
 * Cookies are sealed on disk via Windows DPAPI (`dpapi.ts`) under the current
 * user scope. Plaintext cookies remain in memory only.
 *
 * @module dsh-doubao-connect/infra/account/credentials
 */
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { dpapiCall } from './dpapi.ts'

export interface DoubaoCredentials {
  /** Cookie pairs ready for a `Cookie:` header. */
  header: string
  /** Individual pairs, for selective use (e.g. msToken in a query string). */
  pairs: Map<string, string>
  /** True when a usable session was loaded. */
  ok: boolean
  /** Human-readable reason when `ok` is false. Never contains a secret. */
  reason?: string
}

export const CREDENTIAL_TTL_MS = 10 * 60 * 1000

export const CORE_AUTH_COOKIE_NAMES = [
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'uid_tt',
] as const

export const REQUIRED_COOKIE_NAMES = [
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'sid_guard',
  'uid_tt',
  'ttwid',
  'odin_tt',
  'passport_csrf_token',
  's_v_web_id',
] as const

export const BROWSER_CACHE_FILENAME = 'dsh-doubao-connect-credentials-browser.dpapi'

export function browserCachePath(accountId = 'primary'): string {
  if (accountId === 'primary') {
    return join(homedir(), '.dsh', BROWSER_CACHE_FILENAME)
  }
  const safeId = accountId.replace(/[^a-zA-Z0-9_-]/g, '_')
  return join(homedir(), '.dsh', `dsh-doubao-connect-credentials-browser-${safeId}.dpapi`)
}

/**
 * Parse server-side session expiry (epoch ms) from the `sid_guard` cookie.
 *
 * Format: `sessionid|issued_epoch|ttl_seconds|"Mon, 07 Dec 2026 ..."` (also
 * accepts percent-encoded `%7C`/`%2C`/`%3A` separators).
 */
export function parseSidGuardExpiry(pairs: ReadonlyMap<string, string>): number | null {
  const raw = pairs.get('sid_guard')
  if (raw === undefined) return null
  const guard = raw.replace(/%7C/gi, '|').replace(/%2C/gi, ',').replace(/%3A/gi, ':')
  const parts = guard.split('|')
  if (parts.length < 3) return null
  const issued = Number(parts[1])
  const ttl = Number(parts[2])
  if (!Number.isFinite(issued) || !Number.isFinite(ttl) || issued <= 0) return null
  return (issued + ttl) * 1000
}

/** Build a `Cookie:` header string from a cookie map. */
export function formatCookieHeader(pairs: ReadonlyMap<string, string>): string {
  return [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

/** Seal browser-harvested cookies to disk. Throws on DPAPI failure. */
export function saveBrowserCredentials(
  pairs: Map<string, string>,
  filePath = browserCachePath(),
): void {
  const header = formatCookieHeader(pairs)
  const payload = JSON.stringify({
    savedAt: Date.now(),
    source: 'browser',
    header,
    pairs: [...pairs.entries()],
  })
  const sealed = dpapiCall('protect', Buffer.from(payload, 'utf8'))
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, sealed, { mode: 0o600 })
}

export type ReadBrowserCredentialsResult =
  | { ok: true; credentials: DoubaoCredentials }
  | { ok: false; kind: 'missing' | 'dpapi' | 'incomplete'; reason: string }

/** Read the sealed browser session along with a structured failure diagnosis. */
export function readBrowserCredentials(filePath = browserCachePath()): ReadBrowserCredentialsResult {
  let sealed: Buffer
  try {
    sealed = readFileSync(filePath)
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') {
      return {
        ok: false,
        kind: 'missing',
        reason: '还没有浏览器登录态。请在豆包卡片里点「重新登录」扫码一次。',
      }
    }
    return {
      ok: false,
      kind: 'dpapi',
      reason: `本机保存的会话无法读取（${(error as Error)?.message ?? String(error)}），请重新登录一次。`,
    }
  }

  let parsed: { header?: unknown; pairs?: unknown }
  try {
    const json = dpapiCall('unprotect', sealed).toString('utf8')
    parsed = JSON.parse(json) as { header?: unknown; pairs?: unknown }
  } catch (error: unknown) {
    return {
      ok: false,
      kind: 'dpapi',
      reason: `本机保存的会话无法解密（${(error as Error)?.message ?? String(error)}），请重新登录一次。`,
    }
  }

  if (typeof parsed.header !== 'string' || !Array.isArray(parsed.pairs)) {
    return {
      ok: false,
      kind: 'dpapi',
      reason: '本机保存的会话格式损坏（无法解密），请重新登录一次。',
    }
  }

  const pairs = new Map<string, string>()
  for (const entry of parsed.pairs) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const [name, value] = entry as [unknown, unknown]
    if (typeof name === 'string' && typeof value === 'string' && name !== '') {
      pairs.set(name, value)
    }
  }

  const missingCore = CORE_AUTH_COOKIE_NAMES.filter((name) => !pairs.get(name))
  if (missingCore.length > 0) {
    return {
      ok: false,
      kind: 'incomplete',
      reason: `登录态不完整（缺少 ${missingCore.join(', ')}），请在豆包卡片里点「重新登录」重新扫码。`,
    }
  }
  return { ok: true, credentials: { ok: true, header: parsed.header, pairs } }
}

/** Read the sealed browser session, or `undefined` when absent/unusable. */
export function loadBrowserCredentials(filePath = browserCachePath()): DoubaoCredentials | undefined {
  const result = readBrowserCredentials(filePath)
  return result.ok ? result.credentials : undefined
}

/** True when a sealed browser session exists on disk. */
export function hasBrowserCredentials(filePath = browserCachePath()): boolean {
  return loadBrowserCredentials(filePath) !== undefined
}

/** Delete the sealed session file on disk. */
export function clearBrowserCredentials(filePath = browserCachePath()): void {
  try { unlinkSync(filePath) } catch { /* already gone */ }
}

/* ------------------------------------------------------------------ *
 * Legacy process-cache compatibility wrappers (removed in #17/#19)
 * ------------------------------------------------------------------ */

const DPAPI_FAILURE_CACHE_TTL_MS = 15_000
let cached: { at: number; credentials: DoubaoCredentials; ttlMs: number } | undefined

export function loadDoubaoCredentials(options: { force?: boolean } = {}): DoubaoCredentials {
  const now = Date.now()
  if (!options.force && cached !== undefined && now - cached.at < cached.ttlMs) {
    return cached.credentials
  }

  const read = readBrowserCredentials()
  const credentials: DoubaoCredentials = read.ok
    ? read.credentials
    : {
        ok: false,
        reason: read.reason,
        header: '',
        pairs: new Map(),
      }

  if (read.ok) {
    cached = { at: now, credentials, ttlMs: CREDENTIAL_TTL_MS }
  } else if (read.kind === 'dpapi') {
    cached = { at: now, credentials, ttlMs: DPAPI_FAILURE_CACHE_TTL_MS }
  } else {
    cached = undefined
  }
  return credentials
}

export function invalidateCredentialCache(): void {
  cached = undefined
}

export function clearCredentialCache(): void {
  cached = undefined
  clearBrowserCredentials()
}
