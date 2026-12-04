/**
 * Data controller hook for the Doubao quota + model settings card.
 *
 * Delegates catalog caching, explicit refresh, and hydrated dirty-locked draft
 * state to `DoubaoCatalogStore`; owns 5-minute quota/stats polling, countdown
 * clock, settings persistence, tool-emulation toggle, and browser re-login.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DOUBAO_ENABLED_MODELS_FIELD,
  DOUBAO_TOOL_EMULATION_FIELD,
  classifyQuotaView,
  enabledModelIdsOf,
  toolEmulationOf,
  type DoubaoAccountState,
  type DoubaoAuthView,
  type DoubaoCatalogView,
  type DoubaoModelEntry,
  type DoubaoQuotaView,
  type DoubaoStatsView,
} from '../shared/index.ts'
import type { Translate } from './locales.ts'
import { useDoubaoCatalogDraft } from './DoubaoCatalogStore.ts'
import {
  fetchAuthState,
  fetchQuota,
  fetchStats,
  fetchStoredSettings,
  persistSettingField,
  postAuthLogin,
  refreshQuota,
  resetStatsRequest,
  type CardTranslate,
} from './card-api.ts'

export const POLL_INTERVAL_MS = 5 * 60 * 1000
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
  quotaBusy: boolean
  saveBusy: boolean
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

function errorMessageOf(error: unknown): string {
  return (error as Error)?.message ?? 'unknown error'
}

export function useQuotaCardController(props: DoubaoCardProps): QuotaCardController {
  const t = (props.t ?? fallbackT) as CardTranslate
  const scope = props.settingsScope

  const mountedRef = useRef(true)
  const unmountAbortRef = useRef<AbortController | null>(null)
  if (unmountAbortRef.current === null) unmountAbortRef.current = new AbortController()
  useEffect(() => {
    mountedRef.current = true
    const ctrl = new AbortController()
    unmountAbortRef.current = ctrl
    return () => {
      mountedRef.current = false
      ctrl.abort()
    }
  }, [])
  const unmountSignal = useCallback((): AbortSignal | undefined => unmountAbortRef.current?.signal, [])

  const [quota, setQuota] = useState<DoubaoQuotaView | undefined>(undefined)
  const [quotaLoading, setQuotaLoading] = useState(true)
  const [quotaFetchError, setQuotaFetchError] = useState<string | null>(null)
  const [quotaBusy, setQuotaBusy] = useState(false)
  const [saveBusy, setSaveBusy] = useState(false)
  const [stats, setStats] = useState<DoubaoStatsView | undefined>(undefined)
  const [statsBusy, setStatsBusy] = useState(false)
  const [settingsRevision, setSettingsRevision] = useState(0)
  const [saved, setSaved] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const scopedValue = useMemo(() => {
    if (scope === undefined) return undefined
    try { return scope.getSnapshot().value } catch { return undefined }
  }, [scope, settingsRevision])

  const [stored, setStored] = useState<unknown>(undefined)
  const [storeError, setStoreError] = useState<string | null>(null)
  const [settingsLoaded, setSettingsLoaded] = useState(false)

  const loadSettings = useCallback(async (): Promise<void> => {
    try {
      const value = await fetchStoredSettings(unmountSignal())
      if (!mountedRef.current) return
      setStored(value)
      setStoreError(null)
      setSettingsLoaded(true)
    } catch (error: unknown) {
      if (!mountedRef.current || unmountSignal()?.aborted) return
      setStoreError(errorMessageOf(error))
      setStored(scope === undefined ? undefined : scopedValue)
      setSettingsLoaded(true)
    }
  }, [scope, scopedValue, unmountSignal])

  useEffect(() => { void loadSettings() }, [loadSettings])

  const configured = stored ?? scopedValue
  const canWrite = stored !== undefined || storeError === null

  useEffect(() => {
    if (scope === undefined) return
    return scope.subscribe(() => setSettingsRevision(value => value + 1))
  }, [scope])

  const onDraftMutated = useCallback((): void => {
    setSaved(false)
    setSaveError(null)
  }, [])

  const {
    catalog,
    catalogBusy,
    models,
    draft,
    enabledCount,
    dirty,
    loadCatalog,
    toggle,
    selectAll,
    selectNone,
    markCommitted,
  } = useDoubaoCatalogDraft({
    configured,
    settingsLoaded,
    mountedRef,
    unmountSignal,
    onDraftMutated,
  })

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

    const loadQuota = async (): Promise<void> => {
      try {
        const quotaView = await fetchQuota(controller.signal)
        if (!alive) return
        setQuota(quotaView)
        setQuotaFetchError(null)
      } catch (error: unknown) {
        if (!alive || controller.signal.aborted) return
        setQuotaFetchError(errorMessageOf(error))
      } finally {
        if (alive && !controller.signal.aborted) setQuotaLoading(false)
      }
    }
    const loadStats = async (): Promise<void> => {
      const statsView = await fetchStats(controller.signal).catch(() => undefined)
      if (alive && statsView !== undefined) setStats(statsView)
    }
    const poll = (): void => {
      if (!hidden()) {
        void loadQuota()
        void loadStats()
      }
    }
    void loadQuota()
    void loadStats()
    const timer = setInterval(poll, POLL_INTERVAL_MS)
    document.addEventListener('visibilitychange', poll)
    return () => {
      alive = false
      controller.abort()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [])

  const onRefresh = useCallback(async (): Promise<void> => {
    setQuotaBusy(true)
    setQuotaLoading(true)
    setQuotaFetchError(null)
    const signal = unmountSignal()
    try {
      const [quotaResult, statsResult] = await Promise.allSettled([
        refreshQuota(signal),
        fetchStats(signal),
      ])
      if (!mountedRef.current) return
      if (quotaResult.status === 'fulfilled') {
        setQuota(quotaResult.value)
        setQuotaFetchError(null)
      } else if (!signal?.aborted) {
        setQuotaFetchError(errorMessageOf(quotaResult.reason))
      }
      if (statsResult.status === 'fulfilled' && statsResult.value !== undefined) {
        setStats(statsResult.value)
      }
    } finally {
      if (mountedRef.current) {
        setQuotaLoading(false)
        setQuotaBusy(false)
      }
    }
  }, [unmountSignal])

  const runStatsAction = useCallback(async (action: (signal?: AbortSignal) => Promise<DoubaoStatsView | undefined>): Promise<void> => {
    setStatsBusy(true)
    try {
      const next = await action(unmountSignal())
      if (mountedRef.current && next !== undefined) setStats(next)
    } catch {
      /* ignore transient stats failures */
    } finally {
      if (mountedRef.current) setStatsBusy(false)
    }
  }, [unmountSignal])

  const onRefreshStats = useCallback(() => runStatsAction(fetchStats), [runStatsAction])
  const onResetStats = useCallback(() => runStatsAction(resetStatsRequest), [runStatsAction])

  const persistField = useCallback(async (field: string, value: unknown): Promise<unknown> => {
    const nextValue = await persistSettingField(field, value, unmountSignal())
    if (mountedRef.current) {
      setStored(nextValue)
      setStoreError(null)
      setSettingsLoaded(true)
    }
    return nextValue
  }, [unmountSignal])

  const onSave = useCallback(async (): Promise<void> => {
    if (draft === undefined) return
    setSaveBusy(true)
    setSaveError(null)
    const ids = [...draft]
    try {
      const committed = enabledModelIdsOf(await persistField(DOUBAO_ENABLED_MODELS_FIELD, ids))
      if (!mountedRef.current) return
      const landed = committed !== undefined && committed.length === ids.length &&
        ids.every(id => committed?.includes(id))
      if (!landed) {
        setSaveError(t('models.saveFailed', { reason: '已写入磁盘，但回读的值与提交的不一致' }))
        return
      }
      markCommitted()
      setSaved(true)
    } catch (error: unknown) {
      if (mountedRef.current && !unmountSignal()?.aborted) {
        setSaveError(t('models.saveFailed', { reason: errorMessageOf(error) }))
      }
    } finally {
      if (mountedRef.current) setSaveBusy(false)
    }
  }, [persistField, draft, markCommitted, t, unmountSignal])

  const toolsOn = toolEmulationOf(configured)
  const [toolsError, setToolsError] = useState<string | null>(null)
  const onToggleTools = useCallback(async (next: boolean): Promise<void> => {
    setToolsError(null)
    try {
      const committed = toolEmulationOf(await persistField(DOUBAO_TOOL_EMULATION_FIELD, next))
      if (mountedRef.current && committed !== next) {
        setToolsError(t('models.saveFailed', { reason: '已写入磁盘，但回读的值与提交的不一致' }))
      }
    } catch (error: unknown) {
      if (mountedRef.current && !unmountSignal()?.aborted) {
        setToolsError(t('models.saveFailed', { reason: errorMessageOf(error) }))
      }
    }
  }, [persistField, t, unmountSignal])

  const [auth, setAuth] = useState<DoubaoAuthView | undefined>(undefined)
  const [authLoading, setAuthLoading] = useState(true)
  const [authBusy, setAuthBusy] = useState(false)
  const [authError, setAuthError] = useState<string | null>(null)

  const loadAuth = useCallback(async (): Promise<void> => {
    try {
      const nextAuth = await fetchAuthState(unmountSignal())
      if (!mountedRef.current) return
      setAuth(nextAuth)
      setAuthError(null)
    } catch (error: unknown) {
      if (mountedRef.current && !unmountSignal()?.aborted) {
        setAuthError(errorMessageOf(error))
      }
    } finally {
      if (mountedRef.current) setAuthLoading(false)
    }
  }, [unmountSignal])

  useEffect(() => { void loadAuth() }, [loadAuth])

  const relogin = useCallback(async (): Promise<void> => {
    setAuthError(null)
    setAuthBusy(true)
    try {
      const view = await postAuthLogin(unmountSignal())
      if (!mountedRef.current) return
      setAuth(view)
      if (!view.ok || !view.signedIn) {
        setAuthError(t('auth.loginFailed', { reason: view.detail ?? 'unknown error' }))
      } else {
        void onRefresh()
      }
    } catch (error: unknown) {
      if (mountedRef.current && !unmountSignal()?.aborted) {
        setAuthError(t('auth.loginFailed', { reason: errorMessageOf(error) }))
      }
    } finally {
      if (mountedRef.current) setAuthBusy(false)
    }
  }, [onRefresh, t, unmountSignal])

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
    t, now, quota, quotaFetchError, quotaFailure,
    busy: quotaBusy || saveBusy, quotaBusy, saveBusy,
    stats, statsBusy, catalog, catalogBusy, models, draft,
    enabledCount, dirty, saved, saveError, canWrite, toolsOn, toolsError,
    auth, authLoading, authBusy, authError, state, stateText, stateTone,
    onRefresh, onRefreshStats, onResetStats, loadCatalog,
    toggle, selectAll, selectNone, onSave, onToggleTools, relogin,
  }
}
