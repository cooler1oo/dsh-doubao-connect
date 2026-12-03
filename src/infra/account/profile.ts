/**
 * Doubao desktop Chromium profile locator.
 *
 * Strategies (cheapest first):
 *   0. manual override via `setProfileOverride`
 *   1. `DSH_DOUBAO_CONNECT_PROFILE` environment variable
 *   2. AppData default candidates
 *   3. running `Doubao.exe` process command line (via System32 PowerShell only)
 *   4. bounded depth-4 drive scan
 *
 * @module dsh-doubao-connect/infra/account/profile
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { dpapiChildEnv, resolveSystemPowershellPath } from './dpapi.ts'

export type ProfileSource = 'manual' | 'env' | 'process' | 'appdata' | 'scan'

export interface DoubaoProfileLocation {
  /** Absolute path of the `User Data` directory (the one containing `Default`). */
  dir: string
  source: ProfileSource
}

export interface ProfileProbeDeps {
  env?: NodeJS.ProcessEnv
  platform?: string
  processCommandLines?: () => string[]
  appDataBases?: string[]
  scanRoots?: string[]
  scanBudgetMs?: number
  now?: () => number
  manual?: string
}

export const PROFILE_ENV = 'DSH_DOUBAO_CONNECT_PROFILE'

let manualOverride: string | undefined

export function setProfileOverride(raw: string | undefined): void {
  if (raw === undefined) {
    manualOverride = undefined
    return
  }
  manualOverride = resolveUserProvided(raw)
}

export function currentProfileOverride(): string | undefined {
  return manualOverride
}

/** A directory is a profile only if the cookie jar is really there. */
export function looksLikeProfile(dir: string): boolean {
  return existsSync(join(dir, 'Default', 'Network', 'Cookies'))
}

/**
 * Resolve one user-supplied path (either `User Data` itself or its parent).
 */
export function resolveUserProvided(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^"|"$/g, '')
  if (trimmed === '') return undefined
  if (looksLikeProfile(trimmed)) return trimmed
  const nested = join(trimmed, 'User Data')
  if (looksLikeProfile(nested)) return nested
  return undefined
}

/** Pull `--user-data-dir=` out of one command line. */
export function extractUserDataDir(commandLine: string): string | undefined {
  const key = '--user-data-dir='
  const at = commandLine.indexOf(key)
  if (at < 0) return undefined
  const start = at + key.length
  let value: string
  if (commandLine[start] === '"') {
    const end = commandLine.indexOf('"', start + 1)
    if (end < 0) return undefined
    value = commandLine.slice(start + 1, end)
  } else if (commandLine[at - 1] === '"') {
    const end = commandLine.indexOf('"', start)
    if (end < 0) return undefined
    value = commandLine.slice(start, end)
  } else {
    const end = commandLine.indexOf(' ', start)
    value = end < 0 ? commandLine.slice(start) : commandLine.slice(start, end)
  }
  const cleaned = value.trim()
  return cleaned === '' ? undefined : cleaned
}

function probeProcessCommandLines(): string[] {
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name='Doubao.exe'\" | ForEach-Object { $_.CommandLine }"
  try {
    const result = spawnSync(
      resolveSystemPowershellPath(),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 8000, windowsHide: true, env: dpapiChildEnv() },
    )
    if (result.status !== 0 || typeof result.stdout !== 'string') return []
    return result.stdout.split(/\r?\n/).filter((line) => line.trim() !== '')
  } catch {
    return []
  }
}

function defaultAppDataBases(env: NodeJS.ProcessEnv): string[] {
  const bases = [env.LOCALAPPDATA, env.APPDATA].filter(
    (entry): entry is string => typeof entry === 'string' && entry !== '',
  )
  const candidates = bases.map((base) => join(base, 'Doubao', 'User Data'))
  const usersRoot = 'C:\\Users'
  if (existsSync(usersRoot)) {
    try {
      for (const user of readdirSync(usersRoot)) {
        candidates.push(join(usersRoot, user, 'AppData', 'Local', 'Doubao', 'User Data'))
      }
    } catch {
      /* unreadable C:\Users */
    }
  }
  return candidates
}

const SCAN_SKIP = new Set([
  'windows',
  'windows.old',
  '$recycle.bin',
  'system volume information',
  'node_modules',
  '.git',
  'programdata',
  'recovery',
  'perflogs',
  'msocache',
])

function defaultScanRoots(): string[] {
  const roots: string[] = []
  for (let code = 65; code <= 90; code += 1) {
    const root = `${String.fromCharCode(code)}:\\`
    if (existsSync(root)) roots.push(root)
  }
  return roots
}

function scanForProfiles(
  roots: string[],
  budgetMs: number,
  now: () => number,
): DoubaoProfileLocation[] {
  const deadline = now() + budgetMs
  const found: DoubaoProfileLocation[] = []
  const seen = new Set<string>()
  const queue: Array<{ dir: string; depth: number }> = roots.map((root) => ({ dir: root, depth: 0 }))
  while (queue.length > 0) {
    if (now() > deadline) break
    const item = queue.shift()
    if (item === undefined) break
    let entries
    try {
      entries = readdirSync(item.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const name = entry.name.toLowerCase()
      if (SCAN_SKIP.has(name)) continue
      const child = join(item.dir, entry.name)
      const key = child.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      if (looksLikeProfile(child)) {
        found.push({ dir: child, source: 'scan' })
        continue
      }
      if (item.depth + 1 < 4) queue.push({ dir: child, depth: item.depth + 1 })
    }
  }
  return found
}

export function listDoubaoProfiles(deps: ProfileProbeDeps = {}): DoubaoProfileLocation[] {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return []
  const env = deps.env ?? process.env
  const now = deps.now ?? Date.now
  const out: DoubaoProfileLocation[] = []
  const seen = new Set<string>()
  const push = (dir: string | undefined, source: ProfileSource): void => {
    if (dir === undefined) return
    const key = dir.toLowerCase().replace(/[\\/]+$/, '')
    if (seen.has(key)) return
    seen.add(key)
    out.push({ dir, source })
  }

  const manual = deps.manual ?? manualOverride
  if (manual !== undefined) push(resolveUserProvided(manual), 'manual')

  const override = env[PROFILE_ENV]
  if (typeof override === 'string') push(resolveUserProvided(override), 'env')

  for (const base of deps.appDataBases ?? defaultAppDataBases(env)) {
    if (looksLikeProfile(base)) push(base, 'appdata')
  }

  const lines = deps.processCommandLines ? deps.processCommandLines() : probeProcessCommandLines()
  for (const line of lines) {
    const dir = extractUserDataDir(line)
    if (dir !== undefined && looksLikeProfile(dir)) push(dir, 'process')
  }

  if (out.length === 0) {
    const roots = deps.scanRoots ?? defaultScanRoots()
    for (const hit of scanForProfiles(roots, deps.scanBudgetMs ?? 1500, now)) {
      push(hit.dir, hit.source)
    }
  }

  return out
}

export function findDoubaoUserDataDir(deps: ProfileProbeDeps = {}): string | undefined {
  return listDoubaoProfiles(deps)[0]?.dir
}

export function describeProfileLocation(deps: ProfileProbeDeps = {}): string {
  const profile = listDoubaoProfiles(deps)[0]
  return profile === undefined ? '<not found>' : `${profile.dir} (via ${profile.source})`
}
