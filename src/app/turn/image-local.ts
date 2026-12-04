/**
 * Image download helper for `TurnExecutor`: downloads generated images locally
 * for reliable Harness Markdown display, with URL fallback.
 *
 * @module dsh-doubao-connect/app/turn/image-local
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { markdownSafeUrl, type DoubaoImage } from '../../domain/wire/index.ts'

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
