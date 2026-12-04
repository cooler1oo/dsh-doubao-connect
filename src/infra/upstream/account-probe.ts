/**
 * Lane C account reachability probe that does not consume inference quota
 * (`src/infra/upstream/account-probe.ts`, ADR-0001).
 *
 *   - Routes HTTP through `AccountSession.requestApi()` (private `doubao-http.ts`).
 *   - Respects active `RiskCircuit` unless `force: true` (0 upstream calls).
 *   - Checks HTTP status before reading JSON payload, while still honoring
 *     extracted `710022004` risk codes.
 *   - Catches `FingerprintMissingError` and returns structured `fingerprint_missing`.
 *   - Opens `RiskCircuit` on `710022004`; NEVER clears `RiskCircuit` (ADR-0001 §3).
 *
 * @module dsh-doubao-connect/infra/upstream/account-probe
 */
import { ACCOUNT_ENDPOINT } from '../../domain/wire/index.ts'
import {
  AccountSession,
  FingerprintMissingError,
  type DoubaoCredentials,
} from '../account/index.ts'

export interface ProbeAccountOptions {
  force?: boolean
  signal?: AbortSignal
}

export interface ProbeAccountResult {
  ok: boolean
  detail: string
  code?: 'fingerprint_missing' | 'risk_circuit_open' | 'rate_limited'
  remainingMs?: number
}

/** Quick Lane C reachability probe that does not consume inference quota. */
export async function probeAccount(
  credentials: DoubaoCredentials,
  session?: AccountSession,
  options: ProbeAccountOptions = {},
): Promise<ProbeAccountResult> {
  if (!credentials.ok) return { ok: false, detail: credentials.reason ?? 'no credentials' }
  const activeSession = session ?? new AccountSession({
    accountId: 'ephemeral-probe',
    loadCredentials: () => credentials,
  })
  if (activeSession.isRiskCircuitOpen() && options.force !== true) {
    const remainingMs = activeSession.riskCircuitRemainingMs()
    const remainingMin = Math.max(1, Math.ceil(remainingMs / 60_000))
    return {
      ok: false,
      code: 'risk_circuit_open',
      remainingMs,
      detail: `豆包风控冷却中（剩余约 ${remainingMin} 分钟），已跳过账号探测。`,
    }
  }
  const capturedEpoch = activeSession.getEpoch()
  try {
    const res = await activeSession.requestApi<{
      code?: unknown
      msg?: unknown
      message?: unknown
      data?: { name?: string; is_blocked?: number }
    }>({
      endpoint: ACCOUNT_ENDPOINT,
      method: 'GET',
      stripHeaders: ['content-type', 'last-event-id'],
      credentials,
      capturedEpoch,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      respectRiskCircuit: false,
      invalidateOnAuthFailure: false,
    })

    if (res.riskTriggered) {
      const detail = `Doubao risk challenge (710022004)${res.businessMessage ? `: ${res.businessMessage}` : ''}`
      return { ok: false, code: 'rate_limited', detail }
    }
    if (!res.ok) {
      return { ok: false, detail: `HTTP ${res.httpStatus}` }
    }
    if (res.payload === undefined) {
      return { ok: false, detail: 'invalid JSON response from server' }
    }
    if (res.payload.data?.name) {
      return { ok: true, detail: 'signed in' }
    }
    return { ok: false, detail: 'session rejected by server' }
  } catch (error) {
    if (error instanceof FingerprintMissingError) {
      return {
        ok: false,
        code: 'fingerprint_missing',
        detail: `fingerprint_missing: ${error.message}`,
      }
    }
    return { ok: false, detail: (error as Error).message }
  }
}
