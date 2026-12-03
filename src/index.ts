/**
 * DSH Connect Doubao — sole composition root and Cordis plugin entrypoint.
 *
 * Assembles the loopback shim, pi-ai adapter, model discovery, settings
 * presentation, and loopback web routes from the four-layer architecture
 * (`shared <- domain <- infra <- app`).
 *
 * @module dsh-doubao-connect
 */
import type { DoubaoSharedSettings } from './shared/index.ts'
import {
  DOUBAO_AUTH_PATH,
  DOUBAO_CATALOG_PATH,
  DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_STATS_PATH,
} from './shared/index.ts'
import {
  DOUBAO_CONTEXT_WINDOW,
  DOUBAO_MAX_TOKENS,
  DOUBAO_PROVIDER,
  DOUBAO_PROVIDER_DISPLAY_NAME,
  enabledModelsOf,
  inputModalitiesOf,
} from './domain/catalog/index.ts'
import { DoubaoStatsTracker, type DoubaoStatsView } from './domain/stats/index.ts'
import {
  AccountSession,
  SingleAccountSessionProvider,
  setProfileOverride,
} from './infra/account/index.ts'
import { liveModels, refreshDiscovery } from './infra/discovery/index.ts'
import { readStoredSettings, withStoredSettings, writeStoredSetting } from './infra/settings/index.ts'
import { createDoubaoAdapter, DOUBAO_STREAM_IDLE_TIMEOUT_MS } from './app/adapter/index.ts'
import type { HostAttachmentsService, HostBridge } from './app/host-bridge.ts'
import { createDoubaoShim, type DoubaoShim } from './app/shim/index.ts'
import {
  Config,
  effectiveIds,
  profileDirOf,
  registerDoubaoAuthRoute,
  registerDoubaoCatalogRoute,
  registerDoubaoQuotaRoute,
  registerDoubaoSaveRoute,
  registerDoubaoStatsRoute,
  toolEmulationOf,
  type DoubaoAuthView,
  type DoubaoCatalogView,
  type DoubaoQuotaView,
  type DoubaoSettings,
  type WebServerLike,
} from './app/status/index.ts'

export const PLUGIN_ID = 'dsh-doubao-connect'
export const PLUGIN_NAME = 'DSH Connect Doubao'

/** Cordis plugin name — must match the Loader entry id so settings resolve. */
export const name = PLUGIN_ID

/** Services required before the provider may register. */
export const inject = ['llm']

/** Documented fallback settings namespace for hosts that expose no entry id. */
export const DOUBAO_SETTINGS_NS = 'llm:dsh-doubao-connect'

/** Diagnostic trail for the settings-presentation registration. */
export const presentationDiag: {
  injectRan?: boolean
  hasSettings?: boolean
  hasFiber?: boolean
  effectRan?: boolean
  configureRan?: boolean
  error?: string
  editorEntries?: string[]
  editorError?: string
  fiberEntryId?: string
  settingsNs?: string
} = {}

// Narrow public contract re-exports (no `export *`, ADR-0003).
export {
  Config,
  DOUBAO_AUTH_PATH,
  DOUBAO_CATALOG_PATH,
  DOUBAO_PROVIDER,
  DOUBAO_PROVIDER_DISPLAY_NAME,
  DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_STATS_PATH,
  DOUBAO_STREAM_IDLE_TIMEOUT_MS,
  type DoubaoAuthView,
  type DoubaoCatalogView,
  type DoubaoQuotaView,
  type DoubaoSettings,
  type DoubaoSharedSettings,
  type DoubaoShim,
  type DoubaoStatsView,
  type WebServerLike,
}

export type DoubaoAdapterRelease = (() => void) & { replace?: (ids: string[]) => void }

export interface DoubaoPluginContext {
  llm: {
    registerAdapter(ids: string[], adapter: unknown): DoubaoAdapterRelease
    registerConfigurableProviders(entries: Array<{
      provider: string
      displayName: string
      settingsNs: string
      settingsPath: string[]
      declared: boolean
    }>): () => void
    registerModelDiscovery(
      ns: string,
      fn: (request: { provider?: string }) => Promise<Array<{
        id: string
        name: string
        contextWindow: number
        maxTokens: number
        inputModalities: ('text' | 'image')[]
      }>>,
    ): () => void
  }
  inject(names: string[], apply: (webCtx: never) => void): void
  on(name: string, listener: (config?: DoubaoSettings) => void): unknown
  effect(fn: () => (() => void) | void): void
  logger: { error(message: string, error?: unknown): void; warn?(message: string, error?: unknown): void }
  get?(name: string): unknown
}

/** Resolve the exact namespace the Host serves this plugin's config under. */
export function settingsNamespaceOf(ctx: unknown): string {
  const entry = (ctx as { fiber?: { entry?: { options?: { id?: string } } } }).fiber?.entry
  return entry?.options?.id ?? PLUGIN_ID
}

/**
 * Wire the provider, settings presentation, and loopback web routes.
 */
export function apply(
  ctx: DoubaoPluginContext,
  config: DoubaoSettings = { enabledModelIds: [], toolEmulation: true, profileDir: '' },
): void {
  let shim: ReturnType<typeof createDoubaoShim> | undefined
  let adapterRelease: DoubaoAdapterRelease | undefined
  let directoryRelease: (() => void) | undefined
  let discoveryRelease: (() => void) | undefined
  let disposed = false

  const settingsNs = settingsNamespaceOf(ctx)
  let current: DoubaoSharedSettings = withStoredSettings(config)

  setProfileOverride(profileDirOf(current))

  let notifyAdapters = (): void => {}
  const stats = new DoubaoStatsTracker()
  const sessionProvider = new SingleAccountSessionProvider(new AccountSession())

  const hostBridge: HostBridge = {
    getLiveModels: liveModels,
    getEnabledModelIds: () => effectiveIds(current),
    isToolEmulationEnabled: () => toolEmulationOf(current),
    resolveAttachments: () => {
      const svc = ctx.get?.('attachments')
      return (typeof svc === 'object' && svc !== null ? svc : undefined) as HostAttachmentsService
    },
    resolveProcessPath: (hostPath) => {
      const fsService = ctx.get?.('fs') as { processPathFromHostPath?: (p: string) => string | undefined } | undefined
      return fsService?.processPathFromHostPath?.(hostPath)
    },
  }

  try {
    shim = createDoubaoShim({
      hostBridge,
      sessionProvider,
      stats,
    })
    let invalidateAdapter: (() => void) | undefined
    notifyAdapters = (): void => {
      if (disposed) return
      invalidateAdapter?.()
      try {
        adapterRelease?.replace?.([DOUBAO_PROVIDER])
      } catch {
        /* registration may have already been disposed */
      }
    }
    const { adapter, invalidate, setEnabledModelIds } = createDoubaoAdapter({
      shim,
      hostBridge,
      onBaseUrlReady: notifyAdapters,
    })
    invalidateAdapter = invalidate

    adapterRelease = ctx.llm.registerAdapter([DOUBAO_PROVIDER], adapter)
    directoryRelease = ctx.llm.registerConfigurableProviders([
      {
        provider: DOUBAO_PROVIDER,
        displayName: DOUBAO_PROVIDER_DISPLAY_NAME,
        settingsNs,
        settingsPath: [],
        declared: false,
      },
    ])

    ctx.effect(() => () => {
      disposed = true
      adapterRelease?.()
      directoryRelease?.()
      discoveryRelease?.()
      void shim?.close()
      shim = undefined
    })

    invalidate()

    void refreshDiscovery({ session: sessionProvider.getPrimary() }).then(() => {
      notifyAdapters()
    }).catch(() => {})

    try {
      discoveryRelease = ctx.llm.registerModelDiscovery(settingsNs, async (request) => {
        if (request.provider !== undefined && request.provider !== DOUBAO_PROVIDER) return []
        const catalog = await refreshDiscovery({ session: sessionProvider.getPrimary() })
        return enabledModelsOf(effectiveIds(current), catalog).map(model => ({
          id: model.id,
          name: model.name,
          contextWindow: DOUBAO_CONTEXT_WINDOW,
          maxTokens: DOUBAO_MAX_TOKENS,
          inputModalities: inputModalitiesOf(model),
        }))
      })
    } catch (error: unknown) {
      ctx.logger.error('dsh-doubao-connect: model discovery registration failed', error)
    }

    const presentationOwner = (ctx as unknown as { fiber?: unknown }).fiber
    try {
      if (typeof ctx.inject === 'function') {
        ctx.inject(['settings'], (settingsCtx: never) => {
          const child = settingsCtx as unknown as {
            settings?: { configure(presentation: { auto?: boolean }, owner?: unknown): () => void }
            effect?: (fn: () => unknown) => unknown
          }
          presentationDiag.injectRan = true
          presentationDiag.hasSettings = child.settings !== undefined
          presentationDiag.hasFiber = presentationOwner !== undefined
          presentationDiag.fiberEntryId = String(
            (presentationOwner as { entry?: { options?: { id?: unknown } } } | undefined)?.entry?.options?.id,
          )
          presentationDiag.settingsNs = settingsNs
          const settings = child.settings
          if (settings === undefined || typeof settings.configure !== 'function') return
          const claim = (): unknown => {
            presentationDiag.effectRan = true
            const dispose = settings.configure({ auto: false }, presentationOwner)
            presentationDiag.configureRan = true
            return dispose
          }
          if (typeof child.effect === 'function') child.effect.call(settingsCtx, claim)
          else claim()
        })

        ctx.inject(['configEditor'], (editorCtx: never) => {
          try {
            const editor = editorCtx as unknown as {
              configEditor?: {
                entries?: () => Array<{
                  options?: { id?: unknown }
                  fiber?: { state?: unknown; runtime?: { Config?: unknown } }
                }>
              }
            }
            const rows = typeof editor.configEditor?.entries === 'function' ? editor.configEditor.entries() : undefined
            if (rows === undefined) {
              presentationDiag.editorError = 'configEditor present but no entries()'
              return
            }
            presentationDiag.editorEntries = rows.map(row => {
              const runtime = row.fiber?.runtime as { Config?: unknown } | null | undefined
              const cfg = runtime?.Config as { toJSON?: unknown } | undefined
              const ours = String(row.options?.id) === PLUGIN_ID ? ':ours' : ''
              return `${String(row.options?.id)}@${String(row.fiber?.state)}${cfg === undefined ? ':noschema' : ':schema'}${ours}`
            })
          } catch (error: unknown) {
            presentationDiag.editorError = (error as Error)?.message ?? String(error)
          }
        })
      }
    } catch (error: unknown) {
      presentationDiag.error = (error as Error)?.message ?? String(error)
      ctx.logger.error('dsh-doubao-connect: settings presentation registration failed', error)
    }

    const onSettingsChanged = (next?: DoubaoSharedSettings): void => {
      if (next !== undefined) current = withStoredSettings(next)
      setProfileOverride(profileDirOf(current))
      setEnabledModelIds(effectiveIds(current))
      notifyAdapters()
    }
    try {
      ;(ctx as unknown as { on(name: string, listener: () => void): unknown })
        .on('loader/volatile-update', onSettingsChanged)
    } catch { /* event absent on this host line */ }

    ctx.inject(['webServer'], (webCtx) => {
      try {
        const disposeQuota = registerDoubaoQuotaRoute(webCtx, { sessionProvider })
        const disposeCatalog = registerDoubaoCatalogRoute(webCtx, {
          modelsProvider: liveModels,
          savedEnabledIdsProvider: () => effectiveIds(current),
          refreshModels: async () => { await refreshDiscovery({ force: true, session: sessionProvider.getPrimary() }) },
          onRefreshed: notifyAdapters,
        })
        const disposeSave = registerDoubaoSaveRoute(
          {
            webServer: (webCtx as unknown as { webServer: WebServerLike }).webServer,
          },
          {
            write: (field: string, value: unknown) => { writeStoredSetting(field, value) },
            read: () => readStoredSettings(),
            diagnostics: () => ({ ...presentationDiag, pluginName: name }),
            onApplied: (field: string, value: unknown) => {
              const next: DoubaoSharedSettings = { ...current }
              if (field === 'enabledModelIds' && Array.isArray(value)) {
                next.enabledModelIds = value.filter((id): id is string => typeof id === 'string')
              } else if (field === 'toolEmulation' && typeof value === 'boolean') {
                next.toolEmulation = value
              }
              onSettingsChanged(next)
            },
          },
        )
        const disposeAuth = registerDoubaoAuthRoute(webCtx, {
          sessionProvider,
          onSignedIn: () => {
            void refreshDiscovery({ force: true, session: sessionProvider.getPrimary() }).then(() => {
              notifyAdapters()
            }).catch(() => {})
          },
        })
        const disposeStats = registerDoubaoStatsRoute(webCtx, {
          read: () => shim?.stats() ?? stats.snapshot(0),
          reset: () => { shim?.resetStats(); if (shim === undefined) stats.reset() },
        })
        const disposeRoutes = (): void => {
          disposeQuota()
          disposeCatalog()
          disposeSave()
          disposeAuth()
          disposeStats()
        }
        const webEffect = (webCtx as unknown as { effect?: (fn: () => (() => void) | void) => void }).effect
        if (typeof webEffect === 'function') {
          webEffect.call(webCtx, () => disposeRoutes)
        } else {
          ctx.effect(() => disposeRoutes)
        }
      } catch (error: unknown) {
        ctx.logger.error('dsh-doubao-connect: web route registration failed', error)
      }
    })
  } catch (error: unknown) {
    disposed = true
    ctx.logger.error('dsh-doubao-connect: provider registration failed', error)
    adapterRelease?.()
    directoryRelease?.()
    discoveryRelease?.()
    void shim?.close()
    shim = undefined
  }
}

export default { name, inject, apply }
