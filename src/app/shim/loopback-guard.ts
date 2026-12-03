/**
 * Shared loopback HTTP security gate used by both `LoopbackShim` and the
 * host status routes (`src/doubao-status.ts`, Spec §4.1).
 *
 * Enforces:
 *   - Loopback-only `Host` header (blocks DNS rebinding);
 *   - Loopback-only `Origin` header & rejects `sec-fetch-site: cross-site`;
 *   - Constant-time bearer verification (for `LoopbackShim`);
 *   - Non-simple custom write header (`DOUBAO_WRITE_HEADER`) for mutating status routes;
 *   - Strict `application/json` content-type checks.
 *
 * @module dsh-doubao-connect/app/shim/loopback-guard
 */
import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DOUBAO_WRITE_HEADER } from '../../shared/index.ts'

export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** Strip a port and preserve IPv6 brackets from a Host header value. */
export function hostnameOfHost(host: string): string {
  let hostname = host.trim()
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']')
    return end === -1 ? hostname : hostname.slice(0, end + 1)
  }
  const colon = hostname.lastIndexOf(':')
  if (colon !== -1 && /^\d+$/.test(hostname.slice(colon + 1))) {
    hostname = hostname.slice(0, colon)
  }
  return hostname
}

/** True when `Host` names loopback (`127.0.0.1`, `localhost`, `[::1]`). */
export function hostIsLoopback(host: string | undefined): boolean {
  if (host === undefined || host.trim() === '') return false
  return LOOPBACK_HOSTS.has(hostnameOfHost(host))
}

/** True when `Origin` is absent (same-origin/non-browser) or names loopback. */
export function originIsLoopback(origin: string | undefined): boolean {
  if (origin === undefined || origin.trim() === '') return true
  try {
    const { hostname } = new URL(origin)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}

/** True when a browser explicitly labeled the request `cross-site`. */
export function isCrossSiteFetch(req: IncomingMessage): boolean {
  return req.headers['sec-fetch-site'] === 'cross-site'
}

/** Return a single string header value, treating repeated array headers as absent. */
export function singleHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return typeof value === 'string' ? value : undefined
}

/** True when `Content-Type` starts with `application/json`. */
export function isJsonContentType(req: IncomingMessage): boolean {
  const type = req.headers['content-type']
  return typeof type === 'string' && type.trim().toLowerCase().startsWith('application/json')
}

/** Constant-time `Authorization: Bearer <secret>` verification. */
export function bearerMatches(req: IncomingMessage, expectedSecret: string): boolean {
  const header = req.headers.authorization
  if (typeof header !== 'string') return false
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (match === null) return false
  const a = Buffer.from(match[1]!)
  const b = Buffer.from(expectedSecret)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export function writeJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  })
  res.end(body)
}

/** OpenAI-shaped error envelope expected by pi-ai. */
export function writeOpenAIError(res: ServerResponse, status: number, code: string, message: string): void {
  writeJson(res, status, { error: { message, type: code, code } })
}

/** Shared security gate for host status routes (`/plugins/dsh-doubao-connect/*`). */
export function guardLoopbackStatusRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: { write?: boolean } = {},
): boolean {
  if (!hostIsLoopback(req.headers.host)) {
    writeJson(res, 403, { error: 'host-not-loopback' }, { 'cache-control': 'no-store' })
    return false
  }
  if (isCrossSiteFetch(req) || !originIsLoopback(req.headers.origin)) {
    writeJson(res, 403, { error: 'origin-not-trusted' }, { 'cache-control': 'no-store' })
    return false
  }
  if (options.write === true && req.headers[DOUBAO_WRITE_HEADER] === undefined) {
    writeJson(res, 403, { error: 'missing-write-header' }, { 'cache-control': 'no-store' })
    return false
  }
  return true
}
