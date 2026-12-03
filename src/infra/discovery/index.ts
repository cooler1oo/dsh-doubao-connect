/**
 * Public barrel for the discovery infrastructure layer (`src/infra/discovery/`).
 *
 * @module dsh-doubao-connect/infra/discovery
 */

export {
  looksLikeModelKey,
  looksLikeModelName,
  parseBriefListResponse,
  parseCacheBuffer,
  parseMenuItems,
  parsePreferencesJson,
} from './v8-cache-parser.ts'

export {
  createModelDiscovery,
  DISCOVERY_TTL_MS,
  DOUBAO_IMAGE_MODEL_NAME,
  type ModelDiscoveryDeps,
  type ModelDiscoveryService,
} from './model-discovery.ts'

export {
  defaultModelRegistry,
  discoverAllCachedModels,
  discoverModels,
  discoveryCacheDirs,
  fetchBriefListHttp,
  invalidateDiscovery,
  liveModels,
  readPreferencesEntries,
  refreshDiscovery,
  staticModels,
} from './default-discovery.ts'
