/**
 * Authoritative Doubao quota client and single view projection
 * (`src/infra/quota/quota-client.ts`, Spec §2.2 & §4.1).
 *
 *   - Lane C control-plane query: never blocks active Lane A turns.
 *   - During an active RiskCircuit cooldown, returns cached quota without
 *     sending any upstream HTTP request unless `force: true` is explicitly set.
 *   - `projectQuotaView()` is the single projection onto `src/shared/`
 *     `DoubaoQuotaView`.
 *
 * @module dsh-doubao-connect/infra/quota/quota-client
 */
import type { DoubaoQuotaView, DoubaoQuotaWindowView } from '../../shared/index.ts'
import { QUOTA_ENDPOINT } from '../../domain/wire/index.ts'
import {
  buildApiHeaders,
  buildApiQueryUrl,
  loadDoubaoCredentials,
  readAccountFingerprint,
  type AccountSession,
  type DoubaoCredentials,
} from '../account/index.ts'

/** Quota results are cached briefly so a chatty session does not hammer the API. */
export const QUOTA_TTL_MS = 5 * 60 * 1000
const QUOTA_FAILURE_TTL_MS = 30_000
const QUOTA_REQUEST_TIMEOUT_MS = 15_000

export type QuotaWindowType = 'package' | 'five_hour' | 'weekly' | 'incentive'

export interface QuotaWindow {
  type: QuotaWindowType
  windowType: number
  usedPercent: number
  remainingPercent: number
  resetsAt: number
  startedAt: number
  windowMs: number
  resetUnknown?: boolean
  usedAmount?: number
  label?: string
  startsOnUse?: boolean
  totalAmount?: number
}

export interface DoubaoQuota {
  exhausted: boolean
  windows: QuotaWindow[]
  plan?: string
  planActive?: boolean
  fetchedAt: number
  error?: string
}

interface RawWindowLimit {
  window_type?: number
  item_type?: number
  used_percent?: number
  less_than_one_percent?: boolean
  start_time?: number
  end_time?: number
  total_amount?: string | number
  used_amount?: string | number
}

export interface RawQuotaData {
  window_limit_section?: {
    usage_exhausted?: boolean
    window_limit_groups?: Array<{ feature_group_name?: string; window_limits?: RawWindowLimit[] }>
  }
  enterprise_window_limit_section?: {
    usage_exhausted?: boolean
    window_limit_groups?: Array<{ feature_group_name?: string; window_limits?: RawWindowLimit[] }>
  }
  incentive_quota_section?: {
    usage_exhausted?: boolean
    window_limit_groups?: Array<{ feature_group_name?: string; window_limits?: RawWindowLimit[] }>
  }
  current_subscription?: { display?: { short_name?: string; product_name?: string } }
  member_info?: { hasActiveSubscription?: boolean }
}

function parseAmount(value: string | number | undefined): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const digits = value.replace(/[^0-9.]/g, '')
  if (digits === '') return undefined
  const parsed = Number(digits)
  return Number.isFinite(parsed) ? parsed : undefined
}

function mapWindowType(value: number): QuotaWindowType | undefined {
  if (value === 4) return 'package'
  if (value === 1) return 'five_hour'
  if (value === 2) return 'weekly'
  if (value === 3) return 'incentive'
  return undefined
}

/** Convert one server window into the normalized internal shape. */
export function normalizeWindow(raw: RawWindowLimit, label?: string): QuotaWindow | undefined {
  const type = raw.window_type === undefined ? undefined : mapWindowType(raw.window_type)
  if (!type) return undefined
  const start = raw.start_time ?? 0
  const end = raw.end_time ?? 0
  const usedAmount = parseAmount(raw.used_amount)
  const totalAmount = parseAmount(raw.total_amount)
  const fromAmounts =
    usedAmount !== undefined && totalAmount !== undefined && totalAmount > 0
      ? Math.min(100, Math.max(0, (usedAmount / totalAmount) * 100))
      : undefined
  const used = typeof raw.used_percent === 'number' ? raw.used_percent : (fromAmounts ?? 0)
  const base = {
    type,
    windowType: raw.window_type as number,
    usedPercent: used,
    remainingPercent: Math.max(0, 100 - used),
    ...(label === undefined || label === '' ? {} : { label }),
    ...(usedAmount === undefined ? {} : { usedAmount }),
    ...(totalAmount === undefined ? {} : { totalAmount }),
  }
  if (end <= 0) {
    return { ...base, resetsAt: 0, startedAt: 0, windowMs: 0, resetUnknown: true, startsOnUse: true }
  }
  return {
    ...base,
    ...(start <= 0 ? { startsOnUse: true } : {}),
    resetsAt: end,
    startedAt: start > 0 ? start : 0,
    windowMs: start > 0 && end > start ? end - start : 0,
  }
}

/** Only report exhausted when all active quota entitlements say so. */
export function evaluateQuotaExhausted(data: RawQuotaData | undefined): boolean {
  const hasActiveGroups = (section?: {
    window_limit_groups?: Array<{ window_limits?: RawWindowLimit[] }>
  }): boolean => Boolean(section?.window_limit_groups?.some((g) => (g.window_limits?.length ?? 0) > 0))

  const windowExhausted = data?.window_limit_section?.usage_exhausted
  const enterpriseExhausted = data?.enterprise_window_limit_section?.usage_exhausted
  const incentiveExhausted = data?.incentive_quota_section?.usage_exhausted

  const activeFlags: boolean[] = []
  if (typeof windowExhausted === 'boolean') activeFlags.push(windowExhausted)
  if (typeof enterpriseExhausted === 'boolean' && hasActiveGroups(data?.enterprise_window_limit_section)) {
    activeFlags.push(enterpriseExhausted)
  }
  if (typeof incentiveExhausted === 'boolean' && hasActiveGroups(data?.incentive_quota_section)) {
    activeFlags.push(incentiveExhausted)
  }
  const fallbackFlags = [windowExhausted, enterpriseExhausted, incentiveExhausted].filter(
    (flag): flag is boolean => typeof flag === 'boolean',
  )
  const flags = activeFlags.length > 0 ? activeFlags : fallbackFlags
  return flags.length > 0 && flags.every(Boolean)
}

function combineSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  const anyFn = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any
  return typeof anyFn === 'function' ? anyFn([a, b]) : a
}

const cachedByAccount = new Map<string, DoubaoQuota>()
const cachedFailureByAccount = new Map<string, { quota: DoubaoQuota; at: number }>()

function rememberFailure(accountId: string, quota: DoubaoQuota, now: number): DoubaoQuota {
  cachedFailureByAccount.set(accountId, { quota, at: now })
  return quota
}

export interface FetchQuotaOptions {
  force?: boolean
  session?: AccountSession
  credentials?: DoubaoCredentials
  signal?: AbortSignal
}

/**
 * Read the account's current quota (Lane C control plane).
 *
 * Never throws. During RiskCircuit cooldown, returns cached quota (or a local
 * cooldown notice) without sending any upstream HTTP request unless `force: true`.
 */
export async function fetchQuota(options: FetchQuotaOptions = {}): Promise<DoubaoQuota> {
  const now = Date.now()
  const session = options.session
  const accountId = session?.accountId ?? 'primary'
  const useCache = options.credentials === undefined

  const cached = cachedByAccount.get(accountId)
  const cachedFailure = cachedFailureByAccount.get(accountId)

  // During RiskCircuit cooldown, return cached quota without hitting upstream
  // unless the caller explicitly passed `force: true` (e.g., `doctor --force`).
  if (session !== undefined && session.isRiskCircuitOpen() && !options.force) {
    if (cached !== undefined) return cached
    const remainingMin = Math.max(1, Math.ceil(session.riskCircuitRemainingMs() / 60_000))
    return {
      exhausted: false,
      windows: [],
      fetchedAt: now,
      error: `豆包风控冷却中（剩余约 ${remainingMin} 分钟），已跳过额度探测。`,
    }
  }

  if (useCache && !options.force && cached !== undefined && now - cached.fetchedAt < QUOTA_TTL_MS) {
    return cached
  }
  if (
    useCache
    && !options.force
    && cachedFailure !== undefined
    && now - cachedFailure.at < QUOTA_FAILURE_TTL_MS
  ) {
    return cachedFailure.quota
  }
  const fail = (quota: DoubaoQuota): DoubaoQuota =>
    (useCache ? rememberFailure(accountId, quota, now) : quota)

  const credentials = options.credentials ?? (session !== undefined ? session.getCredentials() : loadDoubaoCredentials())
  if (!credentials.ok) {
    return fail({
      exhausted: false,
      windows: [],
      fetchedAt: now,
      error: credentials.reason ?? '还没有浏览器登录态。请在豆包卡片里点「重新登录」扫码一次。',
    })
  }

  try {
    const capturedEpoch = session?.getEpoch()
    const msToken = credentials.pairs.get('msToken')
    const url = session !== undefined
      ? session.buildApiQueryUrl(QUOTA_ENDPOINT, msToken)
      : buildApiQueryUrl(QUOTA_ENDPOINT, readAccountFingerprint(), msToken)
    const headers = session !== undefined && options.credentials === undefined
      ? session.buildApiHeaders({ 'content-type': 'application/json' })
      : buildApiHeaders({
          fingerprint: session?.getFingerprint() ?? readAccountFingerprint(),
          cookieHeader: session !== undefined ? session.applyRenewals(credentials.header) : credentials.header,
          extra: { 'content-type': 'application/json' },
        })

    const timeoutSignal = typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS)
      : undefined
    const signal = combineSignals(options.signal, timeoutSignal)
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ product_line: 'membership' }),
      ...(signal === undefined ? {} : { signal }),
    })
    if (session !== undefined && capturedEpoch !== undefined) {
      session.absorbSetCookies(capturedEpoch, response.headers)
    }
    if (!response.ok) {
      const error = response.status === 401 || response.status === 403
        ? `HTTP ${response.status} (session rejected)`
        : `HTTP ${response.status}`
      return fail({ exhausted: false, windows: [], fetchedAt: now, error })
    }
    const payload = (await response.json()) as {
      code?: unknown
      msg?: unknown
      message?: unknown
      data?: RawQuotaData | null
    }
    if (typeof payload.code === 'number' && payload.code !== 0) {
      const msg = typeof payload.msg === 'string' && payload.msg !== ''
        ? payload.msg
        : typeof payload.message === 'string'
          ? payload.message
          : ''
      const error = payload.code === 710012001
        ? `Doubao session rejected (710012001)${msg ? `: ${msg}` : ''}`
        : payload.code === 710022004
          ? `Doubao risk challenge (710022004)${msg ? `: ${msg}` : ''}`
          : `Doubao quota error ${payload.code}${msg ? `: ${msg}` : ''}`
      return fail({ exhausted: false, windows: [], fetchedAt: now, error })
    }
    if (payload.data === undefined || payload.data === null || typeof payload.data !== 'object') {
      return fail({ exhausted: false, windows: [], fetchedAt: now, error: 'Doubao quota response missing data' })
    }

    const sections = [
      payload.data.window_limit_section,
      payload.data.incentive_quota_section,
    ]
    const windows: QuotaWindow[] = []
    for (const section of sections) {
      for (const group of section?.window_limit_groups ?? []) {
        for (const limit of group.window_limits ?? []) {
          const normalized = normalizeWindow(limit, group.feature_group_name)
          if (normalized) windows.push(normalized)
        }
      }
    }

    const quota: DoubaoQuota = {
      exhausted: evaluateQuotaExhausted(payload.data),
      windows,
      fetchedAt: now,
    }
    const plan = payload.data.current_subscription?.display?.short_name
    if (plan) quota.plan = plan
    if (payload.data.member_info?.hasActiveSubscription !== undefined) {
      quota.planActive = payload.data.member_info.hasActiveSubscription
    }

    if (useCache) {
      cachedByAccount.set(accountId, quota)
      cachedFailureByAccount.delete(accountId)
    }
    return quota
  } catch (error) {
    return fail({ exhausted: false, windows: [], fetchedAt: now, error: (error as Error).message })
  }
}

/** Drop cached quota readings so the next call hits the server. */
export function invalidateQuotaCache(accountId?: string): void {
  if (accountId !== undefined) {
    cachedByAccount.delete(accountId)
    cachedFailureByAccount.delete(accountId)
    return
  }
  cachedByAccount.clear()
  cachedFailureByAccount.clear()
}

export function findWindow(quota: DoubaoQuota, type: QuotaWindowType): QuotaWindow | undefined {
  return quota.windows.find((window) => window.type === type)
}

export function millisUntilReset(window: QuotaWindow, now = Date.now()): number {
  if (window.resetUnknown === true) return 0
  return Math.max(0, window.resetsAt - now)
}

export function formatDuration(ms: number): string {
  const total = Math.floor(ms / 1000)
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const parts: string[] = []
  if (days) parts.push(`${days}d`)
  if (hours) parts.push(`${hours}h`)
  if (minutes) parts.push(`${minutes}m`)
  if (!days && !hours && seconds) parts.push(`${seconds}s`)
  return parts.join(' ') || '0s'
}

function projectWindow(window: QuotaWindow | undefined, now: number): DoubaoQuotaWindowView | null {
  if (window === undefined) return null
  const knownReset = window.resetUnknown !== true && window.resetsAt > 0
  return {
    usedPercent: window.usedPercent,
    remainingPercent: window.remainingPercent,
    resetsAt: knownReset ? window.resetsAt : null,
    resetsInMs: knownReset ? millisUntilReset(window, now) : null,
    label: window.label ?? null,
    startsOnUse: window.startsOnUse === true,
    usedAmount: window.usedAmount ?? null,
    totalAmount: window.totalAmount ?? null,
  }
}

/**
 * Single authoritative projection from `DoubaoQuota` to `src/shared/` `DoubaoQuotaView`.
 * Never leaks credentials or raw upstream objects.
 */
export function projectQuotaView(
  quota: DoubaoQuota,
  profile: string,
  now = Date.now(),
): DoubaoQuotaView {
  const pkg = findWindow(quota, 'package')
  const fiveHour = findWindow(quota, 'five_hour')
  const weekly = findWindow(quota, 'weekly')
  const incentive = quota.windows
    .filter((window) => window.type === 'incentive')
    .map((window) => projectWindow(window, now))
    .filter((window): window is DoubaoQuotaWindowView => window !== null)

  let available: number | null = null
  for (const window of quota.windows) {
    if (window.totalAmount !== undefined && window.usedAmount !== undefined) {
      const rem = Math.max(0, window.totalAmount - window.usedAmount)
      available = (available ?? 0) + rem
    }
  }

  return {
    ok: quota.error === undefined,
    profile,
    plan: quota.plan ?? null,
    exhausted: quota.exhausted,
    windows: {
      package: projectWindow(pkg, now),
      fiveHour: projectWindow(fiveHour, now),
      weekly: projectWindow(weekly, now),
      incentive,
    },
    available,
    fetchedAt: quota.fetchedAt,
    error: quota.error ?? null,
  }
}
