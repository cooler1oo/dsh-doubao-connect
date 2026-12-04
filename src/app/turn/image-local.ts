/**
 * Image download helper for `TurnExecutor`: downloads generated images locally
 * for reliable Harness Markdown display, with URL fallback.
 *
 * Security boundaries (#42):
 *   - Strict `https:` protocol enforcement (rejects `http:`, `file:`, etc.)
 *   - Bounded request timeout (`LOCAL_IMAGE_TIMEOUT_MS`) via `AbortSignal`
 *   - Hard response size cap (`LOCAL_IMAGE_MAX_BYTES`) checked via both
 *     `Content-Length` and streaming chunk accumulation
 *   - Extension derived strictly from validated image `Content-Type` allow-list
 *   - Cryptographic random suffix appended to prevent same-second collisions
 *
 * @module dsh-doubao-connect/app/turn/image-local
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { markdownSafeUrl, type DoubaoImage } from '../../domain/wire/index.ts'

export const LOCAL_IMAGE_TIMEOUT_MS = 15_000
export const LOCAL_IMAGE_MAX_BYTES = 20 * 1024 * 1024

export interface ImageLocalDeps {
  dir?: string
  fetchFn?: typeof fetch
  timeoutMs?: number
  maxBytes?: number
  now?: () => Date
  randomSuffix?: () => string
}

const CONTENT_TYPE_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
}

function isHttpsUrl(raw: string): boolean {
  try {
    return new URL(raw).protocol === 'https:'
  } catch {
    return false
  }
}

function extensionForContentType(header: string | null): string | undefined {
  if (header === null) return undefined
  const mime = header.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return CONTENT_TYPE_EXT[mime]
}

async function readBoundedBody(res: Response, maxBytes: number): Promise<Buffer | undefined> {
  const lengthHeader = res.headers.get('content-length')
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {})
      return undefined
    }
  }

  if (res.body === null) {
    const buf = Buffer.from(await res.arrayBuffer())
    return buf.byteLength > 0 && buf.byteLength <= maxBytes ? buf : undefined
  }

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return undefined
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  if (total === 0) return undefined
  return Buffer.concat(chunks, total)
}

/** Download generated images locally for reliable Harness Markdown preview, with URL fallback. */
export async function imageMarkdownLocal(
  images: readonly DoubaoImage[],
  deps: ImageLocalDeps = {},
): Promise<string> {
  if (images.length === 0) return ''
  const dir = deps.dir ?? join(homedir(), '.dsh', 'dsh-doubao-connect-images')
  const doFetch = deps.fetchFn ?? fetch
  const timeoutMs = deps.timeoutMs ?? LOCAL_IMAGE_TIMEOUT_MS
  const maxBytes = deps.maxBytes ?? LOCAL_IMAGE_MAX_BYTES
  const now = deps.now ?? (() => new Date())
  const suffixFn = deps.randomSuffix ?? (() => randomBytes(4).toString('hex'))

  const parts: string[] = []
  for (const [i, image] of images.entries()) {
    const fallback = `![豆包生图 ${i + 1}](${markdownSafeUrl(image.url)})`
    if (!isHttpsUrl(image.url)) {
      parts.push(fallback)
      continue
    }
    try {
      const res = await doFetch(image.url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' })
      if (res.url !== '' && !isHttpsUrl(res.url)) {
        await res.body?.cancel().catch(() => {})
        parts.push(fallback)
        continue
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        parts.push(fallback)
        continue
      }
      const ext = extensionForContentType(res.headers.get('content-type'))
      if (ext === undefined) {
        await res.body?.cancel().catch(() => {})
        parts.push(fallback)
        continue
      }
      const buf = await readBoundedBody(res, maxBytes)
      if (buf === undefined) {
        parts.push(fallback)
        continue
      }
      mkdirSync(dir, { recursive: true })
      const stamp = now().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      const file = join(dir, `doubao-${stamp}-${i + 1}-${suffixFn()}.${ext}`)
      writeFileSync(file, buf)
      parts.push(`![豆包生图 ${i + 1}](${file.replace(/\\/g, '/')})`)
    } catch {
      parts.push(fallback)
    }
  }
  return parts.join('\n\n')
}
