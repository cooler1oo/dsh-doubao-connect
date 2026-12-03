/**
 * AWS SigV4 signing helper for Doubao ImageX (`/top/v1`) control endpoints.
 *
 * Captured wire contract (2026-12-01):
 *   - Region: `cn-north-1`, Service: `imagex`
 *   - `SignedHeaders` intentionally excludes `host` (`x-amz-date;x-amz-security-token`
 *     for GET, plus `x-amz-content-sha256` for POST), matching the real Doubao web client.
 *
 * @module dsh-doubao-connect/infra/upload/sigv4
 */
import { createHash, createHmac } from 'node:crypto'

export interface SignInput {
  method: 'GET' | 'POST'
  path: string
  query: Array<[string, string]>
  amzDate: string
  accessKey: string
  secretKey: string
  sessionToken: string
  /** Request body for POST; GET hashes the empty string. */
  body?: string
}

/** RFC 3986 encoding for SigV4 canonical query strings. */
function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  )
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

/** Format timestamp as SigV4 `YYYYMMDDTHHMMSSZ`. */
export function amzDateNow(now = new Date()): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
}

export function signImageX(input: SignInput): Record<string, string> {
  const payloadHash = sha256Hex(input.body ?? '')
  const canonicalQuery = [...input.query]
    .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  const headers: Record<string, string> = input.method === 'POST'
    ? {
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': input.amzDate,
        'x-amz-security-token': input.sessionToken,
      }
    : {
        'x-amz-date': input.amzDate,
        'x-amz-security-token': input.sessionToken,
      }
  const names = Object.keys(headers).sort()
  const signedHeaders = names.join(';')
  const canonicalHeaders = names.map((name) => `${name}:${headers[name]}\n`).join('')
  const canonicalRequest = [
    input.method,
    input.path,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')
  const date = input.amzDate.slice(0, 8)
  const scope = `${date}/cn-north-1/imagex/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    input.amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n')
  const kSigning = hmac(
    hmac(hmac(hmac(`AWS4${input.secretKey}`, date), 'cn-north-1'), 'imagex'),
    'aws4_request',
  )
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')
  return {
    ...headers,
    Authorization:
      `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${scope}, `
      + `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
}
