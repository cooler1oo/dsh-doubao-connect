/**
 * Conversation continuity with `(accountId, epoch)` affinity isolation and
 * title-purpose isolation (ADR-0001, Spec §2.1 & §4.1).
 *
 * Pure domain logic — zero Node I/O.
 *
 * @module dsh-doubao-connect/domain/session/conversation-store
 */
import { sha256Hex } from './sha256.ts'

/** Minimal inbound message shape. */
export interface InboundMessage {
  role?: string
  content?: unknown
}

/** Account + epoch affinity scope preventing cross-account/cross-epoch leakage. */
export interface SessionAffinity {
  readonly accountId: string
  readonly epoch: number
}

/** What we remember about one Doubao conversation. */
export interface SessionState {
  /** `conversation_id` the server assigned on the last turn. */
  conversationId: string
  /** How many inbound messages that turn had. */
  messageCount: number
  /** Epoch ms of the last use, for TTL. */
  at: number
  /** Owning account id when scoped by affinity. */
  accountId?: string
  /** Owning session epoch when scoped by affinity. */
  epoch?: number
  /** Normalized SHA-256 prefix hash of previously sent messages. */
  prefixHash?: string
  /** Number of leading messages covered by `prefixHash`. */
  prefixHashCount?: number
}

/** A conversation nobody has touched for 7 days is dropped. */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Hard cap so a long-lived host cannot grow this map without bound. */
export const SESSION_MAX_ENTRIES = 256

/** Private header carrying the Harness session id from the adapter to the shim. */
export const SESSION_HEADER = 'x-dsh-doubao-session'

/** Private header carrying WHY the host issues this call (pi-ai's `purpose`). */
export const PURPOSE_HEADER = 'x-dsh-doubao-purpose'

/** The host's automatically generated session title; must never share the main thread. */
export const TITLE_PURPOSE = 'session-title'

/** Host-injected dynamic metadata tags stripped before prefix hashing. */
const DYNAMIC_INJECTION_TAGS = [
  'system-reminder',
  'hindsight_page_refresh',
  'hindsight_pages',
  'hindsight_knowledge',
  'available_skills',
  'mcp_catalog',
  'time-context',
  'runtime-context',
] as const

const DYNAMIC_INJECTION_RE = new RegExp(
  `<(${DYNAMIC_INJECTION_TAGS.join('|')})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1>`,
  'gi',
)

function stripDynamicInjections(text: string): string {
  return text.replace(DYNAMIC_INJECTION_RE, '').trim()
}

function normalizeContentForHash(content: unknown): string {
  if (typeof content === 'string') return stripDynamicInjections(content)
  if (Array.isArray(content)) {
    const normalized: unknown[] = []
    for (const part of content) {
      if (part !== null && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
        const record = part as Record<string, unknown>
        const cleaned = stripDynamicInjections(record.text as string)
        if (cleaned === '' && record.type === 'text' && Object.keys(record).length <= 2) {
          continue
        }
        normalized.push({ ...record, text: cleaned })
      } else {
        normalized.push(part)
      }
    }
    return JSON.stringify(normalized)
  }
  return JSON.stringify(content ?? '')
}

function hashKey(seed: string): string {
  return sha256Hex(seed).slice(0, 32)
}

function scopedKey(key: string, affinity?: SessionAffinity): string {
  if (affinity === undefined) return key
  return `${affinity.accountId}\u0000${affinity.epoch}\u0000${key}`
}

/**
 * Stable key for one conversation.
 *
 * When the host names the session, that id IS the conversation. Without an id,
 * fall back to the opening `user` message (ignoring the shared system prompt).
 */
export function sessionKeyOf(
  messages: readonly InboundMessage[] | undefined,
  hostSessionId?: string,
): string | undefined {
  if (hostSessionId !== undefined && hostSessionId !== '') {
    return hashKey(`session\u0000${hostSessionId}`)
  }
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  const opening = messages.find((message) => message?.role === 'user') ?? messages[0]
  const text = normalizeContentForHash(opening?.content)
  if (!text || text === '[]' || text === '""') return undefined
  return hashKey(`${opening?.role ?? 'user'}\u0000${text}`)
}

/**
 * Resolve the conversation key while enforcing title-generation isolation.
 *
 * `TITLE_PURPOSE` reuses the main session id on the host; returning `undefined`
 * forces title generation to run as a standalone turn that is never remembered.
 */
export function resolveSessionKey(
  messages: readonly InboundMessage[] | undefined,
  hostSessionId?: string,
  purpose?: string,
): string | undefined {
  if (purpose !== undefined && purpose.trim() !== '') return undefined
  return sessionKeyOf(messages, hostSessionId)
}

/**
 * Compute a normalized SHA-256 hash of the leading `count` non-system messages,
 * stripping dynamic host-injected reminder/time/runtime blocks so transient
 * host metadata does not break multi-turn continuation.
 */
/** Count non-system messages so system prompt additions/removals never shift slice indices. */
export function countNonSystemMessages(messages: readonly InboundMessage[]): number {
  let count = 0
  for (const msg of messages) {
    if ((msg?.role ?? 'user') !== 'system') count += 1
  }
  return count
}

export function messagesPrefixHash(
  messages: readonly InboundMessage[],
  count: number,
): string {
  const limit = Math.max(0, count)
  const parts: string[] = []
  for (let i = 0; i < messages.length && parts.length < limit; i += 1) {
    const msg = messages[i]
    const role = msg?.role ?? 'user'
    if (role === 'system') continue
    const content = normalizeContentForHash(msg?.content)
    parts.push(`${role}\u0000${content}`)
  }
  return sha256Hex(parts.join('\u0001'))
}

/**
 * Whether this request continues the remembered conversation.
 *
 * Requires a stored conversation id AND a strictly longer non-system transcript.
 */
export function isContinuation(
  messages: readonly InboundMessage[] | undefined,
  state: SessionState | undefined,
): state is SessionState {
  if (state === undefined) return false
  if (!Array.isArray(messages)) return false
  const nonSystemCount = countNonSystemMessages(messages)
  if (nonSystemCount <= state.messageCount) return false
  if (state.prefixHash !== undefined) {
    const count = state.prefixHashCount ?? state.messageCount
    if (messagesPrefixHash(messages, count) !== state.prefixHash) return false
  }
  return true
}

/**
 * The non-system messages a continuation must actually send (immune to system-message count drift).
 */
export function continuationDelta<T extends InboundMessage>(
  messages: readonly T[],
  state: SessionState,
): T[] {
  const nonSystem = messages.filter((msg) => (msg?.role ?? 'user') !== 'system')
  const from = Math.min(Math.max(state.messageCount, 0), nonSystem.length)
  return nonSystem.slice(from)
}

/** Bounded, LRU-evicted, TTL'd store of conversation ids with `(accountId, epoch)` affinity. */
export class ConversationStore {
  private readonly entries = new Map<string, SessionState>()
  private readonly ttlMs: number
  private readonly maxEntries: number

  constructor(
    ttlMs: number = SESSION_TTL_MS,
    maxEntries: number = SESSION_MAX_ENTRIES,
  ) {
    this.ttlMs = ttlMs
    this.maxEntries = maxEntries
  }

  get(
    key: string | undefined,
    now = Date.now(),
    affinity?: SessionAffinity,
  ): SessionState | undefined {
    if (key === undefined) return undefined
    const mapKey = scopedKey(key, affinity)
    const state = this.entries.get(mapKey)
    if (state === undefined) return undefined
    if (now - state.at > this.ttlMs) {
      this.entries.delete(mapKey)
      return undefined
    }
    return state
  }

  remember(
    key: string | undefined,
    conversationId: string,
    messageCount: number,
    now = Date.now(),
    affinity?: SessionAffinity,
    prefix?: { prefixHash?: string; prefixHashCount?: number },
  ): void {
    if (key === undefined || conversationId === '') return
    const mapKey = scopedKey(key, affinity)
    // Re-insert so Map order stays least-recently-used first.
    this.entries.delete(mapKey)
    this.entries.set(mapKey, {
      conversationId,
      messageCount,
      at: now,
      ...(affinity === undefined ? {} : { accountId: affinity.accountId, epoch: affinity.epoch }),
      ...(prefix?.prefixHash === undefined ? {} : { prefixHash: prefix.prefixHash }),
      ...(prefix?.prefixHashCount === undefined ? {} : { prefixHashCount: prefix.prefixHashCount }),
    })
    if (this.entries.size <= this.maxEntries) return
    for (const oldest of this.entries.keys()) {
      this.entries.delete(oldest)
      if (this.entries.size <= this.maxEntries) break
    }
  }

  forget(key: string | undefined, affinity?: SessionAffinity): void {
    if (key !== undefined) this.entries.delete(scopedKey(key, affinity))
  }

  /** Drop all entries belonging to `accountId` (optionally restricted to one `epoch`). */
  invalidateAffinity(accountId: string, epoch?: number): void {
    for (const [mapKey, state] of this.entries) {
      if (state.accountId !== accountId) continue
      if (epoch !== undefined && state.epoch !== epoch) continue
      this.entries.delete(mapKey)
    }
  }

  get size(): number {
    return this.entries.size
  }
}
