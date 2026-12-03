/**
 * Lane C account reachability probe that does not consume inference quota
 * (`src/infra/upstream/account-probe.ts`, ADR-0001).
 *
 *   - Respects active `RiskCircuit` unless `force: true` (0 upstream calls).
 *   - Catches `FingerprintMissingError` and returns structured `fingerprint_missing`.
 *   - Opens `RiskCircuit` on `710022004`; clears it on healthy signed-in reply.
 *
 * @module dsh-doubao-connect/infra/upstream/account-probe
 */
import { ACCOUNT_ENDPOINT, CODE_RATE_LIMITED } from '../../domain/wire/index.ts'
import {
  FingerprintMissingError,
  buildApiHeaders,
  buildApiQueryUrl,
  readAccountFingerprint,
  type AccountSession,
  type DoubaoCredentials,
} from '../account/index.ts'

export interface ProbeAccountOptions {
  force?: boolean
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
  if (session !== undefined && session.isRiskCircuitOpen() && options.force !== true) {
    const remainingMs = session.riskCircuitRemainingMs()
    const remainingMin = Math.max(1, Math.ceil(remainingMs / 60_000))
    return {
      ok: false,
      code: 'risk_circuit_open',
      remainingMs,
      detail: `豆包风控冷却中（剩余约 ${remainingMin} 分钟），已跳过账号探测。`,
    }
  }
  const capturedEpoch = session?.getEpoch()
  try {
    const fingerprint = session?.getFingerprint() ?? readAccountFingerprint()
    const url = session !== undefined
      ? session.buildApiQueryUrl(ACCOUNT_ENDPOINT, undefined, credentials)
      : buildApiQueryUrl(ACCOUNT_ENDPOINT, fingerprint, credentials.pairs.get('msToken'))
    const headers = session !== undefined
      ? session.buildApiHeaders(undefined, credentials)
      : buildApiHeaders({
          fingerprint,
          cookieHeader: credentials.header,
        })
    delete headers['content-type']
    delete headers['last-event-id']
    const response = await fetch(url, { method: 'GET', headers })
    if (session !== undefined && capturedEpoch !== undefined) {
      session.absorbSetCookies(capturedEpoch, response.headers)
    }
    const payload = (await response.json()) as {
      code?: unknown
      msg?: unknown
      message?: unknown
      data?: { name?: string; is_blocked?: number }
    }
    if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` }
    if (payload.code === CODE_RATE_LIMITED) {
      const msg = typeof payload.msg === 'string' && payload.msg !== ''
        ? payload.msg
        : typeof payload.message === 'string' ? payload.message : ''
      const detail = `Doubao risk challenge (710022004)${msg ? `: ${msg}` : ''}`
      if (session !== undefined && capturedEpoch !== undefined) {
        session.openRiskCircuit(capturedEpoch, detail)
      }
      return { ok: false, code: 'rate_limited', detail }
    }
    if (payload.data?.name) {
      if (session !== undefined && capturedEpoch !== undefined) {
        session.clearRiskCircuit(capturedEpoch)
      }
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
