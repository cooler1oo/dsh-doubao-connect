/**
 * Public barrel for the discovery infrastructure layer (`src/infra/discovery/`).
 *
 * Global singleton wrappers have been removed; instantiate `createModelDiscovery`
 * once at the composition root bound to `AccountSession`.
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
  defaultProfileDirs,
  DISCOVERY_TTL_MS,
  DOUBAO_IMAGE_MODEL_NAME,
  type ModelDiscoveryDeps,
  type ModelDiscoveryService,
} from './model-discovery.ts'
