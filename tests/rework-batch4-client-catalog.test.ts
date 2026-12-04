import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stateHooks: Array<{ value: unknown; setter: (next: unknown) => void }> = []
const refHooks: Array<{ current: unknown }> = []
const effectEntries: Array<{ deps?: unknown[]; cleanup?: () => void }> = []
let stateCursor = 0
let refCursor = 0
let effectCursor = 0
let pendingEffects: Array<{ idx: number; fn: () => unknown; deps?: unknown[] }> = []

const syncSubscribeCalls: Array<unknown> = []
const syncEntries: Array<{ subscribe: unknown; cleanup?: () => void }> = []
let syncCursor = 0

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    useState: (initial: unknown) => {
      const idx = stateCursor++
      if (stateHooks[idx] === undefined) {
        const slot = {
          value: typeof initial === 'function' ? (initial as () => unknown)() : initial,
          setter: (next: unknown) => {
            slot.value = typeof next === 'function'
              ? (next as (prev: unknown) => unknown)(slot.value)
              : next
          },
        }
        stateHooks[idx] = slot
      }
      return [stateHooks[idx]!.value, stateHooks[idx]!.setter]
    },
    useRef: (initial: unknown) => {
      const idx = refCursor++
      if (refHooks[idx] === undefined) refHooks[idx] = { current: initial }
      return refHooks[idx]!
    },
    useEffect: (fn: () => unknown, deps?: unknown[]) => {
      const idx = effectCursor++
      const prev = effectEntries[idx]
      const changed = prev === undefined
        || deps === undefined
        || prev.deps === undefined
        || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps![i]))
      if (changed) {
        pendingEffects.push({ idx, fn, ...(deps === undefined ? {} : { deps }) })
      }
    },
    useLayoutEffect: () => {},
    useCallback: <T>(fn: T) => fn,
    useMemo: <T>(fn: () => T) => fn(),
    useSyncExternalStore: (
      subscribe: (listener: () => void) => () => void,
      getSnapshot: () => unknown,
    ) => {
      const idx = syncCursor++
      syncSubscribeCalls.push(subscribe)
      const prev = syncEntries[idx]
      if (prev === undefined || !Object.is(prev.subscribe, subscribe)) {
        prev?.cleanup?.()
        const cleanup = subscribe(() => {})
        syncEntries[idx] = {
          subscribe,
          ...(typeof cleanup === 'function' ? { cleanup } : {}),
        }
      }
      return getSnapshot()
    },
  }
})

vi.mock('react-dom', () => ({
  createPortal: (children: unknown) => children,
}))

import {
  DOUBAO_AUTH_PATH,
  DOUBAO_CATALOG_PATH,
  DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_STATS_PATH,
  DOUBAO_WRITE_HEADER,
  type DoubaoCatalogView,
} from '../src/shared/index.ts'
import {
  refreshDoubaoCatalog,
  resetCatalogStoreForTests,
  useDoubaoCatalog,
  useObservedTriggerModel,
} from '../src/client/DoubaoCatalogStore.ts'
import {
  useQuotaCardController,
  type QuotaCardController,
} from '../src/client/useQuotaCardController.ts'

function resetReactHooks(): void {
  for (const entry of effectEntries) entry?.cleanup?.()
  for (const entry of syncEntries) entry?.cleanup?.()
  stateHooks.length = 0
  refHooks.length = 0
  effectEntries.length = 0
  pendingEffects = []
  syncEntries.length = 0
  syncSubscribeCalls.length = 0
  stateCursor = 0
  refCursor = 0
  effectCursor = 0
  syncCursor = 0
}

function flushEffects(): void {
  const batch = pendingEffects.splice(0)
  for (const item of batch) {
    effectEntries[item.idx]?.cleanup?.()
    const cleanup = item.fn()
    effectEntries[item.idx] = {
      ...(item.deps === undefined ? {} : { deps: item.deps }),
      ...(typeof cleanup === 'function' ? { cleanup: cleanup as () => void } : {}),
    }
  }
}

function renderController(): QuotaCardController {
  stateCursor = 0
  refCursor = 0
  effectCursor = 0
  syncCursor = 0
  const ctrl = useQuotaCardController({})
  flushEffects()
  return ctrl
}

function makeCatalog(modelIds: string[]): DoubaoCatalogView {
  return {
    ok: true,
    models: modelIds.map((id) => ({
      id,
      name: `Model ${id}`,
      badge: null,
      isNew: false,
      rate: { text: '1x', kind: 'ratio' as const },
      reasoningLevels: [],
    })),
    error: null,
  }
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeFakeWindowAndDoc() {
  const winListeners = new Map<string, Set<() => void>>()
  const docListeners = new Map<string, Set<() => void>>()
  const fakeWindow = {
    addEventListener: vi.fn((ev: string, fn: () => void) => {
      if (!winListeners.has(ev)) winListeners.set(ev, new Set())
      winListeners.get(ev)!.add(fn)
    }),
    removeEventListener: vi.fn((ev: string, fn: () => void) => {
      winListeners.get(ev)?.delete(fn)
    }),
    dispatch: (ev: string) => {
      for (const fn of [...(winListeners.get(ev) ?? [])]) fn()
    },
    listenerCount: (ev: string) => winListeners.get(ev)?.size ?? 0,
  }
  const fakeDocument = {
    hidden: false,
    visibilityState: 'visible',
    addEventListener: vi.fn((ev: string, fn: () => void) => {
      if (!docListeners.has(ev)) docListeners.set(ev, new Set())
      docListeners.get(ev)!.add(fn)
    }),
    removeEventListener: vi.fn((ev: string, fn: () => void) => {
      docListeners.get(ev)?.delete(fn)
    }),
    dispatch: (ev: string) => {
      for (const fn of [...(docListeners.get(ev) ?? [])]) fn()
    },
    listenerCount: (ev: string) => docListeners.get(ev)?.size ?? 0,
  }
  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('document', fakeDocument)
  return { fakeWindow, fakeDocument }
}

beforeEach(() => {
  vi.useFakeTimers()
  resetReactHooks()
  resetCatalogStoreForTests()
})

afterEach(() => {
  resetReactHooks()
  resetCatalogStoreForTests()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('rework #40 slice 1: DoubaoCatalogStore /catalog HTTP verbs & caching', () => {
  it('uses cached GET /catalog on mount, interval polling, and focus; uses POST /catalog with write header only on explicit force refresh', async () => {
    const { fakeWindow } = makeFakeWindowAndDoc()
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const headers: Record<string, string> = {}
      if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headers[k.toLowerCase()] = String(v)
        }
      }
      const method = (init?.method ?? 'GET').toUpperCase()
      calls.push({ url: String(input), method, headers })
      return jsonRes(makeCatalog(method === 'POST' ? ['m1', 'm2'] : ['m1']))
    }))

    // 1. Mount triggers cached GET /catalog (NOT POST)
    useDoubaoCatalog()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(DOUBAO_CATALOG_PATH)
    expect(calls[0]!.method).toBe('GET')
    expect(calls[0]!.headers[DOUBAO_WRITE_HEADER]).toBeUndefined()

    // 2. Focus within 15s gap is throttled
    fakeWindow.dispatch('focus')
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(1)

    // 3. Focus after 15s gap sends cached GET /catalog
    await vi.advanceTimersByTimeAsync(16_000)
    fakeWindow.dispatch('focus')
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(2)
    expect(calls[1]!.method).toBe('GET')

    // 4. 60s interval poll sends cached GET /catalog
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls).toHaveLength(3)
    expect(calls[2]!.method).toBe('GET')

    // 5. Explicit user refresh (force=true) bypasses throttle and sends POST /catalog with write header
    await refreshDoubaoCatalog(true)
    expect(calls).toHaveLength(4)
    expect(calls[3]!.url).toBe(DOUBAO_CATALOG_PATH)
    expect(calls[3]!.method).toBe('POST')
    expect(calls[3]!.headers[DOUBAO_WRITE_HEADER]).toBe('1')
  })

  it('prevents an earlier inflight GET from overwriting a newer explicit POST refresh', async () => {
    let resolveGet!: (res: Response) => void
    let resolvePost!: (res: Response) => void
    vi.stubGlobal('fetch', vi.fn((_input: string | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        return new Promise<Response>((r) => { resolveGet = r })
      }
      return new Promise<Response>((r) => { resolvePost = r })
    }))

    const getPromise = refreshDoubaoCatalog(false)
    const postPromise = refreshDoubaoCatalog(true)

    resolvePost(jsonRes(makeCatalog(['fresh-from-post'])))
    await postPromise

    // Stale GET resolves later: must NOT overwrite the newer POST snapshot
    resolveGet(jsonRes(makeCatalog(['stale-from-get'])))
    await getPromise

    const snap = useDoubaoCatalog()
    expect(snap?.models.map((m) => m.id)).toEqual(['fresh-from-post'])
  })
})

describe('rework #40 slice 2: stable trigger subscribe ref & resetCatalogStoreForTests cleanup', () => {
  it('passes a module-level stable subscribe reference to useSyncExternalStore in useObservedTriggerModel', () => {
    syncSubscribeCalls.length = 0

    useObservedTriggerModel('sess-a')
    useObservedTriggerModel('sess-a')
    useObservedTriggerModel('sess-b')

    expect(syncSubscribeCalls).toHaveLength(3)
    expect(Object.is(syncSubscribeCalls[0], syncSubscribeCalls[1])).toBe(true)
    expect(Object.is(syncSubscribeCalls[1], syncSubscribeCalls[2])).toBe(true)
  })

  it('detaches global window/document listeners and stops polling inside resetCatalogStoreForTests', async () => {
    const { fakeWindow, fakeDocument } = makeFakeWindowAndDoc()
    const fetchMock = vi.fn(async () => jsonRes(makeCatalog(['m1'])))
    vi.stubGlobal('fetch', fetchMock)

    // Subscribe WITHOUT manually invoking the returned unmount cleanup (simulating leaked subscriber)
    useDoubaoCatalog()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fakeWindow.listenerCount('focus')).toBe(1)
    expect(fakeDocument.listenerCount('visibilitychange')).toBe(1)

    // Reset must detach global listeners & clear subscriber sets so nothing leaks
    syncEntries.length = 0
    resetCatalogStoreForTests()

    expect(fakeWindow.removeEventListener).toHaveBeenCalledWith('focus', expect.any(Function))
    expect(fakeDocument.removeEventListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    expect(fakeWindow.listenerCount('focus')).toBe(0)
    expect(fakeDocument.listenerCount('visibilitychange')).toBe(0)

    // Advancing timers or firing window/document events must trigger zero fetches
    await vi.advanceTimersByTimeAsync(120_000)
    fakeWindow.dispatch('focus')
    fakeDocument.dispatch('visibilitychange')
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('rework #40 slice 3: shared store in useQuotaCardController & unhydrated dirty-draft race', () => {
  it('shares DoubaoCatalogStore on mount (single GET /catalog) and sends POST /catalog only on manual loadCatalog', async () => {
    makeFakeWindowAndDoc()
    const catalogCalls: Array<{ method: string; writeHeader: string | undefined }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (url === DOUBAO_CATALOG_PATH) {
        catalogCalls.push({ method, writeHeader: headers[DOUBAO_WRITE_HEADER] })
        return jsonRes(makeCatalog(method === 'POST' ? ['m1', 'm2', 'm3'] : ['m1', 'm2']))
      }
      if (url === DOUBAO_SAVE_PATH) return jsonRes({ ok: true, value: {} })
      if (url === DOUBAO_QUOTA_PATH) return jsonRes({ ok: true, profile: '', plan: 'Pro', exhausted: false, available: null, windows: { package: null, incentive: [], fiveHour: null, weekly: null }, fetchedAt: Date.now(), error: null })
      if (url === DOUBAO_AUTH_PATH) return jsonRes({ ok: true, signedIn: true, expiresAt: null, daysLeft: null, detail: null })
      if (url === DOUBAO_STATS_PATH) return jsonRes({ ok: true, activeConversations: 0, totals: { requests: 0 } })
      throw new Error(`unexpected fetch: ${url}`)
    }))

    // Mount controller + composer consumer together
    let ctrl = renderController()
    useDoubaoCatalog()
    await vi.advanceTimersByTimeAsync(0)
    ctrl = renderController()

    // Only ONE cached GET /catalog was issued across both consumers
    expect(catalogCalls).toEqual([{ method: 'GET', writeHeader: undefined }])
    expect(ctrl.models.map((m) => m.id)).toEqual(['m1', 'm2'])

    // Manual refresh via controller issues POST /catalog with write header and updates shared store
    await ctrl.loadCatalog()
    ctrl = renderController()
    expect(catalogCalls).toEqual([
      { method: 'GET', writeHeader: undefined },
      { method: 'POST', writeHeader: '1' },
    ])
    expect(ctrl.models.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
    expect(useDoubaoCatalog()?.models.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
  })

  it('hydrates saved enabledModelIds accurately when /catalog resolves BEFORE /__save without false dirty lock', async () => {
    makeFakeWindowAndDoc()
    let resolveSaveGet!: (res: Response) => void
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === DOUBAO_CATALOG_PATH) {
        return jsonRes(makeCatalog(['m1', 'm2', 'm3']))
      }
      if (url === DOUBAO_SAVE_PATH && method === 'GET') {
        return await new Promise<Response>((r) => { resolveSaveGet = r })
      }
      if (url === DOUBAO_SAVE_PATH && method === 'POST') {
        return jsonRes({ ok: true, value: { enabledModelIds: ['m1'], toolEmulation: false } })
      }
      if (url === DOUBAO_QUOTA_PATH) return jsonRes({ ok: true, profile: '', plan: 'Pro', exhausted: false, available: null, windows: { package: null, incentive: [], fiveHour: null, weekly: null }, fetchedAt: Date.now(), error: null })
      if (url === DOUBAO_AUTH_PATH) return jsonRes({ ok: true, signedIn: true, expiresAt: null, daysLeft: null, detail: null })
      if (url === DOUBAO_STATS_PATH) return jsonRes({ ok: true, activeConversations: 0, totals: { requests: 0 } })
      throw new Error(`unexpected fetch: ${url}`)
    }))

    // Step 1: /catalog resolves immediately while /__save is still pending
    let ctrl = renderController()
    await vi.advanceTimersByTimeAsync(0)
    ctrl = renderController()
    expect(ctrl.models.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
    expect(ctrl.dirty).toBe(false)

    // Step 2: /__save finally resolves with saved enabledModelIds: ['m1']
    resolveSaveGet(jsonRes({ ok: true, value: { enabledModelIds: ['m1'], toolEmulation: true } }))
    await vi.advanceTimersByTimeAsync(0)
    ctrl = renderController()
    ctrl = renderController()

    // Draft MUST hydrate to ['m1'] and MUST NOT be falsely marked dirty!
    expect(ctrl.draft).toEqual(new Set(['m1']))
    expect(ctrl.dirty).toBe(false)

    // Step 3: After hydration, user edits draft -> dirty becomes true and survives background refresh & tool toggle
    ctrl.toggle('m2')
    ctrl = renderController()
    expect(ctrl.draft).toEqual(new Set(['m1', 'm2']))
    expect(ctrl.dirty).toBe(true)

    await ctrl.onToggleTools(false)
    ctrl = renderController()
    expect(ctrl.draft).toEqual(new Set(['m1', 'm2']))
    expect(ctrl.dirty).toBe(true)
  })
})

describe('rework #40 slice 4: unified single <style> injection via styles.ts', () => {
  it('injects exactly one <style id="dsh-doubao-connect-styles"> across DoubaoQuotaCard and DoubaoRateControls', async () => {
    const appended: Array<{ id: string; textContent: string }> = []
    const byId = new Map<string, { id: string; textContent: string }>()
    const fakeDocument = {
      hidden: false,
      visibilityState: 'visible',
      head: {
        appendChild: vi.fn((el: { id: string; textContent: string }) => {
          appended.push(el)
          byId.set(el.id, el)
        }),
      },
      body: {},
      getElementById: vi.fn((id: string) => byId.get(id) ?? null),
      createElement: vi.fn(() => ({ id: '', textContent: '' })),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    vi.stubGlobal('document', fakeDocument)
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url === DOUBAO_CATALOG_PATH) return jsonRes(makeCatalog(['m1']))
      if (url === DOUBAO_SAVE_PATH) return jsonRes({ ok: true, value: {} })
      if (url === DOUBAO_QUOTA_PATH) return jsonRes({ ok: true, profile: '', plan: 'Pro', exhausted: false, available: null, windows: { package: null, incentive: [], fiveHour: null, weekly: null }, fetchedAt: Date.now(), error: null })
      if (url === DOUBAO_AUTH_PATH) return jsonRes({ ok: true, signedIn: true, expiresAt: null, daysLeft: null, detail: null })
      if (url === DOUBAO_STATS_PATH) return jsonRes({ ok: true, activeConversations: 0, totals: { requests: 0 } })
      return jsonRes({})
    }))

    const { DoubaoQuotaCard } = await import('../src/client/DoubaoQuotaCard.tsx')
    const { DoubaoModelOptionLabel, ensureDoubaoStyles } = await import('../src/client/DoubaoRateControls.tsx')

    // Render DoubaoQuotaCard and flush its mount effects
    stateCursor = 0
    refCursor = 0
    effectCursor = 0
    syncCursor = 0
    DoubaoQuotaCard({})
    flushEffects()

    // Also render DoubaoModelOptionLabel and call ensureDoubaoStyles directly
    resetReactHooks()
    DoubaoModelOptionLabel({
      provider: { id: 'doubao', name: '豆包' },
      model: { id: 'm1', name: 'Model m1' },
      placement: 'option',
      selected: false,
      t: ((k: string) => k) as never,
    })
    flushEffects()
    ensureDoubaoStyles()

    expect(appended).toHaveLength(1)
    expect(appended[0]!.id).toBe('dsh-doubao-connect-styles')
    expect(byId.has('dbq-card-styles')).toBe(false)
  })
})
