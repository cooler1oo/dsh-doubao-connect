/**
 * Shared view types and pure presentation/classification helpers between
 * host status routes and the browser UI card.
 *
 * Zero Node dependencies.
 *
 * SECURITY: these views carry numbers, labels, and instants only — never
 * cookies, tokens, account ids, emails, or phone numbers.
 *
 * @module dsh-doubao-connect/shared/views
 */

/** One consumption window as the card consumes it. */
export interface DoubaoQuotaWindowView {
  /** Percent of this window already consumed, 0-100. */
  usedPercent: number
  /** Percent still available, 0-100. */
  remainingPercent: number
  /** Epoch ms when this window resets. Null when the server sent no instant. */
  resetsAt: number | null
  /** Epoch ms until reset, as computed host-side. Null when unknown. */
  resetsInMs: number | null
  /** Server-provided group name, e.g. 「活动赠送额度」. */
  label: string | null
  /** True when the window only starts counting on first use. */
  startsOnUse: boolean
  /** Raw amounts, when the plan reports them instead of a percentage. */
  usedAmount: number | null
  totalAmount: number | null
}

/** The quota payload `GET|POST {DOUBAO_QUOTA_PATH}` returns. */
export interface DoubaoQuotaView {
  ok: boolean
  /** Where the Doubao profile was found. A path, never a credential. */
  profile: string
  /** Subscription name, e.g. 「标准套餐」. */
  plan: string | null
  /** True when Doubao reports all entitlements consumed. */
  exhausted: boolean
  windows: {
    /** The main allowance: package credits (`window_type: 4`). */
    package: DoubaoQuotaWindowView | null
    /** Retired 5-hour window; only an older payload still reports it. */
    fiveHour: DoubaoQuotaWindowView | null
    /** Retired weekly window; only an older payload still reports it. */
    weekly: DoubaoQuotaWindowView | null
    /** Promotional grants ("活动赠送额度"); usually zero or one. */
    incentive: DoubaoQuotaWindowView[]
  }
  /**
   * Remaining credits across every window that reports amounts —
   * the app's own 「可用额度」 headline. Null when nothing reports amounts.
   */
  available: number | null
  /** Epoch ms when this reading was taken. */
  fetchedAt: number
  /** Host-side failure text, or null. */
  error: string | null
}

/**
 * Payload `GET|POST {DOUBAO_AUTH_PATH}` returns. Counts and instants only.
 */
export interface DoubaoAuthView {
  ok: boolean
  signedIn: boolean
  /** Epoch ms of the server-side session expiry, or null when unknown. */
  expiresAt: number | null
  daysLeft: number | null
  detail: string | null
}

/** How the card should explain the current account/quota state. */
export type DoubaoAccountState =
  | 'loading'
  | 'ok'
  | 'signed_out'
  | 'unreadable'
  | 'session_dead'
  | 'risk_challenge'
  | 'exhausted'
  | 'network'

export interface ClassifyQuotaOptions {
  loading?: boolean | undefined
  auth?: DoubaoAuthView | undefined
  routeError?: string | null | undefined
}

/** Classify a quota/auth snapshot into a single UI account state. */
export function classifyQuotaView(
  view: DoubaoQuotaView | undefined,
  options?: ClassifyQuotaOptions,
): DoubaoAccountState {
  if (view === undefined) {
    if (options?.loading === true) return 'loading'
    if (options?.auth?.signedIn === false) {
      const detail = options.auth.detail ?? ''
      if (/dpapi|decrypt|无法解密|无法读取|格式损坏/i.test(detail)) return 'unreadable'
      return 'signed_out'
    }
    if (options?.routeError !== undefined && options.routeError !== null && options.routeError !== '') {
      return 'network'
    }
    return 'unreadable'
  }
  if (view.ok) return view.exhausted ? 'exhausted' : 'ok'
  const text = (view.error ?? '').toLowerCase()
  if (/dpapi|decrypt|unprotect|password data|encrypted_key|local state|无法解密|无法读取|格式损坏/i.test(text)) {
    return 'unreadable'
  }
  if (/710012001|session_dead|session rejected|http 401|http 403/i.test(text)) return 'session_dead'
  if (/session cookie|sign in|login|还没有浏览器登录态|credentials unavailable|登录态|重新登录/i.test(text)) {
    return 'signed_out'
  }
  if (/710022004|risk|slider|captcha|rate.?limit|风控|滑块/i.test(text)) return 'risk_challenge'
  return 'network'
}

/** Milliseconds -> compact countdown label. */
export function formatCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const totalMinutes = Math.floor(ms / 60_000)
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m`
  return '<1m'
}

/** Clamp a percentage into the 0-100 range. */
export function clampPercent(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

/** One reasoning-level entry exposed in the catalog view. */
export interface DoubaoReasoningLevelEntry {
  id: string
  name: string
  /** Doubao's ordinal; sent as `reasoning_effort` and `need_deep_think - 10000`. */
  level: number
  /** True when the value was observed on a real request. */
  verified: boolean
}

/** A billing-multiplier or campaign tag, verbatim from the client menu. */
export interface DoubaoRateTag {
  text: string
  kind: 'ratio' | 'promo'
}

/** One catalog entry for the model checklist. */
export interface DoubaoModelEntry {
  /** The real `model_item_key`, verbatim. */
  id: string
  name: string
  /** Status badge from the desktop app ("0921 新版", "即将下线"), else null. */
  badge: string | null
  /** Billing-multiplier / campaign tag from the client menu, else null. */
  rate: DoubaoRateTag | null
  reasoningLevels: DoubaoReasoningLevelEntry[]
  /** Shipped after this plugin release: not in the picker until ticked here. */
  isNew: boolean
}

/** The catalog payload the checklist reads. */
export interface DoubaoCatalogView {
  ok: boolean
  models: DoubaoModelEntry[]
  error: string | null
}

export interface DoubaoContextWindowUsageView {
  systemPrompt: number
  messages: number
  skills: number
  tools: number
  totalWindowSize: number
  totalUsed: number
}

export interface DoubaoModelStatsView {
  model: string
  requests: number
  succeeded: number
  failed: number
  promptTokens: number
  cachedInputTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
}

export interface DoubaoSessionStatsEntryView {
  sessionKey: string
  lastModel: string
  turns: number
  continuations: number
  promptTokens: number
  uncachedInputTokens: number
  cachedInputTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
  lastTtftMs: number | null
  lastTps: number | null
  lastActiveAt: number
}

export interface DoubaoLastTurnStatsView {
  at: number
  model: string
  stream: boolean
  continuation: boolean
  promptTokens: number
  uncachedInputTokens: number
  cachedInputTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
  ttftMs: number | null
  durationMs: number
  decodeMs: number
  tps: number | null
  upstreamContextWindow: DoubaoContextWindowUsageView | null
  upstreamFirstPacketMs: number | null
  upstreamAckMs: number | null
}

export interface DoubaoStatsView {
  ok: boolean
  startedAt: number
  updatedAt: number
  activeConversations: number
  totals: {
    requests: number
    succeeded: number
    failed: number
    continuations: number
    promptTokens: number
    uncachedInputTokens: number
    cachedInputTokens: number
    completionTokens: number
    reasoningTokens: number
    totalTokens: number
    cacheHitRate: number | null
    avgTtftMs: number | null
    avgTps: number | null
    totalDurationMs: number
    decodeMs: number
    decodeTokens: number
  }
  byModel: DoubaoModelStatsView[]
  sessions: DoubaoSessionStatsEntryView[]
  lastTurn: DoubaoLastTurnStatsView | null
}

/** Format large token totals compactly for the card UI. */
export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`
  return Math.round(value).toLocaleString('en-US')
}
