/**
 * Shared client-side store for the Doubao model catalog, active trigger mirror,
 * and hydrated model-selection draft state.
 *
 * Fetches `DOUBAO_CATALOG_PATH` lazily on mount via cached `GET`, throttles
 * background refreshes on focus/visibility/interval (`GET`), and sends
 * `POST` with the write header only on explicit user refresh (`force = true`).
 * Exposes `useSyncExternalStore` hooks so both the Settings card and composer
 * controls share a single source of truth.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  DOUBAO_CATALOG_PATH,
  DOUBAO_WRITE_HEADER,
  enabledModelIdsOf,
  type DoubaoCatalogView,
  type DoubaoModelEntry,
} from '../shared/index.ts'

const REFRESH_INTERVAL_MS = 60_000
const MIN_FOCUS_REFRESH_GAP_MS = 15_000

const listeners = new Set<() => void>()
let catalogSnapshot: DoubaoCatalogView | undefined
let inflightGet: Promise<void> | undefined
let inflightPost: Promise<void> | undefined
let requestSeq = 0
let appliedSeq = 0
let lastFetchedAt = 0
let intervalTimer: ReturnType<typeof setInterval> | undefined
let listenersAttached = false

/** Active Doubao selection reported by `conversation.input.model.label` (`placement: "trigger"`). */
export interface ObservedModelSelection {
  provider: string
  model: string
}

const triggerBySession = new Map<string, ObservedModelSelection>()
const triggerListeners = new Set<() => void>()

function emitCatalog(): void {
  for (const listener of listeners) listener()
}

function emitTrigger(): void {
  for (const listener of triggerListeners) listener()
}

export function isDoubaoProviderId(providerId: string | undefined): boolean {
  return typeof providerId === 'string' && /doubao/i.test(providerId)
}

export function normalizeDoubaoModelId(modelId: string | undefined): string | undefined {
  if (typeof modelId !== 'string') return undefined
  const trimmed = modelId.trim()
  if (trimmed === '') return undefined
  return trimmed.replace(/^doubao\//i, '')
}

export function findCatalogModelEntry(
  catalog: DoubaoCatalogView | undefined,
  modelId: string | undefined,
): DoubaoModelEntry | undefined {
  if (catalog === undefined || !catalog.ok) return undefined
  const normalized = normalizeDoubaoModelId(modelId)
  if (normalized === undefined) return undefined
  return catalog.models.find((entry) => entry.id === normalized || entry.id === modelId)
}

export function resolveClientText(
  value: unknown,
  hostResolveText?: (text: unknown) => string,
): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined || typeof value !== 'object') return ''
  if (hostResolveText !== undefined) {
    try {
      const resolved = hostResolveText(value)
      if (typeof resolved === 'string' && resolved !== '') return resolved
    } catch {
      /* fall through to local map resolution */
    }
  }
  const dict = value as Record<string, unknown>
  const lang = typeof navigator !== 'undefined' && typeof navigator.language === 'string'
    ? navigator.language.toLowerCase()
    : 'en'
  const candidates = lang.startsWith('zh')
    ? ['zh', 'zh-CN', 'zh-Hans', 'en']
    : [lang, lang.split('-')[0] ?? '', 'en', 'zh']
  for (const key of candidates) {
    if (key && typeof dict[key] === 'string' && dict[key] !== '') return dict[key]
  }
  for (const entry of Object.values(dict)) {
    if (typeof entry === 'string' && entry !== '') return entry
  }
  return ''
}

function raceWithCallerSignal(task: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return task
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = (): void => { resolve() }
    signal.addEventListener('abort', onAbort, { once: true })
    void task.finally(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    })
  })
}

export async function refreshDoubaoCatalog(force = false, signal?: AbortSignal): Promise<void> {
  if (typeof fetch !== 'function') return
  const now = Date.now()
  if (!force) {
    if (now - lastFetchedAt < MIN_FOCUS_REFRESH_GAP_MS && catalogSnapshot !== undefined) {
      return
    }
    if (inflightPost !== undefined) return raceWithCallerSignal(inflightPost, signal)
    if (inflightGet !== undefined) return raceWithCallerSignal(inflightGet, signal)
  } else if (inflightPost !== undefined) {
    return raceWithCallerSignal(inflightPost, signal)
  }

  const seq = ++requestSeq
  const method = force ? 'POST' : 'GET'
  const headers: Record<string, string> = force
    ? { accept: 'application/json', [DOUBAO_WRITE_HEADER]: '1' }
    : { accept: 'application/json' }

  const run = async (): Promise<void> => {
    try {
      const response = await fetch(DOUBAO_CATALOG_PATH, {
        method,
        credentials: 'same-origin',
        headers,
      })
      if (!response.ok) return
      const parsed = (await response.json()) as DoubaoCatalogView
      if (seq < appliedSeq) return
      appliedSeq = seq
      catalogSnapshot = parsed
      lastFetchedAt = Date.now()
      emitCatalog()
    } catch {
      /* leave prior snapshot intact on transient errors */
    }
  }

  const task = run().finally(() => {
    if (force) {
      if (inflightPost === task) inflightPost = undefined
    } else if (inflightGet === task) {
      inflightGet = undefined
    }
  })

  if (force) {
    inflightPost = task
  } else {
    inflightGet = task
  }
  return raceWithCallerSignal(task, signal)
}

export function setDoubaoCatalogSnapshot(next: DoubaoCatalogView | undefined): void {
  appliedSeq = ++requestSeq
  catalogSnapshot = next
  lastFetchedAt = next === undefined ? 0 : Date.now()
  emitCatalog()
}

function handleWindowActive(): void {
  if (typeof document !== 'undefined' && document.hidden) return
  void refreshDoubaoCatalog(false)
}

function startPollingIfNeeded(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  if (intervalTimer === undefined) {
    intervalTimer = setInterval(() => {
      if (!document.hidden) void refreshDoubaoCatalog(false)
    }, REFRESH_INTERVAL_MS)
  }
  if (!listenersAttached) {
    listenersAttached = true
    window.addEventListener('focus', handleWindowActive)
    document.addEventListener('visibilitychange', handleWindowActive)
  }
}

function stopPollingIfUnused(): void {
  if (listeners.size > 0) return
  if (intervalTimer !== undefined) {
    clearInterval(intervalTimer)
    intervalTimer = undefined
  }
  if (listenersAttached && typeof window !== 'undefined' && typeof document !== 'undefined') {
    listenersAttached = false
    window.removeEventListener('focus', handleWindowActive)
    document.removeEventListener('visibilitychange', handleWindowActive)
  }
}

function subscribeCatalog(listener: () => void): () => void {
  listeners.add(listener)
  startPollingIfNeeded()
  if (catalogSnapshot === undefined) {
    void refreshDoubaoCatalog(false)
  }
  return () => {
    listeners.delete(listener)
    stopPollingIfUnused()
  }
}

function getCatalogSnapshot(): DoubaoCatalogView | undefined {
  return catalogSnapshot
}

export function useDoubaoCatalog(): DoubaoCatalogView | undefined {
  return useSyncExternalStore(subscribeCatalog, getCatalogSnapshot, getCatalogSnapshot)
}

export interface DoubaoCatalogDraftState {
  catalog: DoubaoCatalogView | undefined
  catalogBusy: boolean
  models: readonly DoubaoModelEntry[]
  draft: Set<string> | undefined
  enabledCount: number
  dirty: boolean
  loadCatalog: () => Promise<void>
  toggle: (id: string) => void
  selectAll: () => void
  selectNone: () => void
  markCommitted: () => void
}

/**
 * Shared Settings checklist draft hook backed by `DoubaoCatalogStore`.
 *
 * Waits for initial settings hydration (`settingsLoaded`) before locking
 * `dirtyRef`, preventing `/catalog` resolving before `/__save` from falsely
 * marking the unhydrated draft dirty.
 */
export function useDoubaoCatalogDraft(options: {
  configured: unknown
  settingsLoaded: boolean
  mountedRef: { current: boolean }
  unmountSignal: () => AbortSignal | undefined
  onDraftMutated: () => void
}): DoubaoCatalogDraftState {
  const { configured, settingsLoaded, mountedRef, unmountSignal, onDraftMutated } = options
  const catalog = useDoubaoCatalog()
  const [catalogBusy, setCatalogBusy] = useState(false)
  const [draft, setDraft] = useState<Set<string> | undefined>(undefined)
  const models: readonly DoubaoModelEntry[] = catalog?.models ?? []
  const hydratedRef = useRef(false)
  const userEditedRef = useRef(false)

  const dirty = useMemo(() => {
    if (!settingsLoaded || !hydratedRef.current || draft === undefined) return false
    const savedIds = enabledModelIdsOf(configured)
    const base = new Set(savedIds ?? models.map((model) => model.id))
    if (base.size !== draft.size) return true
    for (const id of base) if (!draft.has(id)) return true
    return false
  }, [settingsLoaded, draft, configured, models])

  const dirtyRef = useRef(false)
  dirtyRef.current = hydratedRef.current && userEditedRef.current && dirty

  useEffect(() => {
    if (!settingsLoaded) return
    const nextModels = catalog?.models
    if (nextModels === undefined || nextModels.length === 0) {
      if (!dirtyRef.current) setDraft(undefined)
      return
    }
    if (dirtyRef.current) return
    hydratedRef.current = true
    const savedIds = enabledModelIdsOf(configured)
    setDraft(new Set(savedIds ?? nextModels.map((model) => model.id)))
  }, [catalog, configured, settingsLoaded])

  const loadCatalog = useCallback(async (): Promise<void> => {
    setCatalogBusy(true)
    try {
      await refreshDoubaoCatalog(true, unmountSignal())
    } finally {
      if (mountedRef.current) setCatalogBusy(false)
    }
  }, [mountedRef, unmountSignal])

  const toggle = useCallback((id: string): void => {
    userEditedRef.current = true
    setDraft((current) => {
      const next = new Set(current ?? [])
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    onDraftMutated()
  }, [onDraftMutated])

  const selectAll = useCallback((): void => {
    userEditedRef.current = true
    setDraft(new Set(models.map((model) => model.id)))
    onDraftMutated()
  }, [models, onDraftMutated])

  const selectNone = useCallback((): void => {
    userEditedRef.current = true
    setDraft(new Set())
    onDraftMutated()
  }, [onDraftMutated])

  const markCommitted = useCallback((): void => {
    userEditedRef.current = false
    dirtyRef.current = false
  }, [])

  return {
    catalog,
    catalogBusy,
    models,
    draft,
    enabledCount: draft === undefined ? 0 : draft.size,
    dirty,
    loadCatalog,
    toggle,
    selectAll,
    selectNone,
    markCommitted,
  }
}

export function recordObservedTriggerModel(
  sessionId: string | undefined,
  selection: ObservedModelSelection,
): void {
  const key = sessionId ?? '__default__'
  const prev = triggerBySession.get(key)
  if (prev?.provider === selection.provider && prev?.model === selection.model) return
  triggerBySession.set(key, selection)
  emitTrigger()
}

export function getObservedTriggerModel(
  sessionId: string | undefined,
): ObservedModelSelection | undefined {
  return triggerBySession.get(sessionId ?? '__default__')
}

function subscribeTrigger(listener: () => void): () => void {
  triggerListeners.add(listener)
  return () => {
    triggerListeners.delete(listener)
  }
}

export function resetCatalogStoreForTests(): void {
  listeners.clear()
  triggerListeners.clear()
  stopPollingIfUnused()
  listenersAttached = false
  catalogSnapshot = undefined
  lastFetchedAt = 0
  inflightGet = undefined
  inflightPost = undefined
  requestSeq = 0
  appliedSeq = 0
  triggerBySession.clear()
}

export function useObservedTriggerModel(
  sessionId: string | undefined,
): ObservedModelSelection | undefined {
  return useSyncExternalStore(
    subscribeTrigger,
    () => getObservedTriggerModel(sessionId),
    () => getObservedTriggerModel(sessionId),
  )
}
