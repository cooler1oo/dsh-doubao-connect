/**
 * Public barrel for the discovery infrastructure layer (`src/infra/discovery/`).
 *
 * @module dsh-doubao-connect/infra/discovery
 */

export {
  DOUBAO_IMAGE_MODEL_NAME,
  readImageModelLabel,
} from './image-overlay.ts'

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
  type ModelDiscoveryDeps,
  type ModelDiscoveryService,
} from './model-discovery.ts'

export {
  defaultModelRegistry,
  discoverAllCachedModels,
  discoverModels,
  discoveryCacheDirs,
  invalidateDiscovery,
  liveModels,
  readPreferencesEntries,
  refreshDiscovery,
  staticModels,
} from './default-discovery.ts'
