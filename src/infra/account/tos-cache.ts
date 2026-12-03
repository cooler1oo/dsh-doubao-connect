/**
 * Bounded LRU + TTL cache for immutable TOS object metadata and STS upload ticket
 * contract (ADR-0005).
 *
 * Indexed by `(epoch, md5)` with default capacity 64 and 30-minute TTL.
 * Stores ONLY immutable TOS object metadata `{ uri, width, height, format, size }`
 * — per-turn `pre_handle` `identifier` is NEVER cached.
 *
 * @module dsh-doubao-connect/infra/account/tos-cache
 */

export const MAX_TOS_CACHE_ENTRIES = 64
export const TOS_CACHE_TTL_MS = 30 * 60 * 1000
export const STS_EXPIRY_SAFETY_MARGIN_MS = 60 * 1000

export interface TosObjectMetadata {
  uri: string
  width: number
  height: number
  format: string
  size: number
}

export interface StsUploadTicket {
  serviceId: string
  accessKey: string
  secretKey: string
  sessionToken: string
  /** Server-reported expiry timestamp in epoch milliseconds. */
  expiredTimeMs: number
}

export function isStsTicketUsable(
  ticket: StsUploadTicket | undefined,
  nowMs: number,
  safetyMarginMs = STS_EXPIRY_SAFETY_MARGIN_MS,
): ticket is StsUploadTicket {
  if (ticket === undefined) return false
  return nowMs < ticket.expiredTimeMs - safetyMarginMs
}

interface CacheEntry {
  value: TosObjectMetadata
  expiresAt: number
}

export interface TosMetadataCacheOptions {
  maxEntries?: number
  ttlMs?: number
  now?: () => number
}

export class TosMetadataCache {
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly entries = new Map<string, CacheEntry>()

  constructor(options: TosMetadataCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? MAX_TOS_CACHE_ENTRIES
    this.ttlMs = options.ttlMs ?? TOS_CACHE_TTL_MS
    this.now = options.now ?? Date.now
  }

  private static makeKey(epoch: number, md5: string): string {
    return `${String(epoch)}:${md5}`
  }

  get size(): number {
    return this.entries.size
  }

  get(epoch: number, md5: string): TosObjectMetadata | undefined {
    const key = TosMetadataCache.makeKey(epoch, md5)
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key)
      return undefined
    }
    // Refresh LRU recency by re-inserting at the tail of Map iteration order.
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(epoch: number, md5: string, value: TosObjectMetadata): void {
    const key = TosMetadataCache.makeKey(epoch, md5)
    const entry: CacheEntry = {
      value: {
        uri: value.uri,
        width: value.width,
        height: value.height,
        format: value.format,
        size: value.size,
      },
      expiresAt: this.now() + this.ttlMs,
    }
    if (this.entries.has(key)) {
      this.entries.delete(key)
    }
    this.entries.set(key, entry)
    this.evictIfNeeded()
  }

  clear(): void {
    this.entries.clear()
  }

  private evictIfNeeded(): void {
    const nowMs = this.now()
    for (const [key, entry] of this.entries) {
      if (nowMs >= entry.expiresAt) {
        this.entries.delete(key)
      }
    }
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }
}
