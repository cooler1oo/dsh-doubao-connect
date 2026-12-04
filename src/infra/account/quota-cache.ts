/**
 * Epoch-independent TTL cache slot for Lane C quota readings and failure cooldowns.
 *
 * @module dsh-doubao-connect/infra/account/quota-cache
 */

interface TimedEntry {
  readonly at: number
  readonly value: unknown
}

export class QuotaCacheSlot {
  private readonly now: () => number
  private successEntry: TimedEntry | undefined
  private failureEntry: TimedEntry | undefined

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  get<T>(ttlMs: number): T | undefined {
    if (this.successEntry === undefined) return undefined
    if (ttlMs !== Infinity && this.now() - this.successEntry.at >= ttlMs) return undefined
    return this.successEntry.value as T
  }

  set<T>(value: T): void {
    this.successEntry = { at: this.now(), value }
    this.failureEntry = undefined
  }

  getFailure<T>(ttlMs: number): T | undefined {
    if (this.failureEntry === undefined) return undefined
    if (this.now() - this.failureEntry.at >= ttlMs) return undefined
    return this.failureEntry.value as T
  }

  setFailure<T>(value: T): void {
    this.failureEntry = { at: this.now(), value }
  }

  clear(): void {
    this.successEntry = undefined
    this.failureEntry = undefined
  }
}
