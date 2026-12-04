/**
 * Pure domain vision input extraction & validation (Spec §3, ADR-0005).
 *
 *   - Extracts `InlineImage` bitmaps (`png`/`jpeg`/`jpg`/`webp`) BEFORE text budget fitting.
 *   - Enforces hard limits (>20 images, >10 MiB single image, >42 MiB total) before network calls.
 *   - Decodes `image/svg+xml` <= 32 KiB into UTF-8 `SvgInlineText` injected into the prompt;
 *     rejects oversized SVG with an actionable hint to export PNG/WebP.
 *   - Rejects remote `http(s)` image URLs (anti-SSRF) and unsupported bitmap formats.
 *   - Pure domain logic — zero Node I/O.
 *
 * @module dsh-doubao-connect/domain/wire/vision-input
 */
import { DoubaoUpstreamError, utf8ByteLength } from './errors.ts'

/** Minimal placeholder text injected for image-only turns (Spec §3). */
export const IMAGE_ONLY_PLACEHOLDER_TEXT = '请查看这张图片'

/** Maximum decoded UTF-8 byte size for inline SVG source text (32 KiB, ADR-0005). */
export const SVG_INLINE_MAX_BYTES = 32 * 1024

/** Maximum bitmap `InlineImage` count per turn (ADR-0005, Q4). */
export const MAX_INLINE_IMAGES = 20

/** Maximum raw byte size of a single `InlineImage` (10 MiB, ADR-0005, Q4). */
export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024

/** Maximum total raw byte size across all `InlineImage`s in one turn (42 MiB, ADR-0005, Q4). */
export const MAX_INLINE_IMAGES_TOTAL_BYTES = 42 * 1024 * 1024

/** Verified bitmap MIME types accepted by Doubao ImageX upload (ADR-0005). */
export const SUPPORTED_INLINE_IMAGE_MIME_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
}

export interface InlineImage {
  /** Raw image bytes to upload to TOS. */
  bytes: Uint8Array
  /** Normalized MIME type (must be in `SUPPORTED_INLINE_IMAGE_MIME_EXT`). */
  mime: string
  /** Optional filename written to `pre_handle` and attachment block. */
  name?: string
}

export interface SvgInlineText {
  /** Decoded UTF-8 XML source. */
  xml: string
  /** UTF-8 byte length of `xml`. */
  byteLength: number
}

export interface VisionExtractionResult<T> {
  /** Text-only normalized messages (all `image_url` blocks stripped; SVGs inlined as text). */
  messages: T[]
  /** Extracted bitmap `InlineImage` payloads ready for TOS upload. */
  images: InlineImage[]
  /** Extracted `SvgInlineText` payloads inlined into message text. */
  svgTexts: SvgInlineText[]
  /** Indices in `messages` that originally carried at least one bitmap `InlineImage`. */
  imageMessageIndices: Set<number>
}

const utf8Decoder = new TextDecoder('utf-8')
const utf8Encoder = new TextEncoder()

/**
 * Validate `InlineImage` batch limits BEFORE any network request is made.
 * Rejects >20 images, >10 MiB single image, or >42 MiB total with a local `context_overflow` error.
 */
export function assertInlineImagesWithinLimits(images: readonly InlineImage[]): void {
  if (images.length > MAX_INLINE_IMAGES) {
    throw new DoubaoUpstreamError(
      `图片上传失败：单次最多支持 ${MAX_INLINE_IMAGES} 张图片（当前 ${images.length} 张），请减少图片数量后重试。`,
      undefined,
      false,
      { kind: 'context_overflow', local: true },
    )
  }
  let totalBytes = 0
  for (const image of images) {
    const size = image.bytes.byteLength
    if (size > MAX_INLINE_IMAGE_BYTES) {
      const mib = (size / (1024 * 1024)).toFixed(2)
      throw new DoubaoUpstreamError(
        `图片上传失败：单张图片超过 10 MiB 上限（当前 ${mib} MiB），请压缩后重试。`,
        undefined,
        false,
        { kind: 'context_overflow', local: true },
      )
    }
    totalBytes += size
    if (totalBytes > MAX_INLINE_IMAGES_TOTAL_BYTES) {
      const mib = (totalBytes / (1024 * 1024)).toFixed(2)
      throw new DoubaoUpstreamError(
        `图片上传失败：本次图片总计超过 42 MiB 上限（当前 ${mib} MiB），请压缩或分批发送。`,
        undefined,
        false,
        { kind: 'context_overflow', local: true },
      )
    }
  }
}

function decodeBase64ToBytes(rawBase64: string): Uint8Array | undefined {
  const compact = rawBase64.replace(/\s+/g, '')
  if (compact.length === 0) return undefined
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) return undefined
  try {
    const binary = atob(compact)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes.byteLength > 0 ? bytes : undefined
  } catch {
    return undefined
  }
}

/**
 * Decode a `data:<mime>[;charset=...][;base64],<payload>` URL into bytes + MIME.
 * Pure JS (zero Node built-ins). Returns `undefined` if malformed or empty.
 */
export function parseInlineDataUrl(url: string): { bytes: Uint8Array; mime: string } | undefined {
  const trimmed = url.trim()
  const match = /^data:([^;,]+)((?:;[^;,]+)*),([\s\S]*)$/s.exec(trimmed)
  if (match === null) return undefined
  const mime = (match[1] ?? '').trim().toLowerCase()
  const params = (match[2] ?? '').toLowerCase()
  const payload = match[3] ?? ''
  const isBase64 = params.split(';').includes('base64')
  if (isBase64) {
    const bytes = decodeBase64ToBytes(payload)
    return bytes === undefined ? undefined : { bytes, mime }
  }
  try {
    const decoded = decodeURIComponent(payload)
    const bytes = utf8Encoder.encode(decoded)
    return bytes.byteLength > 0 ? { bytes, mime } : undefined
  } catch {
    return undefined
  }
}

/** Whether a raw message content array contains any `image_url` block. */
export function contentHasImageUrl(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'image_url') {
      return true
    }
  }
  return false
}

function formatSvgInlineText(xml: string): string {
  return `[SvgInlineText]\n\`\`\`xml\n${xml}\n\`\`\``
}

/**
 * Extract and validate all `InlineImage` and `SvgInlineText` entries from
 * inbound messages BEFORE `fitPromptToByteBudget` runs.
 *
 * Guarantees:
 *   - Remote `http(s)` URLs are rejected immediately (anti-SSRF).
 *   - `image/svg+xml` <= 32 KiB is decoded into UTF-8 XML text inside the prompt;
 *     > 32 KiB throws with an actionable PNG/WebP export hint.
 *   - Unsupported bitmap formats (e.g. gif/bmp) are rejected cleanly.
 *   - >20 images, >10 MiB single image, or >42 MiB total throws locally (`context_overflow`).
 *   - Returned `messages` contain ZERO `image_url` blocks so text budget fitting
 *     never serializes or measures base64 image data.
 */
export function extractVisionFromMessages<T extends { role?: string; content?: unknown }>(
  messages: readonly T[],
): VisionExtractionResult<T> {
  const normalizedMessages: T[] = []
  const images: InlineImage[] = []
  const svgTexts: SvgInlineText[] = []
  const imageMessageIndices = new Set<number>()

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (!Array.isArray(message.content)) {
      normalizedMessages.push(message)
      continue
    }

    const nextBlocks: unknown[] = []
    let messageHasImage = false

    for (const block of message.content) {
      if (!block || typeof block !== 'object') {
        nextBlocks.push(block)
        continue
      }
      const record = block as { type?: string; image_url?: { url?: string } | string }
      if (record.type !== 'image_url') {
        nextBlocks.push(block)
        continue
      }

      const rawUrl = typeof record.image_url === 'string'
        ? record.image_url
        : record.image_url?.url
      const trimmedUrl = typeof rawUrl === 'string' ? rawUrl.trim() : ''

      if (/^https?:\/\//i.test(trimmedUrl)) {
        throw new DoubaoUpstreamError(
          '图片上传失败：出于安全限制（防 SSRF），不支持抓取远程 http(s) 图片外链，请使用内联 data URL 上传本地图片。',
          undefined,
          false,
          { kind: 'invalid_request', httpStatus: 400, local: true },
        )
      }

      const parsed = trimmedUrl !== '' ? parseInlineDataUrl(trimmedUrl) : undefined
      if (parsed === undefined || !parsed.mime.startsWith('image/')) {
        throw new DoubaoUpstreamError(
          '图片上传失败：无法读取消息里的图片（只支持内联的 data URL 形式），请重新附上图片再发送。',
          undefined,
          false,
          { kind: 'invalid_request', httpStatus: 400, local: true },
        )
      }

      if (parsed.mime === 'image/svg+xml') {
        const xml = utf8Decoder.decode(parsed.bytes)
        const byteLength = utf8ByteLength(xml)
        if (byteLength > SVG_INLINE_MAX_BYTES) {
          throw new DoubaoUpstreamError(
            `图片上传失败：SVG 文件超过 32 KiB 上限（当前 ${byteLength} 字节），请先导出为 PNG 或 WebP 后再发送。`,
            undefined,
            false,
            { kind: 'invalid_request', httpStatus: 400, local: true },
          )
        }
        svgTexts.push({ xml, byteLength })
        nextBlocks.push({ type: 'text', text: formatSvgInlineText(xml) })
        continue
      }

      if (SUPPORTED_INLINE_IMAGE_MIME_EXT[parsed.mime] === undefined) {
        throw new DoubaoUpstreamError(
          `图片上传（检查类型）失败：不支持的图片类型 ${parsed.mime}（只支持 png / jpeg / jpg / webp；SVG 文本直读上限 32 KiB）。`,
          undefined,
          false,
          { kind: 'invalid_request', httpStatus: 400, local: true },
        )
      }

      images.push({ bytes: parsed.bytes, mime: parsed.mime })
      messageHasImage = true
    }

    if (messageHasImage) imageMessageIndices.add(index)
    normalizedMessages.push({ ...message, content: nextBlocks } as T)
  }

  assertInlineImagesWithinLimits(images)

  return {
    messages: normalizedMessages,
    images,
    svgTexts,
    imageMessageIndices,
  }
}
