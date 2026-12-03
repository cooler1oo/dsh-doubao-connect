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
  extractVisionFromMessages,
  markdownSafeUrl,
  parseInlineDataUrl,
  type DoubaoImage,
} from '../../domain/wire/index.ts'

export interface PendingImage {
  bytes: Buffer
  mime: string
  name?: string
}

/** Decode a `data:<mime>;base64,<data>` URL, or return `undefined`. */
export function parseDataUrl(url: string): { mime: string; bytes: Buffer } | undefined {
  const parsed = parseInlineDataUrl(url)
  if (parsed === undefined) return undefined
  return { mime: parsed.mime, bytes: Buffer.from(parsed.bytes) }
}

/** Extract all inline bitmap images from one inbound message's `content`. */
export function collectImages(content: unknown): PendingImage[] {
  const extracted = extractVisionFromMessages([{ role: 'user', content }])
  return extracted.images.map((image) => ({
    bytes: Buffer.from(image.bytes),
    mime: image.mime,
    ...(image.name === undefined ? {} : { name: image.name }),
  }))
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
