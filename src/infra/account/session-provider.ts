/**
 * Phase-1 -> Phase-2 zero-rework seam for multi-account pool support (ADR-0001).
 *
 * Locked 3-method interface:
 *   - `acquireForTurn(sessionKey?, excludeAccountIds?)`
 *   - `getPrimary()`
 *   - `list()`
 *
 * Phase 1 uses `SingleAccountSessionProvider`; Phase 2 drops in
 * `AccountPoolSessionProvider` without touching callers.
 *
 * @module dsh-doubao-connect/infra/account/session-provider
 */
import { AccountSession } from './account-session.ts'

export interface AccountSessionProvider {
  acquireForTurn(sessionKey?: string, excludeAccountIds?: ReadonlySet<string>): AccountSession
  getPrimary(): AccountSession
  list(): readonly AccountSession[]
}

export class NoAvailableAccountError extends Error {
  readonly excludedAccountIds: readonly string[]

  constructor(excludedAccountIds: ReadonlySet<string>) {
    super(`没有可用的豆包账号会话（已排除：${[...excludedAccountIds].join(', ')}）。`)
    this.name = 'NoAvailableAccountError'
    this.excludedAccountIds = [...excludedAccountIds]
  }
}

export class SingleAccountSessionProvider implements AccountSessionProvider {
  private readonly primary: AccountSession

  constructor(primary: AccountSession = new AccountSession()) {
    this.primary = primary
  }

  acquireForTurn(_sessionKey?: string, excludeAccountIds?: ReadonlySet<string>): AccountSession {
    if (excludeAccountIds !== undefined && excludeAccountIds.has(this.primary.accountId)) {
      throw new NoAvailableAccountError(excludeAccountIds)
    }
    return this.primary
  }

  getPrimary(): AccountSession {
    return this.primary
  }

  list(): readonly AccountSession[] {
    return [this.primary]
  }
}
