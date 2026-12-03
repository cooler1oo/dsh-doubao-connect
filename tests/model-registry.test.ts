/**
 * Tests for the `ModelRegistry` domain module (`src/domain/catalog/`) and
 * `createModelDiscovery` infrastructure adapter (`src/infra/discovery/`).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DOUBAO_IMAGE_MODEL_ID,
  ModelRegistry,
  resolveReasoningLevel,
  type DiscoveredEntry,
} from '../src/domain/catalog/index.ts'
import {
  createModelDiscovery,
  readImageModelLabel,
} from '../src/infra/discovery/index.ts'

describe('resolveReasoningLevel', () => {
  it('resolves Doubao ids, OpenAI aliases, bare ordinals, and off', () => {
    expect(resolveReasoningLevel('low')).toMatchObject({ id: 'low', level: 3 })
    expect(resolveReasoningLevel('minimal')).toMatchObject({ id: 'low', level: 3 })
    expect(resolveReasoningLevel('mid')).toMatchObject({ id: 'mid', level: 4 })
    expect(resolveReasoningLevel('medium')).toMatchObject({ id: 'mid', level: 4 })
    expect(resolveReasoningLevel('high')).toMatchObject({ id: 'high', level: 5 })
    expect(resolveReasoningLevel('xhigh')).toMatchObject({ id: 'xhigh', level: 6 })
    expect(resolveReasoningLevel('max')).toMatchObject({ id: 'max', level: 7 })
    expect(resolveReasoningLevel('8')).toMatchObject({ id: '8', level: 8, verified: false })
    expect(resolveReasoningLevel('4')).toMatchObject({ id: 'mid', level: 4, verified: true })
    expect(resolveReasoningLevel('off')).toMatchObject({ id: 'off', deepThink: false })
  })

  it('returns undefined for absent or unrecognised spellings', () => {
    expect(resolveReasoningLevel(undefined)).toBeUndefined()
    expect(resolveReasoningLevel(null)).toBeUndefined()
    expect(resolveReasoningLevel('')).toBeUndefined()
    expect(resolveReasoningLevel('   ')).toBeUndefined()
    expect(resolveReasoningLevel('turbo-ultra')).toBeUndefined()
  })
})

describe('ModelRegistry', () => {
  const discovered: DiscoveredEntry[] = [
    { key: '0', name: '豆包 快速', taskOnly: false },
    { key: '4', name: '即将下线', taskOnly: false },
    {
      key: 'person-kimi-k3-261111',
      name: 'Kimi K3',
      taskOnly: true,
      mode: '3',
      rate: { text: '0.65x', kind: 'ratio' },
      reasoningOptions: [{ level: 3, name: '低' }, { level: 5, name: '高' }, { level: 7, name: '最高' }],
    },
  ]

  it('merges discovered entries with static fallback, drops unavailable ids, and recognises discovered TaskMode models', () => {
    const registry = new ModelRegistry({ imageModelName: '自定义生图' })
    const merged = registry.updateDiscovered(discovered)
    expect(merged.some((m) => m.id === '4')).toBe(false)
    expect(merged.find((m) => m.id === DOUBAO_IMAGE_MODEL_ID)?.name).toBe('自定义生图')
    expect(registry.isTaskModel('person-kimi-k3-261111')).toBe(true)
    expect(registry.isTaskModel('5')).toBe(true)
    expect(registry.isTaskModel('0')).toBe(false)
  })

  it('distinguishes undefined (all models) from [] (empty) in enabledModels()', () => {
    const registry = new ModelRegistry()
    registry.updateDiscovered(discovered)
    const allIds = registry.list().map((m) => m.id)
    expect(registry.enabledModels(undefined).map((m) => m.id)).toEqual(allIds)
    expect(registry.enabledModels([])).toEqual([])
    expect(registry.enabledModels(['0', 'person-kimi-k3-261111']).map((m) => m.id))
      .toEqual(['0', 'person-kimi-k3-261111'])
  })

  it('routes image-gen, discovered TaskMode, and bare ordinal reasoning levels from one seam', () => {
    const registry = new ModelRegistry()
    registry.updateDiscovered(discovered)

    expect(registry.resolveRequest({ model: 'person-kimi-k3-261111', reasoningEffort: 'mid' })).toEqual({
      modelKey: 'person-kimi-k3-261111',
      reasoningLevel: 'mid',
      taskMode: true,
    })
    expect(registry.resolveRequest({ model: '9', reasoningEffort: '8' })).toEqual({
      modelKey: '9',
      reasoningLevel: '8',
      taskMode: true,
    })
    expect(registry.resolveRequest({ model: '3', reasoningEffort: 'off' })).toEqual({
      modelKey: '3',
      deepThink: false,
    })
    expect(registry.resolveRequest({ model: 'doubao/image-gen', reasoningEffort: 'high' })).toEqual({
      modelKey: '0',
      skill: 'imageGen',
      deepThink: false,
    })
  })
})

describe('infra/discovery', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'doubao-discovery-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads image-models.json label overlay and degrades cleanly when absent or corrupt', () => {
    const valid = join(dir, 'image-models.json')
    writeFileSync(valid, JSON.stringify({ label: '豆包 生图（Seedream 6.0）' }), 'utf8')
    expect(readImageModelLabel(valid)).toBe('豆包 生图（Seedream 6.0）')
    expect(readImageModelLabel(join(dir, 'missing.json'))).toBeUndefined()
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, '{not-json', 'utf8')
    expect(readImageModelLabel(bad)).toBeUndefined()
  })

  it('merges HTTP brief_list over Preferences cache and respects invalidate()', async () => {
    const profileDir = join(dir, 'User Data')
    mkdirSync(join(profileDir, 'Default'), { recursive: true })
    const cacheBlob = JSON.stringify({
      _DesktopActionBarBriefListRequestCacheDataV1: {
        data: {
          modeSelectData: {
            menuConfV2: {
              model_list: {
                item_list: [
                  { model_item_key: 'person-glm-5-3-flash-261111', name: 'GLM 5.3 Flash', default_mode: '3' },
                ],
              },
            },
          },
        },
      },
    })
    writeFileSync(
      join(profileDir, 'Default', 'Preferences'),
      JSON.stringify({ saman: { local_storage_for_web: { 'frontend-request-cache': cacheBlob } } }),
      'utf8',
    )

    let httpCalls = 0
    const discovery = createModelDiscovery({
      listProfileDirs: () => [profileDir],
      imageModelName: '测试生图',
      fetchBriefList: async () => {
        httpCalls += 1
        return {
          data: {
            entry_list: [
              {
                action_bar_key: 'coco_deep_thinking',
                active_switch_conf: {
                  menu_conf_v2: {
                    model_list: {
                      item_list: [
                        { model_item_key: 'person-deepseek-v4-pro', name: 'DeepSeek V4 Pro', default_mode: '3' },
                      ],
                    },
                  },
                },
              },
            ],
          },
        }
      },
    })

    // Before HTTP refresh: Preferences entry is visible
    expect(discovery.liveModels().some((m) => m.id === 'person-glm-5-3-flash-261111')).toBe(true)

    // After HTTP refresh: both HTTP and Preferences entries are present
    const refreshed = await discovery.refreshDiscovery()
    expect(httpCalls).toBe(1)
    expect(refreshed.some((m) => m.id === 'person-deepseek-v4-pro')).toBe(true)
    expect(refreshed.some((m) => m.id === 'person-glm-5-3-flash-261111')).toBe(true)

    // Within TTL: does not re-fetch HTTP
    await discovery.refreshDiscovery()
    expect(httpCalls).toBe(1)

    // After invalidate: re-fetches HTTP
    discovery.invalidate()
    await discovery.refreshDiscovery()
    expect(httpCalls).toBe(2)
  })
})
