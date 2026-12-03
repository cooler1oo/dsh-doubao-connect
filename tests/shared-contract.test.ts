import { describe, expect, it } from 'vitest'
import {
  DEFAULT_DOUBAO_SETTINGS,
  DEFAULT_PROFILE_DIR,
  DEFAULT_TOOL_EMULATION,
  DOUBAO_AUTH_PATH,
  DOUBAO_CATALOG_PATH,
  DOUBAO_ENABLED_MODELS_FIELD,
  DOUBAO_PROFILE_DIR_FIELD,
  DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_STATS_PATH,
  DOUBAO_TOOL_EMULATION_FIELD,
  DOUBAO_WRITE_HEADER,
  clampPercent,
  classifyQuotaView,
  enabledModelIdsOf,
  formatCompactTokens,
  formatCountdown,
  profileDirOf,
  toolEmulationOf,
} from '../src/shared/index.ts'
import {
  DOUBAO_AUTH_PATH as CLIENT_AUTH_PATH,
  DOUBAO_CATALOG_PATH as CLIENT_CATALOG_PATH,
  DOUBAO_QUOTA_PATH as CLIENT_QUOTA_PATH,
  DOUBAO_SAVE_PATH as CLIENT_SAVE_PATH,
  DOUBAO_STATS_PATH as CLIENT_STATS_PATH,
  enabledModelIdsOf as clientEnabledModelIdsOf,
  toolEmulationOf as clientToolEmulationOf,
} from '../src/client/contract.ts'
import {
  ENABLED_MODEL_IDS_FIELD,
  PROFILE_DIR_FIELD,
  TOOL_EMULATION_FIELD,
  enabledIdsOf as configEnabledIdsOf,
  toolEmulationOf as configToolEmulationOf,
} from '../src/app/status/index.ts'
import {
  DOUBAO_AUTH_PATH as STATUS_AUTH_PATH,
  DOUBAO_CATALOG_PATH as STATUS_CATALOG_PATH,
  DOUBAO_QUOTA_PATH as STATUS_QUOTA_PATH,
  DOUBAO_SAVE_PATH as STATUS_SAVE_PATH,
  DOUBAO_STATS_PATH as STATUS_STATS_PATH,
  WRITE_HEADER,
} from '../src/app/status/index.ts'

describe('src/shared contract defaults and parity', () => {
  it('unifies toolEmulation default to true across shared, client, and backend config', () => {
    expect(DEFAULT_TOOL_EMULATION).toBe(true)
    expect(DEFAULT_DOUBAO_SETTINGS.toolEmulation).toBe(true)

    for (const reader of [toolEmulationOf, clientToolEmulationOf, configToolEmulationOf]) {
      expect(reader(undefined)).toBe(true)
      expect(reader({})).toBe(true)
      expect(reader({ toolEmulation: undefined })).toBe(true)
      expect(reader({ toolEmulation: true })).toBe(true)
      expect(reader({ toolEmulation: false })).toBe(false)
    }
  })

  it('strictly distinguishes undefined (unconfigured) from [] (explicitly empty) for enabledModelIds', () => {
    expect(DEFAULT_DOUBAO_SETTINGS.enabledModelIds).toBeUndefined()

    for (const reader of [enabledModelIdsOf, clientEnabledModelIdsOf, configEnabledIdsOf]) {
      expect(reader(undefined)).toBeUndefined()
      expect(reader({})).toBeUndefined()
      expect(reader({ enabledModelIds: undefined })).toBeUndefined()
      expect(reader({ enabledModelIds: null })).toBeUndefined()
      expect(reader({ enabledModelIds: [] })).toEqual([])
      expect(reader({ enabledModelIds: ['0', 42, '3', null] })).toEqual(['0', '3'])
    }
  })

  it('exposes consistent route paths, field names, and profileDir defaults', () => {
    expect(DEFAULT_PROFILE_DIR).toBe('')
    expect(DEFAULT_DOUBAO_SETTINGS.profileDir).toBe('')
    expect(profileDirOf(undefined)).toBeUndefined()
    expect(profileDirOf({ profileDir: '   ' })).toBeUndefined()
    expect(profileDirOf({ profileDir: 'C:\\Doubao\\User Data' })).toBe('C:\\Doubao\\User Data')

    expect(DOUBAO_ENABLED_MODELS_FIELD).toBe(ENABLED_MODEL_IDS_FIELD)
    expect(DOUBAO_TOOL_EMULATION_FIELD).toBe(TOOL_EMULATION_FIELD)
    expect(DOUBAO_PROFILE_DIR_FIELD).toBe(PROFILE_DIR_FIELD)

    expect(DOUBAO_QUOTA_PATH).toBe('/plugins/dsh-doubao-connect/quota')
    expect(DOUBAO_CATALOG_PATH).toBe('/plugins/dsh-doubao-connect/catalog')
    expect(DOUBAO_SAVE_PATH).toBe('/plugins/dsh-doubao-connect/__save')
    expect(DOUBAO_AUTH_PATH).toBe('/plugins/dsh-doubao-connect/auth')
    expect(DOUBAO_STATS_PATH).toBe('/plugins/dsh-doubao-connect/stats')
    expect(DOUBAO_WRITE_HEADER).toBe('x-dsh-doubao-write')

    expect(CLIENT_QUOTA_PATH).toBe(DOUBAO_QUOTA_PATH)
    expect(CLIENT_CATALOG_PATH).toBe(DOUBAO_CATALOG_PATH)
    expect(CLIENT_SAVE_PATH).toBe(DOUBAO_SAVE_PATH)
    expect(CLIENT_AUTH_PATH).toBe(DOUBAO_AUTH_PATH)
    expect(CLIENT_STATS_PATH).toBe(DOUBAO_STATS_PATH)

    expect(STATUS_QUOTA_PATH).toBe(DOUBAO_QUOTA_PATH)
    expect(STATUS_CATALOG_PATH).toBe(DOUBAO_CATALOG_PATH)
    expect(STATUS_SAVE_PATH).toBe(DOUBAO_SAVE_PATH)
    expect(STATUS_AUTH_PATH).toBe(DOUBAO_AUTH_PATH)
    expect(STATUS_STATS_PATH).toBe(DOUBAO_STATS_PATH)
    expect(WRITE_HEADER).toBe(DOUBAO_WRITE_HEADER)
  })

  it('provides pure view helpers without Node dependencies', () => {
    expect(classifyQuotaView(undefined, { loading: true })).toBe('loading')
    expect(classifyQuotaView(undefined, { auth: { ok: true, signedIn: false, expiresAt: null, daysLeft: null, detail: null } })).toBe('signed_out')
    expect(classifyQuotaView({
      ok: false,
      profile: '',
      plan: null,
      exhausted: false,
      windows: { package: null, fiveHour: null, weekly: null, incentive: [] },
      available: null,
      fetchedAt: 1,
      error: '710022004 slider required',
    })).toBe('risk_challenge')

    expect(clampPercent(-5)).toBe(0)
    expect(clampPercent(120)).toBe(100)
    expect(clampPercent(Number.NaN)).toBe(0)
    expect(formatCountdown(90_000)).toBe('1m')
    expect(formatCountdown(0)).toBe('—')
    expect(formatCompactTokens(15_500)).toBe('15.5k')
    expect(formatCompactTokens(1_250_000)).toBe('1.25M')
  })
})
