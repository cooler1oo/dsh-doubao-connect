/**
 * Per-account persistent RiskCircuit (60-minute default cooldown lock after 710022004).
 *
 * Each `AccountSession` owns its own `RiskCircuitStore` backed by an isolated
 * state file so one account's slider challenge never blocks another account.
 *
 * @module dsh-doubao-connect/infra/account/risk-circuit
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const CODE_RISK_RATE_LIMITED = 710022004
export const DEFAULT_RISK_COOLDOWN_MS = 60 * 60 * 1000

export interface RiskCircuitState {
  until?: number
  updatedAt?: string
  reason?: string
}

export class RiskCircuitBlockedError extends Error {
  readonly code = CODE_RISK_RATE_LIMITED
  readonly kind = 'rate_limited' as const
  readonly rateLimited = true
  readonly local = true
  readonly remainingMs: number

  constructor(remainingMs: number) {
    const minutes = Math.max(1, Math.ceil(remainingMs / 60_000))
    super(`豆包风控冷却中，约 ${minutes} 分钟后再试。本次没有向上游发送请求。`)
    this.name = 'RiskCircuitBlockedError'
    this.remainingMs = remainingMs
  }
}

export interface RiskCircuitStoreOptions {
  statePath?: string
  cooldownMs?: number
  now?: () => number
}

function readEnvDuration(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

export function defaultRiskStatePath(accountId = 'primary'): string {
  if (accountId === 'primary' && process.env.DSH_DOUBAO_CONNECT_RISK_STATE_PATH) {
    return process.env.DSH_DOUBAO_CONNECT_RISK_STATE_PATH
  }
  const suffix = accountId === 'primary' ? '' : `-${accountId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
  return join(homedir(), '.dsh', `dsh-doubao-connect-risk-circuit${suffix}.json`)
}

export class RiskCircuitStore {
  private readonly customStatePath: string | undefined
  private readonly customCooldownMs: number | undefined
  private readonly now: () => number
  private readonly accountId: string

  constructor(accountId: string, options: RiskCircuitStoreOptions = {}) {
    this.accountId = accountId
    this.customStatePath = options.statePath
    this.customCooldownMs = options.cooldownMs
    this.now = options.now ?? Date.now
  }

  private resolveStatePath(): string {
    return this.customStatePath ?? defaultRiskStatePath(this.accountId)
  }

  private resolveCooldownMs(): number {
    if (this.customCooldownMs !== undefined) return this.customCooldownMs
    return readEnvDuration('DSH_DOUBAO_CONNECT_RISK_COOLDOWN_MS', DEFAULT_RISK_COOLDOWN_MS)
  }

  private readState(): RiskCircuitState | undefined {
    try {
      return JSON.parse(readFileSync(this.resolveStatePath(), 'utf8')) as RiskCircuitState
    } catch {
      return undefined
    }
  }

  remainingMs(): number {
    const until = this.readState()?.until
    return typeof until === 'number' ? Math.max(0, until - this.now()) : 0
  }

  isOpen(): boolean {
    return this.remainingMs() > 0
  }

  assertNotOpen(): void {
    const remaining = this.remainingMs()
    if (remaining > 0) {
      throw new RiskCircuitBlockedError(remaining)
    }
  }

  open(reason?: string): void {
    const cooldownMs = this.resolveCooldownMs()
    if (cooldownMs <= 0) return
    const path = this.resolveStatePath()
    const until = this.now() + cooldownMs
    mkdirSync(dirname(path), { recursive: true })
    const state: RiskCircuitState = {
      until,
      updatedAt: new Date(this.now()).toISOString(),
      ...(reason === undefined ? {} : { reason }),
    }
    writeFileSync(path, JSON.stringify(state), 'utf8')
  }

  clear(): void {
    const state = this.readState()
    if (state?.until === undefined || state.until <= 0) return
    const path = this.resolveStatePath()
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(
      path,
      JSON.stringify({ until: 0, updatedAt: new Date(this.now()).toISOString() }),
      'utf8',
    )
  }
}
