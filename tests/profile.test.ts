/**
 * Tests for Doubao profile discovery.
 *
 * The bug these lock down: the locator used to hardcode
 * `%LOCALAPPDATA%\Doubao\User Data`, so anyone running the app from another
 * drive — or who moved `User Data` there, which the installer offers — got
 * "Doubao user profile not found" on a perfectly working install.
 *
 * Additionally (#42): when a cheap strategy (manual, env, or AppData) already
 * hits a valid profile, the synchronous PowerShell process probe MUST NOT run,
 * and probe results are cached with TTL + explicit/override invalidation.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  describeProfileLocation,
  extractUserDataDir,
  findDoubaoUserDataDir,
  listDoubaoProfiles,
  PROFILE_CACHE_TTL_MS,
  PROFILE_ENV,
  resetProfileProbeCache,
  setProfileOverride,
} from '../src/infra/account/index.ts'

let root: string

/** Build a fake profile directory that `looksLikeProfile` accepts. */
function makeProfile(parent: string, name = 'User Data'): string {
  const dir = join(parent, name)
  mkdirSync(join(dir, 'Default', 'Network'), { recursive: true })
  writeFileSync(join(dir, 'Default', 'Network', 'Cookies'), 'sqlite-placeholder', 'utf8')
  writeFileSync(join(dir, 'Local State'), '{}', 'utf8')
  return dir
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'doubao-profile-'))
  resetProfileProbeCache()
})

afterEach(() => {
  setProfileOverride(undefined)
  resetProfileProbeCache()
  rmSync(root, { recursive: true, force: true })
})

describe('extractUserDataDir', () => {
  it('reads an unquoted value up to the next space', () => {
    expect(extractUserDataDir('Doubao.exe --user-data-dir=D:\\Data\\User Data /prefetch:4')).toBe(
      'D:\\Data\\User',
    )
  })

  it('reads a value quoted on its own', () => {
    expect(extractUserDataDir('Doubao.exe --user-data-dir="D:\\My Data\\User Data"')).toBe(
      'D:\\My Data\\User Data',
    )
  })

  it('reads a whole argument quoted, which is how Doubao actually emits it', () => {
    const line =
      'E:\\Doubao\\app\\Doubao.exe --type=crashpad-handler "--user-data-dir=C:\\Users\\u\\AppData\\Local\\Doubao\\User Data" /prefetch:4'
    expect(extractUserDataDir(line)).toBe('C:\\Users\\u\\AppData\\Local\\Doubao\\User Data')
  })

  it('returns undefined when the flag is absent', () => {
    expect(extractUserDataDir('Doubao.exe --type=gpu-process /prefetch:2')).toBeUndefined()
  })

  it('treats an empty value as absent rather than as the current directory', () => {
    expect(extractUserDataDir('Doubao.exe --user-data-dir= --flag')).toBeUndefined()
    expect(extractUserDataDir('Doubao.exe --user-data-dir=""')).toBeUndefined()
  })
})

describe('listDoubaoProfiles ordering', () => {
  it('honours the environment override above everything else without calling processCommandLines', () => {
    const chosen = makeProfile(join(root, 'elsewhere'))
    const processSpy = vi.fn(() => [])
    const profiles = listDoubaoProfiles({
      env: { [PROFILE_ENV]: chosen },
      appDataBases: [],
      processCommandLines: processSpy,
      scanRoots: [],
      platform: 'win32',
    })
    expect(profiles).toHaveLength(1)
    expect(profiles[0]).toEqual({ dir: chosen, source: 'env' })
    expect(processSpy).not.toHaveBeenCalled()
  })

  it('accepts the parent directory in the override, since that is the natural reading', () => {
    const chosen = makeProfile(join(root, 'pkg'))
    const profiles = listDoubaoProfiles({
      env: { [PROFILE_ENV]: join(root, 'pkg') },
      appDataBases: [],
      processCommandLines: () => [],
      scanRoots: [],
      platform: 'win32',
    })
    expect(profiles[0]?.dir).toBe(chosen)
  })

  it('ignores an override that points nowhere useful instead of failing outright', () => {
    const fallback = makeProfile(join(root, 'appdata'))
    const profiles = listDoubaoProfiles({
      env: { [PROFILE_ENV]: join(root, 'does-not-exist') },
      appDataBases: [fallback],
      processCommandLines: () => [],
      scanRoots: [],
      platform: 'win32',
    })
    expect(profiles).toEqual([{ dir: fallback, source: 'appdata' }])
  })

  it('picks up the running client when AppData has nothing', () => {
    const live = makeProfile(join(root, 'd-drive'))
    const profiles = listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: () => [`Doubao.exe "--user-data-dir=${live}"`],
      scanRoots: [],
      platform: 'win32',
    })
    expect(profiles).toEqual([{ dir: live, source: 'process' }])
  })

  it('does not trust a --user-data-dir whose Cookies file is missing', () => {
    const empty = join(root, 'empty')
    mkdirSync(join(empty, 'Default'), { recursive: true })
    const profiles = listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: () => [`Doubao.exe "--user-data-dir=${empty}"`],
      scanRoots: [],
      platform: 'win32',
    })
    expect(profiles).toEqual([])
  })

  it('skips synchronous PowerShell process probe when AppData already hits a valid profile', () => {
    const appdata = makeProfile(join(root, 'appdata'))
    const live = makeProfile(join(root, 'd-drive'))
    const processSpy = vi.fn(() => [`Doubao.exe "--user-data-dir=${live}"`])
    const profiles = listDoubaoProfiles({
      env: {},
      appDataBases: [appdata],
      processCommandLines: processSpy,
      scanRoots: [],
      platform: 'win32',
    })
    expect(profiles).toEqual([{ dir: appdata, source: 'appdata' }])
    expect(processSpy).not.toHaveBeenCalled()
  })

  it('deduplicates case-insensitively across env and AppData (works on both Linux and Windows)', () => {
    const live = makeProfile(join(root, 'shared'))
    const expectedCookie = join(live, 'Default', 'Network', 'Cookies').toLowerCase()
    const caseInsensitiveExists = (p: string): boolean =>
      existsSync(p) || p.toLowerCase() === expectedCookie
    const processSpy = vi.fn(() => [`Doubao.exe "--user-data-dir=${live}"`])
    const profiles = listDoubaoProfiles({
      env: { [PROFILE_ENV]: live.toUpperCase() },
      appDataBases: [live],
      processCommandLines: processSpy,
      scanRoots: [],
      platform: 'win32',
      exists: caseInsensitiveExists,
    })
    expect(profiles).toHaveLength(1)
    expect(profiles[0]?.source).toBe('env')
    expect(processSpy).not.toHaveBeenCalled()
  })

  it('returns nothing on a non-Windows platform even with a valid override', () => {
    const chosen = makeProfile(join(root, 'unused'))
    expect(
      listDoubaoProfiles({ env: { [PROFILE_ENV]: chosen }, platform: 'linux' }),
    ).toEqual([])
  })
})

describe('scan fallback', () => {
  it('finds a profile nested a few levels down when every other strategy missed', () => {
    const deep = makeProfile(join(root, 'Apps', 'Tools', 'Doubao'))
    const profiles = listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: () => [],
      scanRoots: [root],
      platform: 'win32',
    })
    expect(profiles).toEqual([{ dir: deep, source: 'scan' }])
  })

  it('skips the directories that never hold a profile and are expensive to walk', () => {
    const skipped = makeProfile(join(root, 'node_modules', 'pkg'))
    const profiles = listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: () => [],
      scanRoots: [root],
      platform: 'win32',
    })
    expect(profiles.map((entry) => entry.dir)).not.toContain(skipped)
  })

  it('stops once the time budget is gone instead of walking a whole drive', () => {
    makeProfile(join(root, 'a'))
    mkdirSync(join(root, 'b', 'c', 'd'), { recursive: true })
    // First call establishes the deadline; every later call reports that the
    // budget is already spent, which is what a slow drive looks like.
    let calls = 0
    const profiles = listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: () => [],
      scanRoots: [root],
      scanBudgetMs: 1500,
      now: () => (calls++ === 0 ? 0 : 10_000),
      platform: 'win32',
    })
    expect(profiles).toEqual([])
  })

  it('is not consulted at all when a cheaper strategy already answered', () => {
    const cheap = makeProfile(join(root, 'appdata'))
    let scanned = false
    const profiles = listDoubaoProfiles({
      env: {},
      appDataBases: [cheap],
      processCommandLines: () => [],
      get scanRoots() {
        scanned = true
        return []
      },
      platform: 'win32',
    })
    expect(profiles).toHaveLength(1)
    expect(scanned).toBe(false)
  })
})

describe('findDoubaoUserDataDir / describeProfileLocation', () => {
  it('returns the highest-priority directory', () => {
    const chosen = makeProfile(join(root, 'chosen'))
    expect(
      findDoubaoUserDataDir({
        env: { [PROFILE_ENV]: chosen },
        appDataBases: [],
        processCommandLines: () => [],
        scanRoots: [],
        platform: 'win32',
      }),
    ).toBe(chosen)
  })

  it('reports the source so a failing install is diagnosable', () => {
    const chosen = makeProfile(join(root, 'chosen'))
    expect(
      describeProfileLocation({
        env: { [PROFILE_ENV]: chosen },
        appDataBases: [],
        processCommandLines: () => [],
        scanRoots: [],
        platform: 'win32',
      }),
    ).toBe(`${chosen} (via env)`)
  })

  it('says <not found> rather than throwing when nothing matches', () => {
    expect(
      describeProfileLocation({
        env: {},
        appDataBases: [],
        processCommandLines: () => [],
        scanRoots: [],
        platform: 'win32',
      }),
    ).toBe('<not found>')
  })
})

describe('manual override', () => {
  it('wins over every automatic strategy without invoking processCommandLines', () => {
    const manual = makeProfile(root, 'Chosen')
    const appdata = makeProfile(join(root, 'appdata'), 'User Data')
    const processSpy = vi.fn(() => [])
    const profiles = listDoubaoProfiles({
      manual,
      appDataBases: [join(root, 'appdata', 'User Data')],
      processCommandLines: processSpy,
      platform: 'win32',
    })
    expect(profiles[0]).toEqual({ dir: manual, source: 'manual' })
    expect(profiles.some((entry) => entry.dir === appdata)).toBe(true)
    expect(processSpy).not.toHaveBeenCalled()
  })

  it('is ignored when the folder holds no Doubao data', () => {
    const empty = join(root, 'empty')
    mkdirSync(empty, { recursive: true })
    const appdata = makeProfile(join(root, 'appdata'), 'User Data')
    const profiles = listDoubaoProfiles({
      manual: empty,
      appDataBases: [join(root, 'appdata', 'User Data')],
      processCommandLines: () => [],
      platform: 'win32',
    })
    expect(profiles).toEqual([{ dir: appdata, source: 'appdata' }])
  })

  it('accepts the parent folder and looks one level down', () => {
    const manual = makeProfile(root, 'User Data')
    const profiles = listDoubaoProfiles({
      manual: root,
      appDataBases: [],
      processCommandLines: () => [],
      platform: 'win32',
    })
    expect(profiles[0]).toEqual({ dir: manual, source: 'manual' })
  })

  it('survives a module-level override being set and cleared', () => {
    const manual = makeProfile(root, 'Chosen')
    setProfileOverride(manual)
    try {
      expect(
        listDoubaoProfiles({
          appDataBases: [],
          processCommandLines: () => [],
          platform: 'win32',
        })[0]?.source,
      ).toBe('manual')
      setProfileOverride(undefined)
      expect(
        listDoubaoProfiles({
          appDataBases: [],
          processCommandLines: () => [],
          scanRoots: [],
          platform: 'win32',
        }),
      ).toEqual([])
    } finally {
      setProfileOverride(undefined)
    }
  })

  it('ignores a module-level override pointing at nothing', () => {
    setProfileOverride(join(root, 'missing'))
    try {
      const profiles = listDoubaoProfiles({
        appDataBases: [],
        processCommandLines: () => [],
        scanRoots: [],
        platform: 'win32',
      })
      expect(profiles.some((entry) => entry.source === 'manual')).toBe(false)
    } finally {
      setProfileOverride(undefined)
    }
  })
})

describe('probe caching & invalidation (#42)', () => {
  it('caches probe results within TTL so repeated turns never re-run PowerShell', () => {
    const live = makeProfile(join(root, 'd-drive'))
    const processSpy = vi.fn(() => [`Doubao.exe "--user-data-dir=${live}"`])
    let clock = 1_000

    const first = listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: processSpy,
      scanRoots: [],
      platform: 'win32',
      now: () => clock,
    })
    expect(first).toEqual([{ dir: live, source: 'process' }])
    expect(processSpy).toHaveBeenCalledTimes(1)

    // Within TTL: served from cache without calling processSpy again
    clock += PROFILE_CACHE_TTL_MS - 1
    const second = listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: processSpy,
      scanRoots: [],
      platform: 'win32',
      now: () => clock,
    })
    expect(second).toEqual([{ dir: live, source: 'process' }])
    expect(processSpy).toHaveBeenCalledTimes(1)

    // After TTL expires: re-probes cleanly
    clock += 2
    const third = listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: processSpy,
      scanRoots: [],
      platform: 'win32',
      now: () => clock,
    })
    expect(third).toEqual([{ dir: live, source: 'process' }])
    expect(processSpy).toHaveBeenCalledTimes(2)
  })

  it('invalidates cached results immediately when setProfileOverride changes', () => {
    const live = makeProfile(join(root, 'live'))
    const manual = makeProfile(join(root, 'manual'))
    const processSpy = vi.fn(() => [`Doubao.exe "--user-data-dir=${live}"`])
    const clock = 5_000

    const first = listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: processSpy,
      scanRoots: [],
      platform: 'win32',
      now: () => clock,
    })
    expect(first).toEqual([{ dir: live, source: 'process' }])
    expect(processSpy).toHaveBeenCalledTimes(1)

    setProfileOverride(manual)
    const second = listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: processSpy,
      scanRoots: [],
      platform: 'win32',
      now: () => clock + 10,
    })
    expect(second).toEqual([{ dir: manual, source: 'manual' }])
    expect(processSpy).toHaveBeenCalledTimes(1)
  })

  it('invalidates cached results when resetProfileProbeCache is called', () => {
    const live = makeProfile(join(root, 'live'))
    const processSpy = vi.fn(() => [`Doubao.exe "--user-data-dir=${live}"`])
    const clock = 10_000

    listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: processSpy,
      scanRoots: [],
      platform: 'win32',
      now: () => clock,
    })
    expect(processSpy).toHaveBeenCalledTimes(1)

    resetProfileProbeCache()
    listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: processSpy,
      scanRoots: [],
      platform: 'win32',
      now: () => clock + 10,
    })
    expect(processSpy).toHaveBeenCalledTimes(2)
  })

  it('isolates cache entries across different appDataBases and LOCALAPPDATA values', () => {
    const profileA = makeProfile(join(root, 'a', 'Doubao'))
    const profileB = makeProfile(join(root, 'b', 'Doubao'))
    const clock = 20_000

    const first = listDoubaoProfiles({
      env: {},
      appDataBases: [profileA],
      processCommandLines: () => [],
      scanRoots: [],
      platform: 'win32',
      now: () => clock,
    })
    expect(first).toEqual([{ dir: profileA, source: 'appdata' }])

    const second = listDoubaoProfiles({
      env: {},
      appDataBases: [profileB],
      processCommandLines: () => [],
      scanRoots: [],
      platform: 'win32',
      now: () => clock + 10,
    })
    expect(second).toEqual([{ dir: profileB, source: 'appdata' }])

    const envA = listDoubaoProfiles({
      env: { LOCALAPPDATA: join(root, 'a') },
      processCommandLines: () => [],
      scanRoots: [],
      platform: 'win32',
      now: () => clock + 20,
    })
    expect(envA[0]).toEqual({ dir: profileA, source: 'appdata' })

    const envB = listDoubaoProfiles({
      env: { LOCALAPPDATA: join(root, 'b') },
      processCommandLines: () => [],
      scanRoots: [],
      platform: 'win32',
      now: () => clock + 30,
    })
    expect(envB[0]).toEqual({ dir: profileB, source: 'appdata' })
  })

  it('caches empty probe results within TTL to prevent repeated PowerShell freezes, and refreshes after TTL', () => {
    const live = makeProfile(join(root, 'late-start'))
    let started = false
    const processSpy = vi.fn(() => (started ? [`Doubao.exe "--user-data-dir=${live}"`] : []))
    const clock = 30_000

    const first = listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: processSpy,
      scanRoots: [],
      platform: 'win32',
      now: () => clock,
    })
    expect(first).toEqual([])
    expect(processSpy).toHaveBeenCalledTimes(1)

    started = true
    const withinTtl = listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: processSpy,
      scanRoots: [],
      platform: 'win32',
      now: () => clock + 10,
    })
    expect(withinTtl).toEqual([])
    expect(processSpy).toHaveBeenCalledTimes(1)

    const afterTtl = listDoubaoProfiles({
      env: {},
      appDataBases: [],
      processCommandLines: processSpy,
      scanRoots: [],
      platform: 'win32',
      now: () => clock + PROFILE_CACHE_TTL_MS + 1,
    })
    expect(afterTtl).toEqual([{ dir: live, source: 'process' }])
    expect(processSpy).toHaveBeenCalledTimes(2)
  })
})
