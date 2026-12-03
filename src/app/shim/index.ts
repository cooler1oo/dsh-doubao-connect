/**
 * Public barrel for `src/app/shim/`.
 *
 * @module dsh-doubao-connect/app/shim
 */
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
