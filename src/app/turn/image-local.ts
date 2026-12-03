/**
 * Image helpers for `TurnExecutor`: parsing inbound `data:image/...;base64,...`
 * blocks and downloading generated images locally for Markdown display.
 *
 * @module dsh-doubao-connect/app/turn/image-local
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  DoubaoUpstreamError,
  markdownSafeUrl,
  type DoubaoImage,
} from '../../domain/wire/index.ts'

export interface PendingImage {
  bytes: Buffer
  mime: string
  name?: string
}

/** Decode a `data:<mime>;base64,<data>` URL, or return `undefined`. */
export function parseDataUrl(url: string): { mime: string; bytes: Buffer } | undefined {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(url.trim())
  if (match === null) return undefined
  const mime = match[1]!.trim().toLowerCase()
  const raw = match[2]!.replace(/\s+/g, '')
  if (raw.length === 0) return undefined
  return { mime, bytes: Buffer.from(raw, 'base64') }
}

/** Extract all inline base64 images from one inbound message's `content`. */
export function collectImages(content: unknown): PendingImage[] {
  if (!Array.isArray(content)) return []
  const found: PendingImage[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const record = block as { type?: string; image_url?: { url?: string } | string }
    if (record.type !== 'image_url') continue
    const url = typeof record.image_url === 'string' ? record.image_url : record.image_url?.url
    const parsed = typeof url === 'string' ? parseDataUrl(url) : undefined
    if (parsed === undefined || !parsed.mime.startsWith('image/')) {
      throw new DoubaoUpstreamError(
        '图片上传失败：无法读取消息里的图片（只支持内联的 data URL 形式），请重新附上图片再发送。',
      )
    }
    found.push({ bytes: parsed.bytes, mime: parsed.mime })
  }
  return found
}

/** Download generated images locally for reliable Harness Markdown preview, with URL fallback. */
export async function imageMarkdownLocal(images: readonly DoubaoImage[]): Promise<string> {
  if (images.length === 0) return ''
  const dir = join(homedir(), '.dsh', 'dsh-doubao-connect-images')
  const parts: string[] = []
  for (const [i, image] of images.entries()) {
    const fallback = `![豆包生图 ${i + 1}](${markdownSafeUrl(image.url)})`
    try {
      const res = await fetch(image.url)
      if (!res.ok) {
        parts.push(fallback)
        continue
      }
      const buf = Buffer.from(await res.arrayBuffer())
      mkdirSync(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      const file = join(dir, `doubao-${stamp}-${i + 1}.png`)
      writeFileSync(file, buf)
      parts.push(`![豆包生图 ${i + 1}](${file.replace(/\\/g, '/')})`)
    } catch {
      parts.push(fallback)
    }
  }
  return parts.join('\n\n')
}
