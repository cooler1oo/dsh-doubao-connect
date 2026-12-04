import { describe, expect, it } from 'vitest'

import { doubaoCatalogEntries, enabledModelsOf, type DoubaoModelInfo } from '../src/domain/catalog/index.ts'
import { en, zh } from '../src/client/locales.ts'

/** The static catalog's ids, plus one model the client discovered after release. */
const DISCOVERED: readonly DoubaoModelInfo[] = [
  { id: '0', name: '豆包 快速', reasoning: false },
  { id: '3', name: '豆包 2.1 Turbo', badge: '专家', reasoning: true },
  { id: 'seed-lite-7b', name: '豆包 2.1 Lite', badge: '工作任务', reasoning: true, taskMode: true },
  { id: '5', name: '豆包 2.1 Pro', badge: '工作任务', reasoning: true, taskMode: true },
  { id: '9', name: '自动', badge: '工作任务', reasoning: true, taskMode: true },
  { id: 'person-kimi-k3-261111', name: 'Kimi K3', badge: '工作任务', reasoning: true, taskMode: true },
]

const ids = (models: readonly DoubaoModelInfo[]): string[] => models.map((model) => model.id)

describe('enabledModelsOf', () => {
  it('offers exactly the ticked models when a selection exists', () => {
    expect(ids(enabledModelsOf(['0', '3', '5'], DISCOVERED))).toEqual(['0', '3', '5'])
  })

  it('does not let an unticked discovered model through', () => {
    const offered = ids(enabledModelsOf(['0', '3', '5'], DISCOVERED))
    expect(offered).not.toContain('person-kimi-k3-261111')
  })

  it('serves the whole catalog when nothing was ever configured (undefined)', () => {
    expect(ids(enabledModelsOf(undefined, DISCOVERED))).toEqual(ids(DISCOVERED))
  })

  it('exposes no models when the user explicitly saved an empty selection ([])', () => {
    expect(ids(enabledModelsOf([], DISCOVERED))).toEqual([])
  })
})
describe('doubaoCatalogEntries', () => {
  it('marks a model the static catalog does not know as new only when saved EnabledModels exists and excludes it', () => {
    const [firstInstall] = doubaoCatalogEntries([{ id: 'person-kimi-k3-261111', name: 'Kimi K3', reasoning: true }])
    expect(firstInstall?.isNew).toBe(false)

    const [entry] = doubaoCatalogEntries(
      [{ id: 'person-kimi-k3-261111', name: 'Kimi K3', reasoning: true }],
      ['0', '5'],
    )
    expect(entry?.isNew).toBe(true)

    const [alreadySaved] = doubaoCatalogEntries(
      [{ id: 'person-kimi-k3-261111', name: 'Kimi K3', reasoning: true }],
      ['0', 'person-kimi-k3-261111'],
    )
    expect(alreadySaved?.isNew).toBe(false)
  })

  it('does not mark a shipped model as new', () => {
    const entries = doubaoCatalogEntries(
      [{ id: '5', name: '豆包 2.1 Pro', badge: '工作任务', reasoning: true, taskMode: true }],
      ['0'],
    )
    expect(entries.map((entry) => entry.isNew)).toEqual([false])
  })
})

describe('the tools note', () => {
  it('no longer claims task-mode models cannot use workspace tools', () => {
    expect(zh['tools.note']).not.toContain('暂不支持')
    expect(zh['tools.note']).toContain('工作任务')
    expect(en['tools.note']).not.toContain('cannot use this DSH tool loop')
  })
})
