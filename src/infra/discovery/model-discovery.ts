/**
 * Infrastructure model discovery service: combines online HTTP `brief_list`,
 * Desktop `Default/Preferences` (`BriefListRequestCache`), and IndexedDB
 * LevelDB caches, feeding merged entries into `ModelRegistry`.
 *
 * All external collaborators (profile directory enumeration and HTTP transport)
 * are injected via {@link ModelDiscoveryDeps} so `src/infra/discovery/` stays
 * decoupled from legacy root modules.
 *
 * @module dsh-doubao-connect/infra/discovery/model-discovery
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_IMAGE_MODEL_NAME,
  doubaoCatalogEntries,
  mergeDiscoveredModels,
  ModelRegistry,
  resolveModelRequest,
  type DiscoveredEntry,
  type DoubaoCatalogEntry,
  type DoubaoModelInfo,
  type ResolvedModelRequest,
  type ResolveRequestInput,
} from '../../domain/catalog/index.ts'
import type { AccountSession } from '../account/index.ts'
import {
  parseBriefListResponse,
  parseCacheBuffer,
  parsePreferencesJson,
} from './v8-cache-parser.ts'

/** Inlined static display name for the `image-gen` capability alias (Q9). */
export const DOUBAO_IMAGE_MODEL_NAME: string = DEFAULT_IMAGE_MODEL_NAME

/** How long a discovery result is reused before re-reading the cache. */
export const DISCOVERY_TTL_MS = 10 * 60 * 1000

const CACHE_DB_DIRS = [
  'chrome_doubao-chat_0.indexeddb.leveldb',
  'chrome_doubao-launcher_0.indexeddb.leveldb',
]

export interface ModelDiscoveryDeps {
  /** Candidate Doubao user-data profile directories to scan on disk. */
  listProfileDirs: () => string[]
  /** Optional HTTP fetcher returning the parsed JSON body of `brief_list`. */
  fetchBriefList?: (session?: AccountSession) => Promise<unknown | undefined>
  /** Optional image-gen display label override (defaults to `DOUBAO_IMAGE_MODEL_NAME`). */
  imageModelName?: string
}

export interface ModelDiscoveryService {
  // Primary narrow 4-method surface
  list: (now?: number) => DoubaoModelInfo[]
  refresh: (options?: { force?: boolean; now?: number; session?: AccountSession }) => Promise<DoubaoModelInfo[]>
  resolveRequest: (input: ResolveRequestInput, now?: number) => ResolvedModelRequest
  catalogEntries: (savedEnabledIds?: readonly string[], now?: number) => DoubaoCatalogEntry[]

  // Internal/compatibility surface retained for existing callers & diagnostics
  readonly registry: ModelRegistry
  discoveryCacheDirs: () => string[]
  readPreferencesEntries: () => DiscoveredEntry[]
  discoverAllCachedModels: () => DiscoveredEntry[]
  discoverModels: (now?: number) => DoubaoModelInfo[] | undefined
  staticModels: () => DoubaoModelInfo[]
  liveModels: (now?: number) => DoubaoModelInfo[]
  refreshDiscovery: (options?: { force?: boolean; now?: number; session?: AccountSession }) => Promise<DoubaoModelInfo[]>
  invalidate: () => void
}

function scanLevelDbDir(dir: string): Map<string, DiscoveredEntry> {
  const found = new Map<string, DiscoveredEntry>()
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return found
  }
  for (const file of files) {
    if (!/\.(log|ldb)$/.test(file)) continue
    let buf: Buffer
    try {
      buf = readFileSync(join(dir, file))
    } catch {
      continue
    }
    for (const entry of parseCacheBuffer(buf)) {
      if (!found.has(entry.key)) found.set(entry.key, entry)
    }
  }
  return found
}

function readPreferencesFromDir(userData: string): DiscoveredEntry[] {
  let raw: string
  try {
    raw = readFileSync(join(userData, 'Default', 'Preferences'), 'utf8')
  } catch {
    return []
  }
  return parsePreferencesJson(raw)
}

/** Create an isolated, injectable model discovery instance backed by `ModelRegistry`. */
export function createModelDiscovery(deps: ModelDiscoveryDeps): ModelDiscoveryService {
  const imageModelName = deps.imageModelName ?? DOUBAO_IMAGE_MODEL_NAME
  const registry = new ModelRegistry({ imageModelName })

  let memo: { at: number; models: DoubaoModelInfo[] } | undefined
  let httpEntries: DiscoveredEntry[] | undefined
  let httpFetchedAt = 0
  let inFlightRefresh: Promise<DoubaoModelInfo[]> | undefined

  const discoveryCacheDirs = (): string[] => {
    const dirs: string[] = []
    const seen = new Set<string>()
    for (const userData of deps.listProfileDirs()) {
      for (const dbDir of CACHE_DB_DIRS) {
        const full = join(userData, 'Default', 'IndexedDB', dbDir)
        const key = full.toLowerCase()
        if (!seen.has(key) && existsSync(full)) {
          seen.add(key)
          dirs.push(full)
        }
      }
    }
    return dirs
  }

  const readPreferencesEntries = (): DiscoveredEntry[] => {
    for (const dir of deps.listProfileDirs()) {
      const entries = readPreferencesFromDir(dir)
      if (entries.length > 0) return entries
    }
    return []
  }

  const discoverAllCachedModels = (): DiscoveredEntry[] => {
    const merged = new Map<string, DiscoveredEntry>()
    for (const entry of httpEntries ?? []) {
      if (!merged.has(entry.key)) merged.set(entry.key, entry)
    }
    for (const entry of readPreferencesEntries()) {
      if (!merged.has(entry.key)) merged.set(entry.key, entry)
    }
    for (const dir of discoveryCacheDirs()) {
      for (const [key, entry] of scanLevelDbDir(dir)) {
        if (!merged.has(key)) merged.set(key, entry)
      }
    }
    return [...merged.values()]
  }

  const discoverModels = (now = Date.now()): DoubaoModelInfo[] | undefined => {
    void now
    return mergeDiscoveredModels(discoverAllCachedModels(), imageModelName)
  }

  const staticModels = (): DoubaoModelInfo[] => registry.staticModels()

  const liveModels = (now = Date.now()): DoubaoModelInfo[] => {
    if (memo !== undefined && now - memo.at < DISCOVERY_TTL_MS) return memo.models
    const all = discoverAllCachedModels()
    const models = all.length > 0 ? registry.updateDiscovered(all) : (registry.reset(), registry.staticModels())
    memo = { at: now, models }
    return models
  }

  const refreshDiscovery = async (
    options: { force?: boolean; now?: number; session?: AccountSession } = {},
  ): Promise<DoubaoModelInfo[]> => {
    const now = options.now ?? Date.now()
    if (!options.force && httpEntries !== undefined && now - httpFetchedAt < DISCOVERY_TTL_MS) {
      return liveModels(now)
    }
    if (!options.force && inFlightRefresh !== undefined) {
      return inFlightRefresh
    }
    const run = (async (): Promise<DoubaoModelInfo[]> => {
      if (deps.fetchBriefList !== undefined) {
        try {
          const payload = await deps.fetchBriefList(options.session)
          if (payload !== undefined) {
            const parsed = parseBriefListResponse(payload)
            if (parsed.length > 0) {
              httpEntries = parsed
              httpFetchedAt = options.now ?? Date.now()
              memo = undefined
            }
          }
        } catch {
          // Offline / auth failures degrade gracefully to local caches or static list.
        }
      }
      return liveModels(options.now ?? Date.now())
    })()
    if (!options.force) inFlightRefresh = run
    try {
      return await run
    } finally {
      if (inFlightRefresh === run) inFlightRefresh = undefined
    }
  }

  const invalidate = (): void => {
    memo = undefined
    httpEntries = undefined
    httpFetchedAt = 0
    registry.reset()
  }

  const resolveRequest = (input: ResolveRequestInput, now?: number): ResolvedModelRequest =>
    resolveModelRequest(input, liveModels(now))

  const catalogEntries = (savedEnabledIds?: readonly string[], now?: number): DoubaoCatalogEntry[] =>
    doubaoCatalogEntries(liveModels(now), savedEnabledIds)

  return {
    list: liveModels,
    refresh: refreshDiscovery,
    resolveRequest,
    catalogEntries,
    registry,
    discoveryCacheDirs,
    readPreferencesEntries,
    discoverAllCachedModels,
    discoverModels,
    staticModels,
    liveModels,
    refreshDiscovery,
    invalidate,
  }
}
