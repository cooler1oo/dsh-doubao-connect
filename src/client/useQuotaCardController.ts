/**
 * Data controller hook for the Doubao quota + model settings card.
 *
 * Owns polling, countdown clock, settings persistence, catalog draft state,
 * tool-emulation toggle, and browser re-login flow. View components receive a
 * plain read-only state object and action callbacks.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  DOUBAO_ENABLED_MODELS_FIELD,
  DOUBAO_TOOL_EMULATION_FIELD,
  classifyQuotaView,
  enabledModelIdsOf,
  toolEmulationOf,
} from './contract.ts'
import type {
  DoubaoAccountState,
  DoubaoAuthView,
  DoubaoCatalogView,
  DoubaoModelEntry,
  DoubaoQuotaView,
  DoubaoStatsView,
} from './contract.ts'
import type { Translate } from './locales.ts'
import { setDoubaoCatalogSnapshot } from './DoubaoCatalogStore.ts'
import {
  fetchAuthState,
  fetchCatalog,
  fetchQuota,
  fetchStats,
  fetchStoredSettings,
  persistSettingField,
  postAuthLogin,
  refreshQuota,
  resetStatsRequest,
  type CardTranslate,
} from './card-api.ts'

const POLL_INTERVAL_MS = 30 * 1000
const TICK_MS = 1000

export interface DoubaoCardInjected {
  t: Translate
  settingsScope?: {
    getSnapshot(): { status: string; value?: unknown; writable: boolean }
    subscribe(listener: () => void): () => void
    set(field: string, value: unknown): Promise<boolean | void>
  }
}

export type DoubaoCardProps = Partial<DoubaoCardInjected> & { view?: string }

const fallbackT: CardTranslate = key => key

export interface QuotaCardController {
  t: CardTranslate
  now: number
  quota: DoubaoQuotaView | undefined
  quotaFetchError: string | null
  quotaFailure: string | null
  busy: boolean
  stats: DoubaoStatsView | undefined
  statsBusy: boolean
  catalog: DoubaoCatalogView | undefined
  catalogBusy: boolean
  models: readonly DoubaoModelEntry[]
  draft: Set<string> | undefined
  enabledCount: number
  dirty: boolean
  saved: boolean
  saveError: string | null
  canWrite: boolean
  toolsOn: boolean
  toolsError: string | null
  auth: DoubaoAuthView | undefined
  authLoading: boolean
  authBusy: boolean
  authError: string | null
  state: DoubaoAccountState
  stateText: string
  stateTone: string
  onRefresh: () => Promise<void>
  onRefreshStats: () => Promise<void>
  onResetStats: () => Promise<void>
  loadCatalog: () => Promise<void>
  toggle: (id: string) => void
  selectAll: () => void
  selectNone: () => void
  onSave: () => Promise<void>
  onToggleTools: (next: boolean) => Promise<void>
  relogin: () => Promise<void>
}

export function useQuotaCardController(props: DoubaoCardProps): QuotaCardController {
  const t = (props.t ?? fallbackT) as CardTranslate
  const scope = props.settingsScope

  const [quota, setQuota] = useState<DoubaoQuotaView | undefined>(undefined)
  const [quotaLoading, setQuotaLoading] = useState(true)
  const [quotaFetchError, setQuotaFetchError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [stats, setStats] = useState<DoubaoStatsView | undefined>(undefined)
  const [statsBusy, setStatsBusy] = useState(false)
  const [catalog, setCatalog] = useState<DoubaoCatalogView | undefined>(undefined)
  const [catalogBusy, setCatalogBusy] = useState(false)
  const [settingsRevision, setSettingsRevision] = useState(0)
  const [saved, setSaved] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const scopedValue = useMemo(() => {
    if (scope === undefined) return undefined
    try {
      return scope.getSnapshot().value
    } catch {
      return undefined
    }
  }, [scope, settingsRevision])

  const [stored, setStored] = useState<unknown>(undefined)
  const [storeError, setStoreError] = useState<string | null>(null)

  const loadSettings = useCallback(async (): Promise<void> => {
    try {
      const value = await fetchStoredSettings()
      setStored(value)
      setStoreError(null)
    } catch (error: unknown) {
      setStoreError((error as Error)?.message ?? 'unknown error')
      setStored(scope === undefined ? undefined : scopedValue)
    }
  }, [scope, scopedValue])

  useEffect(() => { void loadSettings() }, [loadSettings])

  const configured = stored ?? scopedValue
  const canWrite = stored !== undefined || storeError === null

  useEffect(() => {
    if (scope === undefined) return
    return scope.subscribe(() => setSettingsRevision(value => value + 1))
  }, [scope])

  const [now, setNow] = useState<number>(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    const hidden = (): boolean =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden'

    const loadQuota = async (force: boolean): Promise<void> => {
      try {
        const quotaView = await (force ? refreshQuota(controller.signal) : fetchQuota(controller.signal))
        if (!alive) return
        setQuota(quotaView)
        setQuotaFetchError(null)
      } catch (error: unknown) {
        if (!alive || controller.signal.aborted) return
        setQuotaFetchError((error as Error)?.message ?? 'unknown error')
      } finally {
        if (alive && !controller.signal.aborted) setQuotaLoading(false)
      }
    }
    const loadStats = async (): Promise<void> => {
      const statsView = await fetchStats(controller.signal).catch(() => undefined)
      if (alive && statsView !== undefined) setStats(statsView)
    }
    void loadQuota(false)
    void loadStats()
    const timer = setInterval(() => {
      if (!hidden()) {
        void loadQuota(true)
        void loadStats()
      }
    }, POLL_INTERVAL_MS)
    const onVisible = (): void => {
      if (!hidden()) {
        void loadQuota(true)
        void loadStats()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      controller.abort()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  const onRefresh = useCallback(async (): Promise<void> => {
    setBusy(true)
    setQuotaLoading(true)
    setQuotaFetchError(null)
    try {
      const [quotaResult, statsResult] = await Promise.allSettled([
        refreshQuota(),
        fetchStats(),
      ])
      if (quotaResult.status === 'fulfilled') {
        setQuota(quotaResult.value)
        setQuotaFetchError(null)
      } else {
        setQuotaFetchError((quotaResult.reason as Error)?.message ?? 'unknown error')
      }
      if (statsResult.status === 'fulfilled' && statsResult.value !== undefined) {
        setStats(statsResult.value)
      }
    } finally {
      setQuotaLoading(false)
      setBusy(false)
    }
  }, [])

  const onRefreshStats = useCallback(async (): Promise<void> => {
    setStatsBusy(true)
    try {
      const next = await fetchStats()
      if (next !== undefined) setStats(next)
    } catch {
      /* ignore transient read failures */
    } finally {
      setStatsBusy(false)
    }
  }, [])

  const onResetStats = useCallback(async (): Promise<void> => {
    setStatsBusy(true)
    try {
      const next = await resetStatsRequest()
      if (next !== undefined) setStats(next)
    } catch {
      /* ignore transient write failures */
    } finally {
      setStatsBusy(false)
    }
  }, [])

  const loadCatalog = useCallback(async (): Promise<void> => {
    setCatalogBusy(true)
    try {
      const nextCatalog = await fetchCatalog(new AbortController().signal)
      setCatalog(nextCatalog)
      setDoubaoCatalogSnapshot(nextCatalog)
    } catch {
      setCatalog(undefined)
    } finally {
      setCatalogBusy(false)
    }
  }, [])

  useEffect(() => { void loadCatalog() }, [loadCatalog])

  const [draft, setDraft] = useState<Set<string> | undefined>(undefined)

  useEffect(() => {
    const models = catalog?.models
    if (models === undefined || models.length === 0) {
      setDraft(undefined)
      return
    }
    const savedIds = enabledModelIdsOf(configured)
    setDraft(new Set(savedIds ?? models.map(model => model.id)))
  }, [catalog, configured])

  const models: readonly DoubaoModelEntry[] = catalog?.models ?? []
  const enabledCount = draft === undefined ? 0 : draft.size

  const dirty = useMemo(() => {
    if (draft === undefined) return false
    const savedIds = enabledModelIdsOf(configured)
    const base = new Set(savedIds ?? models.map(model => model.id))
    if (base.size !== draft.size) return true
    for (const id of base) if (!draft.has(id)) return true
    return false
  }, [draft, configured, models])

  const toggle = useCallback((id: string): void => {
    setDraft(current => {
      const next = new Set(current ?? [])
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    setSaved(false)
    setSaveError(null)
  }, [])

  const selectAll = useCallback((): void => {
    setDraft(new Set(models.map(model => model.id)))
    setSaved(false)
    setSaveError(null)
  }, [models])

  const selectNone = useCallback((): void => {
    setDraft(new Set())
    setSaved(false)
    setSaveError(null)
  }, [])

  const persistField = useCallback(async (field: string, value: unknown): Promise<unknown> => {
    const nextValue = await persistSettingField(field, value)
    setStored(nextValue)
    setStoreError(null)
    return nextValue
  }, [])

  const onSave = useCallback(async (): Promise<void> => {
    if (draft === undefined) return
    setBusy(true)
    setSaveError(null)
    const ids = [...draft]
    try {
      const committed = enabledModelIdsOf(await persistField(DOUBAO_ENABLED_MODELS_FIELD, ids))
      const landed = committed !== undefined && committed.length === ids.length &&
        ids.every(id => committed?.includes(id))
      if (!landed) {
        setSaveError(t('models.saveFailed', { reason: '已写入磁盘，但回读的值与提交的不一致' }))
        return
      }
      setSaved(true)
    } catch (error: unknown) {
      setSaveError(t('models.saveFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
    } finally {
      setBusy(false)
    }
  }, [persistField, draft, t])

  const toolsOn = toolEmulationOf(configured)
  const [toolsError, setToolsError] = useState<string | null>(null)
  const onToggleTools = useCallback(async (next: boolean): Promise<void> => {
    setToolsError(null)
    try {
      const committed = toolEmulationOf(await persistField(DOUBAO_TOOL_EMULATION_FIELD, next))
      if (committed !== next) {
        setToolsError(t('models.saveFailed', { reason: '已写入磁盘，但回读的值与提交的不一致' }))
      }
    } catch (error: unknown) {
      setToolsError(t('models.saveFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
    }
  }, [persistField, t])

  const [auth, setAuth] = useState<DoubaoAuthView | undefined>(undefined)
  const [authLoading, setAuthLoading] = useState(true)
  const [authBusy, setAuthBusy] = useState(false)
  const [authError, setAuthError] = useState<string | null>(null)

  const loadAuth = useCallback(async (): Promise<void> => {
    try {
      setAuth(await fetchAuthState())
      setAuthError(null)
    } catch (error: unknown) {
      setAuthError((error as Error)?.message ?? 'unknown error')
    } finally {
      setAuthLoading(false)
    }
  }, [])

  useEffect(() => { void loadAuth() }, [loadAuth])

  const relogin = useCallback(async (): Promise<void> => {
    setAuthError(null)
    setAuthBusy(true)
    try {
      const view = await postAuthLogin()
      setAuth(view)
      if (!view.signedIn) {
        setAuthError(t('auth.loginFailed', { reason: view.detail ?? 'unknown error' }))
      } else {
        void onRefresh()
      }
    } catch (error: unknown) {
      setAuthError(t('auth.loginFailed', { reason: (error as Error)?.message ?? 'unknown error' }))
    } finally {
      setAuthBusy(false)
    }
  }, [onRefresh, t])

  const state: DoubaoAccountState = classifyQuotaView(quota, {
    loading: quotaLoading && quota === undefined,
    auth,
    routeError: quotaFetchError,
  })
  const stateText = t(`account.${state}`)
  const stateTone = state === 'ok' || state === 'loading'
    ? ''
    : state === 'exhausted' || state === 'network' ? ' dbq-bad' : ' dbq-warn'
  const quotaFailure = quotaFetchError ?? quota?.error ?? null

  return {
    t,
    now,
    quota,
    quotaFetchError,
    quotaFailure,
    busy,
    stats,
    statsBusy,
    catalog,
    catalogBusy,
    models,
    draft,
    enabledCount,
    dirty,
    saved,
    saveError,
    canWrite,
    toolsOn,
    toolsError,
    auth,
    authLoading,
    authBusy,
    authError,
    state,
    stateText,
    stateTone,
    onRefresh,
    onRefreshStats,
    onResetStats,
    loadCatalog,
    toggle,
    selectAll,
    selectNone,
    onSave,
    onToggleTools,
    relogin,
  }
}
