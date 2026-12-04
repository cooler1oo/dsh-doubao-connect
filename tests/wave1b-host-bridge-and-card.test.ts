import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Lightweight React hook harness for testing useQuotaCardController & QuotaCardSections behaviorally
const stateHooks: Array<{ value: unknown; setter: (next: unknown) => void }> = []
const refHooks: Array<{ current: unknown }> = []
const effectEntries: Array<{ deps?: unknown[]; cleanup?: () => void }> = []
let stateCursor = 0
let refCursor = 0
let effectCursor = 0
let pendingEffects: Array<{ idx: number; fn: () => unknown; deps?: unknown[] }> = []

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
    useCallback: <T>(fn: T) => fn,
    useMemo: <T>(fn: () => T) => fn(),
    useSyncExternalStore: (subscribe: (l: () => void) => () => void, getSnapshot: () => unknown) => {
      const idx = effectCursor++
      if (effectEntries[idx] === undefined) {
        const cleanup = subscribe(() => {})
        effectEntries[idx] = typeof cleanup === 'function' ? { cleanup } : {}
      }
      return getSnapshot()
    },
  }
})

import type { DoubaoModelInfo } from '../src/domain/catalog/index.ts'
import {
  SingleAccountSessionProvider,
  currentProfileOverride,
  setProfileOverride,
} from '../src/infra/account/index.ts'
import { UpstreamTransport } from '../src/infra/upstream/index.ts'
import { createDoubaoShim } from '../src/app/shim/index.ts'
import { createDoubaoAdapter } from '../src/app/adapter/index.ts'
import { DOUBAO_PROVIDER, apply, type DoubaoPluginContext } from '../src/index.ts'
import {
  DOUBAO_AUTH_PATH,
  DOUBAO_CATALOG_PATH,
  DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_STATS_PATH,
} from '../src/shared/index.ts'
import { resetCatalogStoreForTests } from '../src/client/DoubaoCatalogStore.ts'
import {
  POLL_INTERVAL_MS,
  useQuotaCardController,
  type QuotaCardController,
} from '../src/client/useQuotaCardController.ts'
import {
  AccountAndAuthSection,
  ModelChecklistSection,
  QuotaSection,
} from '../src/client/QuotaCardSections.tsx'
import { jsonResponse, makeTestSession, sseFrame, sseResponse } from './helpers/test-session.ts'

function resetReactHooks(): void {
  resetCatalogStoreForTests()
  stateHooks.length = 0
  refHooks.length = 0
  effectEntries.length = 0
  pendingEffects = []
  stateCursor = 0
  refCursor = 0
  effectCursor = 0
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

function unmountReactHooks(): void {
  for (const entry of effectEntries) {
    try { entry?.cleanup?.() } catch { /* ignore */ }
  }
  effectEntries.length = 0
}

function renderController(): QuotaCardController {
  stateCursor = 0
  refCursor = 0
  effectCursor = 0
  const ctrl = useQuotaCardController({})
  flushEffects()
  return ctrl
}

function collectElements(node: unknown): Array<{ type: unknown; props: Record<string, unknown> }> {
  const elements: Array<{ type: unknown; props: Record<string, unknown> }> = []
  const walk = (item: unknown): void => {
    if (item === null || item === undefined || typeof item !== 'object') return
    if (Array.isArray(item)) {
      for (const child of item) walk(child)
      return
    }
    const el = item as { type?: unknown; props?: Record<string, unknown> }
    if (typeof el.type === 'function') {
      walk((el.type as (p: unknown) => unknown)(el.props ?? {}))
      return
    }
    if (el.type !== undefined && el.props !== undefined) {
      elements.push({ type: el.type, props: el.props })
    }
    if (el.props?.children !== undefined) walk(el.props.children)
  }
  walk(node)
  return elements
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
}

describe('Wave 1B (#32): HostBridge seam, volatile-update safety & frontend state machine', () => {
  let home = ''
  let savedHome: string | undefined
  let savedUserProfile: string | undefined

  beforeEach(() => {
    resetReactHooks()
    savedHome = process.env.HOME
    savedUserProfile = process.env.USERPROFILE
    home = mkdtempSync(join(tmpdir(), 'dsh-wave1b-'))
    process.env.HOME = home
    process.env.USERPROFILE = home
    setProfileOverride(undefined)
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    })
  })

  afterEach(() => {
    unmountReactHooks()
    setProfileOverride(undefined)
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
    rmSync(home, { recursive: true, force: true })
    vi.unstubAllGlobals()
  })

  it('declares @earendil-works/pi-ai as a required peerDependency (not optional)', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
      peerDependencies?: Record<string, string>
      peerDependenciesMeta?: Record<string, { optional?: boolean }>
    }
    expect(pkg.peerDependencies?.['@earendil-works/pi-ai']).toBeDefined()
    expect(pkg.peerDependenciesMeta?.['@earendil-works/pi-ai']?.optional).not.toBe(true)
  })

  it('recognizes dynamically discovered TaskMode models and wires inline image attachments end-to-end through HostBridge -> LoopbackShim -> fetch', async () => {
    const dynamicTaskModel: DoubaoModelInfo = {
      id: 'dynamic-task-model-99',
      name: '豆包 2.9 极速任务',
      reasoning: true,
      taskMode: true,
      reasoningLevels: [{ id: 'high', name: '高', level: 5, verified: true }],
    }
    const fakeAttachments = {
      resolve: vi.fn(),
      get: vi.fn(),
    }
    const processPathSpy = vi.fn((hostPath: string) => `/proc/${hostPath}`)
    const hostBridge = {
      getLiveModels: () => [dynamicTaskModel],
      getEnabledModelIds: () => undefined,
      isToolEmulationEnabled: () => true,
      resolveAttachments: () => fakeAttachments as never,
      resolveProcessPath: processPathSpy,
    }

    const session = makeTestSession({ tag: 'bridge', tempDir: home })
    const transport = new UpstreamTransport()

    const realFetch = globalThis.fetch
    let seenAgentMode: unknown
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init)
      if (url.includes('/chat/completion')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { option?: { agent_mode?: unknown } }
        seenAgentMode = parsed.option?.agent_mode
        return sseResponse([
          sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-dyn' } }),
          sseFrame('STREAM_MSG_NOTIFY', {
            content: { content_block: [{ block_type: 10000, block_id: 'a1', content: { text_block: { text: 'ok' } } }] },
          }),
          sseFrame('SSE_REPLY_END', {}),
        ])
      }
      if (url.includes('/tool_local/')) {
        return jsonResponse({ code: 710010702 })
      }
      return jsonResponse({
        code: 0,
        data: { window_limit_section: { usage_exhausted: false, window_limit_groups: [] } },
      })
    }))

    const shim = createDoubaoShim({
      hostBridge,
      sessionProvider: new SingleAccountSessionProvider(session),
      transport,
    })
    try {
      const base = await shim.baseUrl()
      const { adapter } = createDoubaoAdapter({ shim, hostBridge })
      const cfg = (adapter as unknown as {
        config?: {
          resolveAttachments?: () => unknown
          resolveImageAccess?: (attachments: unknown, ref: { kind: string; path: string }) => unknown
        }
      }).config
      expect(cfg?.resolveAttachments?.()).toBe(fakeAttachments)
      expect(typeof cfg?.resolveImageAccess).toBe('function')

      const res = await realFetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${shim.token()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'dynamic-task-model-99',
          stream: false,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      })
      expect(res.status).toBe(200)
      expect(seenAgentMode).toBe(1)
    } finally {
      await shim.close()
    }
  })

  it('merges defaults on loader/volatile-update preserving full model list for unconfigured users and updating profileDir', async () => {
    const listeners = new Map<string, (arg?: unknown) => void>()
    const disposers: Array<() => void> = []
    let registeredAdapter: unknown
    let discoveryFn: ((req: { provider?: string }) => Promise<Array<{ id: string }>>) | undefined

    const ctx: DoubaoPluginContext = {
      llm: {
        registerAdapter: (_ids, adapter) => {
          registeredAdapter = adapter
          return Object.assign(() => {}, { replace: () => {} })
        },
        registerConfigurableProviders: () => () => {},
        registerModelDiscovery: (_ns, fn) => {
          discoveryFn = fn
          return () => {}
        },
      },
      inject: () => {},
      on: (event, listener) => {
        listeners.set(event, listener as (arg?: unknown) => void)
      },
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
      logger: { error: () => {} },
      get: () => undefined,
    }

    apply(ctx, { enabledModelIds: [], toolEmulation: true, profileDir: '' })
    try {
      const volatileListener = listeners.get('loader/volatile-update')
      expect(volatileListener).toBeDefined()
      expect(discoveryFn).toBeDefined()

      const beforeModels = await discoveryFn!({ provider: DOUBAO_PROVIDER })
      expect(beforeModels.length).toBeGreaterThan(0)

      const fakeProfile = join(home, 'CustomProfile')
      mkdirSync(join(fakeProfile, 'Default', 'Network'), { recursive: true })
      writeFileSync(join(fakeProfile, 'Default', 'Network', 'Cookies'), '')

      // Host emits volatile update with empty enabledModelIds and a custom profileDir
      volatileListener?.({ enabledModelIds: [], toolEmulation: true, profileDir: fakeProfile })
      expect(currentProfileOverride()).toBe(fakeProfile)
      expect(registeredAdapter).toBeDefined()

      // Full model list must be preserved (NOT cleared to [])
      const afterModels = await discoveryFn!({ provider: DOUBAO_PROVIDER })
      expect(afterModels.length).toBe(beforeModels.length)
      expect(afterModels.map((m) => m.id)).toEqual(beforeModels.map((m) => m.id))
    } finally {
      for (const d of disposers) d()
    }
  })

  it('controller uses 5-minute poll interval, protects dirty drafts, decouples login from canWrite, splits quotaBusy/saveBusy, and aborts on unmount', async () => {
    expect(POLL_INTERVAL_MS).toBe(5 * 60 * 1000)

    const capturedSignals: AbortSignal[] = []
    let saveGetFails = true
    let resolveDeferredRefresh: (() => void) | undefined
    let resolveDeferredSave: (() => void) | undefined

    vi.stubGlobal('fetch', vi.fn((input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (init?.signal) capturedSignals.push(init.signal)

      if (url === DOUBAO_SAVE_PATH && method === 'GET') {
        if (saveGetFails) return Promise.reject(new Error('read-only route unavailable'))
        return Promise.resolve(jsonResponse({ ok: true, value: { enabledModelIds: ['m1', 'm2'], toolEmulation: true } }))
      }
      if (url === DOUBAO_SAVE_PATH && method === 'POST') {
        return new Promise<Response>((resolve) => {
          resolveDeferredSave = () => resolve(jsonResponse({
            ok: true,
            value: { enabledModelIds: ['m1'], toolEmulation: true },
          }))
        })
      }
      if (url === DOUBAO_QUOTA_PATH && method === 'POST') {
        return new Promise<Response>((resolve) => {
          resolveDeferredRefresh = () => resolve(jsonResponse({
            plan: 'Pro',
            exhausted: false,
            available: null,
            windows: { package: null, incentive: [], fiveHour: null, weekly: null },
            fetchedAt: Date.now(),
          }))
        })
      }
      if (url === DOUBAO_QUOTA_PATH) {
        return Promise.resolve(jsonResponse({
          plan: 'Free',
          exhausted: false,
          available: null,
          windows: { package: null, incentive: [], fiveHour: null, weekly: null },
          fetchedAt: Date.now(),
        }))
      }
      if (url === DOUBAO_CATALOG_PATH) {
        return Promise.resolve(jsonResponse({
          ok: true,
          models: [
            { id: 'm1', name: 'Model 1', badge: null, isNew: false, rate: null, reasoningLevels: [] },
            { id: 'm2', name: 'Model 2', badge: null, isNew: false, rate: null, reasoningLevels: [] },
          ],
          savedEnabledIds: null,
        }))
      }
      if (url === DOUBAO_AUTH_PATH) {
        return Promise.resolve(jsonResponse({ signedIn: false, expiresAt: null, daysLeft: null, detail: 'expired' }))
      }
      if (url === DOUBAO_STATS_PATH) {
        return Promise.resolve(jsonResponse({ activeConversations: 0, totals: { requests: 0 } }))
      }
      return Promise.resolve(jsonResponse({}))
    }))

    // 1) Initial mount with GET /save failing -> read-only mode (canWrite === false)
    let ctrl = renderController()
    await flushMicrotasks()
    ctrl = renderController()
    expect(ctrl.canWrite).toBe(false)
    expect(ctrl.authLoading).toBe(false)

    // Login button in AccountAndAuthSection must NOT be disabled when canWrite === false
    const authButtons = collectElements(AccountAndAuthSection({ ctrl }))
      .filter((el) => el.type === 'button')
    expect(authButtons).toHaveLength(1)
    expect(authButtons[0]?.props.disabled).toBe(false)

    // Model checkboxes & save button ARE disabled when canWrite === false
    const checklistEls = collectElements(ModelChecklistSection({ ctrl }))
    const checkboxes = checklistEls.filter((el) => el.type === 'input')
    expect(checkboxes.length).toBe(2)
    expect(checkboxes.every((el) => el.props.disabled === true)).toBe(true)

    // 2) Switch to writable mode, test dirty draft protection + independent quotaBusy / saveBusy
    unmountReactHooks()
    resetReactHooks()
    capturedSignals.length = 0
    saveGetFails = false

    ctrl = renderController()
    await flushMicrotasks()
    ctrl = renderController()
    ctrl = renderController()
    expect(ctrl.canWrite).toBe(true)
    expect(ctrl.draft).toEqual(new Set(['m1', 'm2']))
    expect(ctrl.dirty).toBe(false)

    // User unchecks m2 -> draft is now dirty
    ctrl.toggle('m2')
    ctrl = renderController()
    expect(ctrl.dirty).toBe(true)
    expect(ctrl.draft).toEqual(new Set(['m1']))

    // Background catalog refresh must NOT overwrite the dirty draft
    await ctrl.loadCatalog()
    ctrl = renderController()
    expect(ctrl.dirty).toBe(true)
    expect(ctrl.draft).toEqual(new Set(['m1']))

    // Start quota refresh -> quotaBusy=true while saveBusy=false
    const refreshPromise = ctrl.onRefresh()
    ctrl = renderController()
    expect(ctrl.quotaBusy).toBe(true)
    expect(ctrl.saveBusy).toBe(false)
    const quotaBtn = collectElements(QuotaSection({ ctrl })).find((el) => el.type === 'button')
    const saveBtnDuringRefresh = collectElements(ModelChecklistSection({ ctrl }))
      .filter((el) => el.type === 'button')
      .at(-1)
    expect(quotaBtn?.props.disabled).toBe(true)
    expect(saveBtnDuringRefresh?.props.disabled).toBe(false)
    resolveDeferredRefresh?.()
    await refreshPromise
    ctrl = renderController()
    expect(ctrl.quotaBusy).toBe(false)

    // Start save -> saveBusy=true while quotaBusy=false
    const savePromise = ctrl.onSave()
    ctrl = renderController()
    expect(ctrl.saveBusy).toBe(true)
    expect(ctrl.quotaBusy).toBe(false)
    resolveDeferredSave?.()
    await savePromise
    ctrl = renderController()
    expect(ctrl.saveBusy).toBe(false)
    expect(ctrl.dirty).toBe(false)

    // 3) Unmount aborts active AbortSignals
    expect(capturedSignals.length).toBeGreaterThan(0)
    expect(capturedSignals.some((s) => s.aborted)).toBe(false)
    unmountReactHooks()
    expect(capturedSignals.every((s) => s.aborted)).toBe(true)
  })
})
