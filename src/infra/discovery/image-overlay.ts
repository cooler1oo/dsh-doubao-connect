/**
 * Reads the optional `image-models.json` overlay from the plugin root so
 * `src/domain/catalog/` remains completely free of Node filesystem I/O.
 *
 * @module dsh-doubao-connect/infra/discovery/image-overlay
 */
import { readFileSync } from 'node:fs'
import { DEFAULT_IMAGE_MODEL_NAME } from '../../domain/catalog/index.ts'

const DEFAULT_OVERLAY_URL = new URL('../../../image-models.json', import.meta.url)

/**
 * Read the synced Seedream display label from `image-models.json`, if present.
 * Never throws; returns `undefined` when absent or unreadable.
 */
export function readImageModelLabel(overlayPath?: string | URL): string | undefined {
  try {
    const target = overlayPath ?? DEFAULT_OVERLAY_URL
    const parsed = JSON.parse(readFileSync(target, 'utf8')) as { label?: unknown }
    return typeof parsed.label === 'string' && parsed.label !== '' ? parsed.label : undefined
  } catch {
    return undefined
  }
}

/** Resolved display name for the `image-gen` capability alias. */
export const DOUBAO_IMAGE_MODEL_NAME: string =
  readImageModelLabel() ?? DEFAULT_IMAGE_MODEL_NAME
