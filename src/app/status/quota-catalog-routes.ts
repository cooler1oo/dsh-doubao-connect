/**
 * Read-only HTTP routes for quota, model catalog, and runtime stats.
 *
 * @module dsh-doubao-connect/app/status/quota-catalog-routes
 */
import {
  DOUBAO_CATALOG_PATH,
  DOUBAO_QUOTA_PATH,
  DOUBAO_STATS_PATH,
} from '../../shared/index.ts'
import type { DoubaoQuotaView, DoubaoQuotaWindowView as QuotaWindowView } from '../../shared/index.ts'
import { doubaoCatalogEntries, type DoubaoCatalogEntry, type DoubaoModelInfo } from '../../domain/catalog/index.ts'
import type { DoubaoStatsView } from '../../domain/stats/index.ts'
import { describeProfileLocation } from '../../infra/account/index.ts'
import { invalidateDiscovery } from '../../infra/discovery/index.ts'
import { fetchQuota, invalidateQuotaCache, projectQuotaView } from '../../infra/quota/index.ts'
import { guardStatusRequest, readJsonBody, safeMessage, sendJson, type WebServerLike } from './http-helpers.ts'

export { DOUBAO_CATALOG_PATH, DOUBAO_QUOTA_PATH, DOUBAO_STATS_PATH }
export type { DoubaoQuotaView, QuotaWindowView }

const PROFILE_LOCATION_TTL_MS = 5 * 60 * 1000
let cachedProfile: { at: number; value: string } | undefined

function cachedProfileLocation(): string {
  const now = Date.now()
  if (cachedProfile !== undefined && now - cachedProfile.at < PROFILE_LOCATION_TTL_MS) {
    return cachedProfile.value
  }
  const value = describeProfileLocation()
  cachedProfile = { at: now, value }
  return value
}

export async function doubaoQuotaView(options: { force?: boolean } = {}): Promise<DoubaoQuotaView> {
  const quota = await fetchQuota(options.force === true ? { force: true } : {})
  return projectQuotaView(quota, cachedProfileLocation())
}

export function registerDoubaoQuotaRoute(
  ctx: { webServer: WebServerLike },
  deps: { onRefresh?: () => void } = {},
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_QUOTA_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guardStatusRequest(req, res, { write: req.method === 'POST' })) return
      const force = req.method === 'POST'
      if (force) {
        invalidateQuotaCache()
        deps.onRefresh?.()
      }
      try {
        sendJson(res, 200, await doubaoQuotaView(force ? { force: true } : {}))
      } catch (error: unknown) {
        sendJson(res, 500, { error: safeMessage(error) })
      }
    },
  })
}

export interface DoubaoCatalogView {
  ok: boolean
  models: DoubaoCatalogEntry[]
  error: string | null
}

export function registerDoubaoCatalogRoute(
  ctx: { webServer: WebServerLike },
  deps: {
    modelsProvider?: () => readonly DoubaoModelInfo[]
    refreshModels?: () => Promise<void> | void
    onRefreshed?: () => void
  } = {},
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_CATALOG_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guardStatusRequest(req, res, { write: req.method === 'POST' })) return
      if (req.method === 'POST') {
        invalidateDiscovery()
        await deps.refreshModels?.()
        deps.onRefreshed?.()
      }
      const models = deps.modelsProvider === undefined ? undefined : deps.modelsProvider()
      const payload: DoubaoCatalogView = { ok: true, models: doubaoCatalogEntries(models), error: null }
      sendJson(res, 200, payload)
    },
  })
}

export function registerDoubaoStatsRoute(
  ctx: { webServer: WebServerLike },
  deps: {
    read: () => DoubaoStatsView
    reset?: () => void
  },
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_STATS_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guardStatusRequest(req, res, { write: req.method === 'POST' })) return

      if (req.method === 'GET') {
        try {
          sendJson(res, 200, deps.read())
        } catch (error: unknown) {
          sendJson(res, 500, { ok: false, error: safeMessage(error) })
        }
        return
      }

      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        sendJson(res, 400, { error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as { action?: unknown }
      if (payload.action !== 'reset') {
        sendJson(res, 400, { error: 'action must be "reset"' })
        return
      }
      try {
        deps.reset?.()
        sendJson(res, 200, deps.read())
      } catch (error: unknown) {
        sendJson(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}
