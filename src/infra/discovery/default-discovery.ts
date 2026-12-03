/**
 * Default model-discovery singleton wired to `src/infra/account/`.
 *
 * @module dsh-doubao-connect/infra/discovery/default
 */
import {
  ACTION_BAR_BRIEF_LIST_ENDPOINT,
  DEFAULT_BOT_ID,
} from '../../domain/wire/index.ts'
import type { DiscoveredEntry, DoubaoModelInfo } from '../../domain/catalog/index.ts'
import {
  buildApiHeaders,
  buildApiQueryUrl,
  findDoubaoUserDataDir,
  listDoubaoProfiles,
  loadDoubaoCredentials,
  readAccountFingerprint,
} from '../account/index.ts'
import { createModelDiscovery } from './model-discovery.ts'

function candidateProfileDirs(): string[] {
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
  if (dirs.length === 0) add(findDoubaoUserDataDir())
  return dirs
}

async function fetchBriefListHttp(): Promise<unknown | undefined> {
  const credentials = loadDoubaoCredentials()
  if (!credentials.ok) return undefined
  const fp = readAccountFingerprint()
  const response = await fetch(
    buildApiQueryUrl(ACTION_BAR_BRIEF_LIST_ENDPOINT, fp, credentials.pairs.get('msToken')),
    {
      method: 'POST',
      headers: buildApiHeaders({
        fingerprint: fp,
        cookieHeader: credentials.header,
        extra: { 'content-type': 'application/json' },
      }),
      body: JSON.stringify({ language_code: 'zh', bot_id: DEFAULT_BOT_ID }),
    },
  )
  if (!response.ok) return undefined
  return response.json() as Promise<unknown>
}

const defaultDiscovery = createModelDiscovery({
  listProfileDirs: candidateProfileDirs,
  fetchBriefList: fetchBriefListHttp,
})

export const defaultModelRegistry = defaultDiscovery.registry

export function discoveryCacheDirs(): string[] {
  return defaultDiscovery.discoveryCacheDirs()
}

export function readPreferencesEntries(): DiscoveredEntry[] {
  return defaultDiscovery.readPreferencesEntries()
}

export function discoverAllCachedModels(): DiscoveredEntry[] {
  return defaultDiscovery.discoverAllCachedModels()
}

export function discoverModels(now = Date.now()): DoubaoModelInfo[] | undefined {
  return defaultDiscovery.discoverModels(now)
}

export function staticModels(): DoubaoModelInfo[] {
  return defaultDiscovery.staticModels()
}

export function liveModels(now = Date.now()): DoubaoModelInfo[] {
  return defaultDiscovery.liveModels(now)
}

export async function refreshDiscovery(
  options: { force?: boolean; now?: number } = {},
): Promise<DoubaoModelInfo[]> {
  return defaultDiscovery.refreshDiscovery(options)
}

export function invalidateDiscovery(): void {
  defaultDiscovery.invalidate()
}
