/**
 * Compatibility facade delegating to `src/infra/upload/` and `src/domain/wire/`
 * (pending #19 cleanup).
 *
 * @module dsh-doubao-connect/upload
 */
import { parseInlineDataUrl } from './domain/wire/index.ts'
import {
  TOS_PUT_CONCURRENCY,
  signImageX,
  uploadImage,
  uploadImages,
  type PendingImage,
  type SignInput,
  type UploadImageOptions,
} from './infra/upload/index.ts'

export type UploadOptions = UploadImageOptions

export {
  TOS_PUT_CONCURRENCY,
  signImageX,
  uploadImage,
  uploadImages,
  type PendingImage,
  type SignInput,
  type UploadImageOptions,
}

/** Legacy helper returning a Node `Buffer` from a `data:` URL. */
export function parseDataUrl(url: string): { bytes: Buffer; mime: string } | undefined {
  const parsed = parseInlineDataUrl(url)
  if (parsed === undefined) return undefined
  return { bytes: Buffer.from(parsed.bytes), mime: parsed.mime }
}
