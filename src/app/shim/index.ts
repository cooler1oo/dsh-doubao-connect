/**
 * Public barrel for `src/app/shim/`.
 *
 * @module dsh-doubao-connect/app/shim
 */
import { liveModels } from '../../infra/discovery/index.ts'
import { requestOptions as turnRequestOptions } from '../turn/index.ts'
import { createLoopbackShim, type DoubaoShim, type DoubaoShimOptions } from './loopback-shim.ts'

export {
  LOOPBACK_HOSTS,
  bearerMatches,
  guardLoopbackStatusRequest,
  hostIsLoopback,
  hostnameOfHost,
  isCrossSiteFetch,
  isJsonContentType,
  originIsLoopback,
  singleHeader,
  writeJson,
  writeOpenAIError,
} from './loopback-guard.ts'

export {
  DOUBAO_STREAM_IDLE_TIMEOUT_MS,
  MAX_BODY_BYTES,
  createLoopbackShim,
  createRequestLifecycle,
  type DoubaoShim,
  type DoubaoShimOptions,
} from './loopback-shim.ts'

export function requestOptions(parsed: {
  model?: string | undefined
  reasoning_effort?: string | null | undefined
}) {
  return turnRequestOptions(parsed, liveModels())
}

export function createDoubaoShim(options: DoubaoShimOptions = {}): DoubaoShim {
  return createLoopbackShim({
    ...(options.hostBridge === undefined && options.getLiveModels === undefined ? { getLiveModels: liveModels } : {}),
    ...options,
  })
}
