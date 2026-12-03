/**
 * Compatibility facade delegating to `src/app/shim/`, `src/app/turn/`,
 * and `src/domain/wire/` (pending #19 cleanup).
 *
 * @module dsh-doubao-connect/shim
 */
import {
  buildImagePrompt,
  buildPrompt,
  errorCodeFor,
  fitPromptToByteBudget,
  imageMarkdown,
  overflowIfOversized,
} from './domain/wire/index.ts'
import {
  imageMarkdownLocal,
  requestOptions as turnRequestOptions,
} from './app/turn/index.ts'
import {
  DOUBAO_STREAM_IDLE_TIMEOUT_MS,
  createLoopbackShim,
  createRequestLifecycle,
  type DoubaoShim,
  type DoubaoShimOptions,
} from './app/shim/index.ts'
import { liveModels } from './doubao-discovery.ts'
import { uploadImage } from './doubao-upload.ts'

export {
  DOUBAO_STREAM_IDLE_TIMEOUT_MS,
  buildImagePrompt,
  buildPrompt,
  createRequestLifecycle,
  errorCodeFor,
  fitPromptToByteBudget,
  imageMarkdown,
  imageMarkdownLocal,
  overflowIfOversized,
  type DoubaoShim,
  type DoubaoShimOptions,
}

export function requestOptions(parsed: {
  model?: string | undefined
  reasoning_effort?: string | null | undefined
}) {
  return turnRequestOptions(parsed, liveModels())
}

export function createDoubaoShim(options: DoubaoShimOptions = {}): DoubaoShim {
  return createLoopbackShim({
    getLiveModels: liveModels,
    uploadImage,
    ...options,
  })
}