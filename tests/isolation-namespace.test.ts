/**
 * Namespace isolation: every plugin-owned identifier must live under the
 * dsh-doubao-connect namespace, while Doubao protocol fields stay untouched.
 *
 * These invariants keep this hard fork from colliding with the baseline
 * dsh-doubao-connect plugin in the same Harness profile.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DOUBAO_PROVIDER, DOUBAO_PROVIDER_DISPLAY_NAME } from '../src/doubao-catalog.ts'
import { DOUBAO_SETTINGS_NS, PLUGIN_ID, name } from '../src/index.ts'
import {
  DOUBAO_AUTH_PATH,
  DOUBAO_CATALOG_PATH,
  DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_STATS_PATH,
} from '../src/doubao-status.ts'
import { settingsFilePath } from '../src/doubao-store.ts'
import { PROFILE_ENV } from '../src/doubao-profile.ts'

const repo = new URL('../', import.meta.url)

function source(relative: string): string {
  return readFileSync(new URL(relative, repo), 'utf8')
}

describe('dsh-doubao-connect isolation namespace', () => {
  it('writes relay debug logs under the new namespace', () => {
    const relay = source('src/doubao-browser-relay.ts')
    expect(relay).toContain('DSH_DOUBAO_CONNECT_RELAY_DEBUG')
    expect(relay).toContain("'.dsh', 'dsh-doubao-connect-relay-debug.log'")
    expect(relay).not.toContain("'doubao-relay-debug.log'")
    // Protocol fields and client data paths must stay exactly as they were.
    const requestBody = source('src/domain/wire/request-body.ts')
    for (const field of ['need_deep_think', 'model_item_key', 'reasoning_effort', 'mode_id']) {
      expect(requestBody).toContain(field)
    }
    expect(source('src/infra/discovery/model-discovery.ts')).toContain('Default/Preferences')
    expect(source('src/doubao-profile.ts')).toContain("'Default', 'Network', 'Cookies'")
    expect(source('src/app/shim/loopback-shim.ts')).toContain('/v1/chat/completions')
  })

  it('uses the new id for the package, Cordis entry, and provider', () => {
    const pkg = JSON.parse(source('package.json'))
    expect(pkg.name).toBe('dsh-doubao-connect')
    expect(Object.keys(pkg.bin).sort()).toEqual([
      'dsh-doubao-connect',
      'dsh-doubao-connect-doctor',
      'dsh-doubao-connect-probe',
    ])
    expect(PLUGIN_ID).toBe('dsh-doubao-connect')
    expect(name).toBe(PLUGIN_ID)
    expect(DOUBAO_PROVIDER).toBe('dsh-doubao-connect')
    expect(DOUBAO_PROVIDER_DISPLAY_NAME).toBe('豆包（Doubao Connect）')
    expect(DOUBAO_SETTINGS_NS).toBe('llm:dsh-doubao-connect')
  })

  it('serves read-only routes under the new plugin prefix', () => {
    for (const route of [DOUBAO_QUOTA_PATH, DOUBAO_CATALOG_PATH, DOUBAO_SAVE_PATH, DOUBAO_AUTH_PATH, DOUBAO_STATS_PATH]) {
      expect(route).toMatch(/^\/plugins\/dsh-doubao-connect\//)
    }
  })

  it('stores durable state under new namespace paths', () => {
    expect(settingsFilePath()).toBe(join(homedir(), '.dsh', 'dsh-doubao-connect.settings.json'))
    expect(PROFILE_ENV).toBe('DSH_DOUBAO_CONNECT_PROFILE')
    const auth = source('src/doubao-auth.ts')
    expect(auth).toContain('dsh-doubao-connect-credentials-browser.dpapi')
    const riskCircuit = source('src/infra/account/risk-circuit.ts')
    expect(riskCircuit).toContain('dsh-doubao-connect-risk-circuit')
    expect(riskCircuit).toContain('DSH_DOUBAO_CONNECT_RISK_STATE_PATH')
  })

  it('keeps Doubao protocol fields and upstream endpoint unchanged', () => {
    const requestBody = source('src/domain/wire/request-body.ts')
    for (const field of ['need_deep_think', 'model_item_key', 'reasoning_effort', 'mode_id']) {
      expect(requestBody).toContain(field)
    }
    expect(source('src/domain/wire/types.ts')).toContain('https://www.doubao.com/chat/completion')
    expect(source('src/app/shim/loopback-shim.ts')).toContain('/v1/chat/completions')
    expect(source('src/infra/discovery/model-discovery.ts')).toContain('Default/Preferences')
  })
})
