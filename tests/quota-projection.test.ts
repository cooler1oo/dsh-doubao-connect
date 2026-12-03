import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountSession, REQUIRED_COOKIE_NAMES } from '../src/infra/account/index.ts'
import { fetchQuota, invalidateQuotaCache, projectQuotaView } from '../src/infra/quota/index.ts'
import { TEST_WEB_FINGERPRINT } from './setup-env.ts'

let dir = ''

function makeSession(cooldownMs = 60_000): AccountSession {
  return new AccountSession({
    accountId: 'quota-acct',
    credentialsPath: join(dir, 'creds.dat'),
    riskStatePath: join(dir, 'circuit.json'),
    riskCooldownMs: cooldownMs,
    minIntervalMs: 0,
    jitterMaxMs: 0,
    loadCredentials: () => ({
      ok: true,
      header: 'sessionid=test-cookie',
      pairs: new Map(REQUIRED_COOKIE_NAMES.map((name) => [name, 'val'])),
    }),
    loadFingerprint: () => ({
      userAgent: TEST_WEB_FINGERPRINT.userAgent,
      referer: TEST_WEB_FINGERPRINT.referer,
      secChUa: TEST_WEB_FINGERPRINT.secChUa,
      secChUaMobile: TEST_WEB_FINGERPRINT.secChUaMobile,
      secChUaPlatform: TEST_WEB_FINGERPRINT.secChUaPlatform,
      query: { ...TEST_WEB_FINGERPRINT.query },
    }),
  })
}

function quotaResponse(usedAmount = '449', totalAmount = '9,000'): Response {
  return new Response(
    JSON.stringify({
      code: 0,
      data: {
        current_subscription: { display: { short_name: '标准套餐' } },
        member_info: { hasActiveSubscription: true },
        window_limit_section: {
          usage_exhausted: false,
          window_limit_groups: [{
            window_limits: [{
              window_type: 4,
              used_percent: 5,
              used_amount: usedAmount,
              total_amount: totalAmount,
              start_time: 1_000,
              end_time: 9_000_000,
            }],
          }],
        },
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-quota-proj-'))
  invalidateQuotaCache()
})

afterEach(() => {
  vi.unstubAllGlobals()
  invalidateQuotaCache()
  rmSync(dir, { recursive: true, force: true })
})

describe('src/infra/quota unique projection & cooldown caching', () => {
  it('returns cached quota during risk cooldown without hitting upstream, and allows explicit --force probe', async () => {
    const session = makeSession(60_000)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(quotaResponse('449', '9,000'))
      .mockResolvedValueOnce(quotaResponse('500', '9,000'))
    vi.stubGlobal('fetch', fetchMock)

    // Populate cache while healthy
    const first = await fetchQuota({ session })
    expect(first.error).toBeUndefined()
    expect(first.plan).toBe('标准套餐')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Open risk circuit -> normal fetchQuota returns cached reading with 0 upstream calls
    session.openRiskCircuit(session.getEpoch(), '710022004')
    const duringCooldown = await fetchQuota({ session })
    expect(duringCooldown.plan).toBe('标准套餐')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Explicit force: true probes upstream even during cooldown (e.g. doctor --force)
    const forced = await fetchQuota({ session, force: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(forced.windows[0]?.usedAmount).toBe(500)
  })

  it('projects DoubaoQuota into the shared DoubaoQuotaView shape', async () => {
    const session = makeSession(60_000)
    vi.stubGlobal('fetch', vi.fn(async () => quotaResponse('449', '9,000')))

    const quota = await fetchQuota({ session })
    const view = projectQuotaView(quota, 'browser-session', 2_000)
    expect(view.ok).toBe(true)
    expect(view.profile).toBe('browser-session')
    expect(view.plan).toBe('标准套餐')
    expect(view.available).toBe(8551)
    expect(view.windows.package?.usedPercent).toBe(5)
    expect(view.windows.package?.resetsInMs).toBe(8_998_000)
  })
})
