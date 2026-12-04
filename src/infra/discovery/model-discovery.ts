/**
 * Infrastructure model discovery service: combines online HTTP `brief_list`
 * (via bound `AccountSession.requestApi`), Desktop `Default/Preferences`
 * (`BriefListRequestCache`), and IndexedDB LevelDB caches, feeding merged
 * entries into `ModelRegistry`.
 *
 * Exposes a narrow 4-method interface (`list`, `refresh`, `resolveRequest`,
 * `catalogEntries`) and is instantiated once at the composition root bound to
 * `AccountSession` — zero global singleton wrapper, zero sessionless branch.
 *
 * @module dsh-doubao-connect/infra/discovery/model-discovery
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_IMAGE_MODEL_NAME,
  doubaoCatalogEntries,
  ModelRegistry,
  resolveModelRequest,
  type DiscoveredEntry,
  type DoubaoCatalogEntry,
  type DoubaoModelInfo,
  type ResolvedModelRequest,
  type ResolveRequestInput,
} from '../../domain/catalog/index.ts'
import {
  ACTION_BAR_BRIEF_LIST_ENDPOINT,
  DEFAULT_BOT_ID,
} from '../../domain/wire/index.ts'
import {
  listDoubaoProfiles,
  type AccountSession,
} from '../account/index.ts'
import {
  parseBriefListResponse,
  parseCacheBuffer,
  parsePreferencesJson,
} from './v8-cache-parser.ts'

/** Inlined static display name for the `image-gen` capability alias (Q9). */
export const DOUBAO_IMAGE_MODEL_NAME: string = DEFAULT_IMAGE_MODEL_NAME

/** How long a discovery result is reused before re-reading the cache. */
export const DISCOVERY_TTL_MS = 10 * 60 * 1000

const BRIEF_LIST_TIMEOUT_MS = 15_000

const CACHE_DB_DIRS = [
  'chrome_doubao-chat_0.indexeddb.leveldb',
  'chrome_doubao-launcher_0.indexeddb.leveldb',
]

/** Enumerate unique candidate Doubao user-data profile directories on disk. */
export function defaultProfileDirs(): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()
  const add = (dir: string | undefined): void => {
    if (dir === undefined || dir === '') return
    const key = dir.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    dirs.push(dir)
  }
  for (const profile of listDoubaoProfiles()) add(profile.dir)
  return dirs
}

export interface ModelDiscoveryDeps {
  /** Bound AccountSession used for online `brief_list` requests (respects RiskCircuit, timeout, 710012001). */
  session?: AccountSession
  /** Candidate Doubao user-data profile directories to scan on disk (defaults to `defaultProfileDirs`). */
  listProfileDirs?: () => string[]
  /** Optional HTTP fetcher override returning the parsed JSON body of `brief_list` (for tests). */
  fetchBriefList?: () => Promise<unknown | undefined>
  /** Optional image-gen display label override (defaults to `DOUBAO_IMAGE_MODEL_NAME`). */
  imageModelName?: string
  /** Optional timeout (ms) for online `brief_list` requests (default 15_000). */
  httpTimeoutMs?: number
}

export interface ModelDiscoveryService {
  list: (now?: number) => DoubaoModelInfo[]
  refresh: (options?: { force?: boolean; now?: number }) => Promise<DoubaoModelInfo[]>
  resolveRequest: (input: ResolveRequestInput, now?: number) => ResolvedModelRequest
  catalogEntries: (savedEnabledIds?: readonly string[], now?: number) => DoubaoCatalogEntry[]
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

async function fetchBriefListViaSession(
  session: AccountSession,
  timeoutMs: number,
): Promise<unknown | undefined> {
  if (session.isRiskCircuitOpen()) return undefined
  const credentials = session.getCredentials()
  if (!credentials.ok) return undefined

  const res = await session.requestApi<unknown>({
    endpoint: ACTION_BAR_BRIEF_LIST_ENDPOINT,
    method: 'POST',
    body: { language_code: 'zh', bot_id: DEFAULT_BOT_ID },
    timeoutMs,
    respectRiskCircuit: true,
    invalidateOnAuthFailure: false,
  })
  if (res.riskTriggered || res.sessionDead || !res.ok || res.payload === undefined) {
    return undefined
  }
  return res.payload
}

/** Create an isolated, injectable model discovery instance backed by `ModelRegistry`. */
export function createModelDiscovery(deps: ModelDiscoveryDeps = {}): ModelDiscoveryService {
  const imageModelName = deps.imageModelName ?? DOUBAO_IMAGE_MODEL_NAME
  const listProfileDirs = deps.listProfileDirs ?? defaultProfileDirs
  const httpTimeoutMs = deps.httpTimeoutMs ?? BRIEF_LIST_TIMEOUT_MS
  const registry = new ModelRegistry({ imageModelName })

  const fetchOnline = deps.fetchBriefList
    ?? (deps.session !== undefined
      ? () => fetchBriefListViaSession(deps.session!, httpTimeoutMs)
      : undefined)

  let memo: { at: number; models: DoubaoModelInfo[] } | undefined
  let httpEntries: DiscoveredEntry[] | undefined
  let httpFetchedAt = 0
  let inFlightRefresh: Promise<DoubaoModelInfo[]> | undefined

  const discoveryCacheDirs = (profileDirs: readonly string[]): string[] => {
    const dirs: string[] = []
    const seen = new Set<string>()
    for (const userData of profileDirs) {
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

  const readPreferencesEntries = (profileDirs: readonly string[]): DiscoveredEntry[] => {
    for (const dir of profileDirs) {
      const entries = readPreferencesFromDir(dir)
      if (entries.length > 0) return entries
    }
    return []
  }

  const discoverAllCachedModels = (): DiscoveredEntry[] => {
    const profileDirs = listProfileDirs()
    const merged = new Map<string, DiscoveredEntry>()
    for (const entry of httpEntries ?? []) {
      if (!merged.has(entry.key)) merged.set(entry.key, entry)
    }
    for (const entry of readPreferencesEntries(profileDirs)) {
      if (!merged.has(entry.key)) merged.set(entry.key, entry)
    }
    for (const dir of discoveryCacheDirs(profileDirs)) {
      for (const [key, entry] of scanLevelDbDir(dir)) {
        if (!merged.has(key)) merged.set(key, entry)
      }
    }
    return [...merged.values()]
  }

  const list = (now = Date.now()): DoubaoModelInfo[] => {
    if (memo !== undefined && now - memo.at < DISCOVERY_TTL_MS) return memo.models
    const all = discoverAllCachedModels()
    const models = all.length > 0 ? registry.updateDiscovered(all) : (registry.reset(), registry.staticModels())
    memo = { at: now, models }
    return models
  }

  const refresh = async (
    options: { force?: boolean; now?: number } = {},
  ): Promise<DoubaoModelInfo[]> => {
    const now = options.now ?? Date.now()
    if (!options.force && httpEntries !== undefined && now - httpFetchedAt < DISCOVERY_TTL_MS) {
      return list(now)
    }
    if (!options.force && inFlightRefresh !== undefined) {
      return inFlightRefresh
    }
    if (options.force) {
      memo = undefined
    }
    const run = (async (): Promise<DoubaoModelInfo[]> => {
      if (fetchOnline !== undefined) {
        try {
          const payload = await fetchOnline()
          if (payload !== undefined) {
            const parsed = parseBriefListResponse(payload)
            if (parsed.length > 0) {
              httpEntries = parsed
              httpFetchedAt = options.now ?? Date.now()
              memo = undefined
            }
          }
        } catch {
          // Offline / auth / risk-circuit failures degrade gracefully to local caches or static list.
        }
      }
      return list(options.now ?? Date.now())
    })()
    if (!options.force) inFlightRefresh = run
    try {
      return await run
    } finally {
      if (inFlightRefresh === run) inFlightRefresh = undefined
    }
  }

  const resolveRequest = (input: ResolveRequestInput, now?: number): ResolvedModelRequest =>
    resolveModelRequest(input, list(now))

  const catalogEntries = (savedEnabledIds?: readonly string[], now?: number): DoubaoCatalogEntry[] =>
    doubaoCatalogEntries(list(now), savedEnabledIds)

  return {
    list,
    refresh,
    resolveRequest,
    catalogEntries,
  }
}
