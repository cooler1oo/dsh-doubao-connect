/**
 * Browser-side HTTP helpers and display formatters for the Doubao quota card.
 *
 * Talks only to the plugin's own loopback routes declared in `src/shared/`.
 * Never reads or holds any credential, cookie, or token.
 */
import {
  DOUBAO_AUTH_PATH,
  DOUBAO_CATALOG_PATH,
  DOUBAO_QUOTA_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_STATS_PATH,
  formatCountdown,
} from './contract.ts'
import type {
  DoubaoAuthView,
  DoubaoCatalogView,
  DoubaoQuotaView,
  DoubaoStatsView,
} from './contract.ts'
import type { DoubaoCardKey } from './locales.ts'

export type CardTranslate = (key: DoubaoCardKey, vars?: Record<string, string | number>) => string

/**
 * Header every write carries so cross-site pages cannot trigger writes without
 * a CORS preflight (which the loopback routes never approve).
 */
export const WRITE_HEADERS = { 'x-dsh-doubao-write': '1' } as const

async function readQuotaResponse(response: Response): Promise<DoubaoQuotaView> {
  if (!response.ok) {
    const detail = await response.json().catch(() => null) as { error?: unknown } | null
    const message = typeof detail?.error === 'string' && detail.error !== ''
      ? detail.error
      : `HTTP ${String(response.status)}`
    throw new Error(message)
  }
  return (await response.json()) as DoubaoQuotaView
}

export async function fetchQuota(signal: AbortSignal): Promise<DoubaoQuotaView> {
  const response = await fetch(DOUBAO_QUOTA_PATH, {
    method: 'GET',
    credentials: 'same-origin',
    signal,
    headers: { accept: 'application/json' },
  })
  return readQuotaResponse(response)
}

export async function refreshQuota(signal?: AbortSignal): Promise<DoubaoQuotaView> {
  const response = await fetch(DOUBAO_QUOTA_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    ...(signal === undefined ? {} : { signal }),
    headers: { accept: 'application/json', ...WRITE_HEADERS },
  })
  return readQuotaResponse(response)
}

export async function fetchCatalog(signal: AbortSignal): Promise<DoubaoCatalogView | undefined> {
  const response = await fetch(DOUBAO_CATALOG_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    signal,
    headers: { accept: 'application/json', ...WRITE_HEADERS },
  })
  if (!response.ok) return undefined
  return (await response.json()) as DoubaoCatalogView
}

export async function fetchStats(signal?: AbortSignal): Promise<DoubaoStatsView | undefined> {
  const response = await fetch(DOUBAO_STATS_PATH, {
    method: 'GET',
    credentials: 'same-origin',
    ...(signal === undefined ? {} : { signal }),
    headers: { accept: 'application/json' },
  })
  if (!response.ok) return undefined
  return (await response.json()) as DoubaoStatsView
}

export async function resetStatsRequest(signal?: AbortSignal): Promise<DoubaoStatsView | undefined> {
  const response = await fetch(DOUBAO_STATS_PATH, {
    ...(signal === undefined ? {} : { signal }),
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', accept: 'application/json', ...WRITE_HEADERS },
    body: JSON.stringify({ action: 'reset' }),
  })
  if (!response.ok) return undefined
  return (await response.json()) as DoubaoStatsView
}

export async function fetchStoredSettings(signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(DOUBAO_SAVE_PATH, { method: 'GET', ...(signal === undefined ? {} : { signal }) })
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  const body = await response.json() as { value?: unknown }
  return body.value
}

export async function persistSettingField(field: string, value: unknown, signal?: AbortSignal): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(DOUBAO_SAVE_PATH, {
      ...(signal === undefined ? {} : { signal }),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...WRITE_HEADERS },
      body: JSON.stringify({ field, value }),
    })
  } catch (error: unknown) {
    throw new Error(`host save endpoint unreachable: ${(error as Error)?.message ?? String(error)}`)
  }
  const detail = await response.json().catch(() => ({ error: `HTTP ${String(response.status)}` })) as {
    ok?: unknown
    value?: unknown
    errorName?: unknown
    error?: unknown
  }
  if (!response.ok || detail.ok !== true) {
    const reason = `${String(detail.errorName ?? '')} ${String(detail.error ?? '')}`.trim()
    throw new Error(reason === '' ? `HTTP ${String(response.status)}` : reason)
  }
  return detail.value
}

export async function fetchAuthState(signal?: AbortSignal): Promise<DoubaoAuthView> {
  const response = await fetch(DOUBAO_AUTH_PATH, {
    ...(signal === undefined ? {} : { signal }),
    method: 'GET',
    headers: { accept: 'application/json' },
  })
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  return (await response.json()) as DoubaoAuthView
}

export async function postAuthLogin(signal?: AbortSignal): Promise<DoubaoAuthView> {
  const response = await fetch(DOUBAO_AUTH_PATH, {
    ...(signal === undefined ? {} : { signal }),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...WRITE_HEADERS },
    body: JSON.stringify({ action: 'login' }),
  })
  const detail = await response.json().catch(
    () => ({ error: `HTTP ${String(response.status)}` }),
  ) as DoubaoAuthView & { error?: unknown }
  if (!response.ok || detail.ok !== true) {
    throw new Error(String(detail.error ?? `HTTP ${String(response.status)}`))
  }
  return detail
}

export function formatLatencyMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '--'
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`
  return `${Math.round(ms)}ms`
}

export function formatRatePercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '--'
  return `${Math.round(rate * 100)}%`
}

export function instantLabel(t: CardTranslate, resetsInMs: number | null | undefined, kind: 'reset' | 'expire'): string {
  if (resetsInMs !== null && resetsInMs !== undefined) {
    return kind === 'expire'
      ? t('quota.expiresIn', { time: formatCountdown(resetsInMs) })
      : t('quota.resetsIn', { time: formatCountdown(resetsInMs) })
  }
  return t('quota.resetUnknown')
}
