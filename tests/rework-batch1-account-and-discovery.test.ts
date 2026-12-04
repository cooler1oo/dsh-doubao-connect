/**
 * Rework Batch 1 (#38) TDD seam regression tests:
 *   - AccountSession unified private HTTP protocol (injected fake fetch + memory storage)
 *   - RiskCircuit isolation (quota/probe NEVER clear; onRelogin explicitly clears)
 *   - cli-probe default RiskCircuit compliance + explicit --force flag
 *   - Fail-Closed WebFingerprint -> 4xx `fingerprint_missing` mapping through TurnExecutor & LoopbackShim
 *   - Non-2xx status-before-JSON in probeAccount & non-2xx business code extraction + credential override in uploadImages
 *   - ModelDiscovery narrow 4-method seam bound to AccountSession (timeout, RiskCircuit, 710012001)
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DOUBAO_MODELS, isImageModelId } from '../src/domain/catalog/index.ts'
import { ConversationStore } from '../src/domain/session/index.ts'
import { DoubaoStatsTracker } from '../src/domain/stats/index.ts'
import {
  DoubaoUpstreamError,
  KIND_STATUS,
  classifyDoubaoFailure,
  errorCodeFor,
  isRetryableFailure,
} from '../src/domain/wire/index.ts'
import {
  AccountSession,
  SingleAccountSessionProvider,
  type WebFingerprint,
} from '../src/infra/account/index.ts'
import { createModelDiscovery } from '../src/infra/discovery/index.ts'
import { fetchQuota } from '../src/infra/quota/index.ts'
import { uploadImages } from '../src/infra/upload/index.ts'
import { UpstreamTransport, probeAccount, runToolLocalResponder } from '../src/infra/upstream/index.ts'
import { parseProbeArgs, main as runCliProbe } from '../src/app/cli/cli-probe.ts'
import { createLoopbackShim } from '../src/app/shim/index.ts'
import { TurnExecutor } from '../src/app/turn/index.ts'
import {
  TEST_FINGERPRINT,
  jsonResponse,
  makeTestCredentials,
  makeTestSession,
} from './helpers/test-session.ts'

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

describe('Rework #38: AccountSession HTTP protocol, RiskCircuit isolation & ModelDiscovery seam', () => {
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-rework38-'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('routes quota, probe, and tool_local through AccountSession injected fetch with WebFingerprint & Set-Cookie absorption', async () => {
    const seenUrls: string[] = []
    const seenUAs: string[] = []
    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      seenUrls.push(url)
      seenUAs.push(String((init?.headers as Record<string, string>)?.['User-Agent'] ?? ''))
      if (url.includes('/quota')) {
        return jsonResponse(
          { code: 0, data: { window_limit_section: { usage_exhausted: false, window_limit_groups: [] } } },
          { headers: { 'x-ms-token': 'rotated-from-quota', 'set-cookie': 'ttwid=from-quota; Path=/' } },
        )
      }
      if (url.includes('/account')) {
        return jsonResponse(
          { code: 0, data: { name: 'tester' } },
          { headers: { 'x-ms-token': 'rotated-from-probe' } },
        )
      }
      return jsonResponse({ code: 0, data: { msgs: [{ body: { agent_finished: true } }] } })
    })

    const session = makeTestSession({
      tag: 'http-seam',
      tempDir,
      credentials: makeTestCredentials('seam', 'ms-init'),
      fetch: fakeFetch,
    })

    const quota = await fetchQuota({ session })
    expect(quota.error).toBeUndefined()
    expect(session.getEffectiveMsToken()).toBe('rotated-from-quota')
    expect(session.buildApiHeaders().cookie).toContain('ttwid=from-quota')

    const probe = await probeAccount(session.getCredentials(), session)
    expect(probe.ok).toBe(true)
    expect(session.getEffectiveMsToken()).toBe('rotated-from-probe')

    const ac = new AbortController()
    await runToolLocalResponder({
      uniqueKey: 'uk-1',
      session,
      capturedEpoch: session.getEpoch(),
      isStreamDone: () => false,
      signal: ac.signal,
      declaredTools: [],
      onToolCalls: () => {},
      pollIntervalMs: 1,
    })

    expect(fakeFetch).toHaveBeenCalledTimes(3)
    expect(seenUAs.every((ua) => ua === TEST_FINGERPRINT.userAgent)).toBe(true)
    expect(seenUrls.every((u) => new URL(u).searchParams.get('aid') === TEST_FINGERPRINT.query.aid)).toBe(true)
  })

  it('never clears RiskCircuit from fetchQuota or probeAccount; only onRelogin clears it', async () => {
    const fakeFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/account')) return jsonResponse({ code: 0, data: { name: 'tester' } })
      return jsonResponse({
        code: 0,
        data: { window_limit_section: { usage_exhausted: false, window_limit_groups: [] } },
      })
    })
    const session = makeTestSession({
      tag: 'risk-isolation',
      tempDir,
      riskCooldownMs: 60_000,
      fetch: fakeFetch,
    })
    session.openRiskCircuit(session.getEpoch(), '710022004 chat risk')
    expect(session.isRiskCircuitOpen()).toBe(true)

    const forcedQuota = await fetchQuota({ session, force: true })
    expect(forcedQuota.error).toBeUndefined()
    expect(session.isRiskCircuitOpen()).toBe(true)

    const forcedProbe = await probeAccount(session.getCredentials(), session, { force: true })
    expect(forcedProbe.ok).toBe(true)
    expect(session.isRiskCircuitOpen()).toBe(true)

    const nextEpoch = session.onRelogin(makeTestCredentials('fresh').pairs, TEST_FINGERPRINT)
    expect(nextEpoch).toBeGreaterThan(1)
    expect(session.isRiskCircuitOpen()).toBe(false)
  })

  it('checks HTTP status before parsing JSON in probeAccount (no JSON syntax error on 502 HTML)', async () => {
    const session = makeTestSession({
      tag: 'probe-502',
      tempDir,
      fetch: async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
    })
    const result = await probeAccount(session.getCredentials(), session)
    expect(result.ok).toBe(false)
    expect(result.detail).toBe('HTTP 502')
  })

  it('honors explicit credentials override in uploadImages even when AccountSession is provided, and extracts non-2xx business codes', async () => {
    const seenCookies: string[] = []
    const session = makeTestSession({
      tag: 'upload-override',
      tempDir,
      credentials: makeTestCredentials('session-default', 'ms-session'),
      riskCooldownMs: 60_000,
      fetch: async (_input, init) => {
        seenCookies.push(String((init?.headers as Record<string, string>)?.cookie ?? ''))
        // Return HTTP 429 with JSON business code 710022004
        return new Response(JSON.stringify({ code: 710022004, msg: 'slider on non-2xx' }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    const overrideCreds = makeTestCredentials('explicit-override', 'ms-override')

    await expect(
      uploadImages([{ bytes: PNG_1X1, mime: 'image/png', name: 'a.png' }], {
        session,
        credentials: overrideCreds,
        metadataJitterMs: 0,
      }),
    ).rejects.toThrow(/710022004/)

    expect(seenCookies[0]).toContain('sid-explicit-override')
    expect(seenCookies[0]).not.toContain('sid-session-default')
    expect(session.isRiskCircuitOpen()).toBe(true)
  })

  it('extracts 710012001 session_dead from non-2xx upload step and invalidates epoch', async () => {
    const session = makeTestSession({
      tag: 'upload-dead',
      tempDir,
      fetch: async () => new Response(JSON.stringify({ code: 710012001, msg: 'session expired' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    })
    const beforeEpoch = session.getEpoch()

    await expect(
      uploadImages([{ bytes: PNG_1X1, mime: 'image/png', name: 'b.png' }], {
        session,
        metadataJitterMs: 0,
      }),
    ).rejects.toThrow(/710012001/)

    expect(session.getEpoch()).toBe(beforeEpoch + 1)
  })

  it('maps missing WebFingerprint to 4xx fingerprint_missing in wire errors, TurnExecutor, and LoopbackShim', async () => {
    expect(KIND_STATUS.fingerprint_missing).toBeGreaterThanOrEqual(400)
    expect(KIND_STATUS.fingerprint_missing).toBeLessThan(500)
    expect(errorCodeFor('fingerprint_missing', false)).toBe('fingerprint_missing')
    const wireErr = new DoubaoUpstreamError('missing fp', undefined, false, { kind: 'fingerprint_missing', httpStatus: 412 })
    expect(classifyDoubaoFailure(wireErr)).toBe('fingerprint_missing')
    expect(isRetryableFailure(wireErr)).toBe(false)

    const session = makeTestSession({
      tag: 'no-fp-shim',
      tempDir,
      fingerprint: null,
    })
    const executor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(session),
      sessions: new ConversationStore(),
      stats: new DoubaoStatsTracker(),
      transport: new UpstreamTransport(),
      fetchQuota: async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }),
    })
    const shim = createLoopbackShim({ turnExecutor: executor })
    try {
      const baseUrl = await shim.baseUrl()
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${shim.token()}`,
        },
        body: JSON.stringify({
          model: '0',
          stream: false,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      })
      expect(res.status).toBe(412)
      expect(res.headers.get('x-should-retry')).toBe('false')
      const body = await res.json() as { error?: { code?: string; type?: string } }
      expect(body.error?.code).toBe('fingerprint_missing')
    } finally {
      await shim.close()
    }
  })

  it('respects RiskCircuit by default in cli-probe (0 upstream calls) and supports explicit --force', async () => {
    expect(parseProbeArgs([]).force).toBe(false)
    expect(parseProbeArgs(['--force']).force).toBe(true)

    let calls = 0
    const session = makeTestSession({
      tag: 'cli-probe',
      tempDir,
      riskCooldownMs: 60_000,
      fetch: async () => {
        calls += 1
        return jsonResponse({ code: 0, data: { name: 'tester' } })
      },
    })
    session.openRiskCircuit(session.getEpoch(), '710022004')

    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const exitCode = await runCliProbe(['--json'], { session })
      expect(exitCode).toBe(3)
      expect(calls).toBe(0)
    } finally {
      writeSpy.mockRestore()
    }
  })

  it('exposes narrow 4-method ModelDiscovery bound to AccountSession with timeout, RiskCircuit, and 710012001 handling', async () => {
    let calls = 0
    const session = makeTestSession({
      tag: 'disc-narrow',
      tempDir,
      riskCooldownMs: 60_000,
      fetch: async (_input, init) => {
        calls += 1
        if (calls === 1) {
          // Simulate hung upstream to verify timeout aborts cleanly
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('timeout abort')), { once: true })
          })
        }
        return jsonResponse({ code: 710012001, msg: 'session expired' })
      },
    })

    const discovery = createModelDiscovery({
      session,
      listProfileDirs: () => [],
      httpTimeoutMs: 30,
    })

    // Narrow 4-method surface
    expect(Object.keys(discovery).sort()).toEqual(['catalogEntries', 'list', 'refresh', 'resolveRequest'])

    // 1. Timeout degrades gracefully to static catalog without hanging
    const afterTimeout = await discovery.refresh({ force: true })
    expect(afterTimeout.length).toBe(DOUBAO_MODELS.length)
    expect(calls).toBe(1)

    // 2. NEW-01: brief_list uses invalidateOnAuthFailure: false so 710012001 degrades gracefully without wiping disk credentials
    const epochBefore = session.getEpoch()
    await discovery.refresh({ force: true })
    expect(calls).toBe(2)
    expect(session.getEpoch()).toBe(epochBefore)

    // 3. Open RiskCircuit -> 0 upstream calls
    session.openRiskCircuit(session.getEpoch(), '710022004')
    await discovery.refresh({ force: true })
    expect(calls).toBe(2)
  })

  it('removes hardcoded bare HTTP login probe and keeps canonical image-model helper & AccountSession size', () => {
    const root = resolve(import.meta.dirname, '..')
    const browserLoginSrc = readFileSync(join(root, 'src', 'infra', 'account', 'browser-login.ts'), 'utf8')
    expect(browserLoginSrc).not.toContain('aid=497858')
    expect(browserLoginSrc).toContain('verifySessionViaCdp')

    const accountSessionLines = readFileSync(join(root, 'src', 'infra', 'account', 'account-session.ts'), 'utf8').split('\n').length
    expect(accountSessionLines).toBeLessThan(420)

    expect(isImageModelId('image-gen')).toBe(true)
    expect(isImageModelId('doubao/image-gen')).toBe(true)
    expect(isImageModelId('0')).toBe(false)
  })
})
