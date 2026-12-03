import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountSession, REQUIRED_COOKIE_NAMES } from '../src/infra/account/index.ts'
import { runToolLocalResponder } from '../src/infra/upstream/index.ts'
import { TEST_WEB_FINGERPRINT } from './setup-env.ts'

let dir = ''

function makeSession(cooldownMs = 60_000): AccountSession {
  return new AccountSession({
    accountId: 'test-acct',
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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-tool-local-'))
})

afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

describe('Lane B tool_local risk control & backoff', () => {
  it('opens RiskCircuit and aborts the turn immediately on 710022004', async () => {
    const session = makeSession(60_000)
    const capturedEpoch = session.getEpoch()
    const turnAbort = new AbortController()
    const fatalErrors: unknown[] = []

    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ code: 710022004, msg: 'rate limited' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    vi.stubGlobal('fetch', fetchMock)

    await runToolLocalResponder({
      uniqueKey: 'u1',
      session,
      capturedEpoch,
      isStreamDone: () => false,
      signal: session.createTurnAbortSignal(turnAbort.signal),
      declaredTools: [],
      onToolCalls: () => {},
      onFatalError: (err) => {
        fatalErrors.push(err)
        turnAbort.abort(err)
      },
      pollIntervalMs: 1,
      baseBackoffMs: 1,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(session.isRiskCircuitOpen()).toBe(true)
    expect(turnAbort.signal.aborted).toBe(true)
    expect(fatalErrors).toHaveLength(1)
    expect(fatalErrors[0]).toMatchObject({ code: 710022004, rateLimited: true })
  })

  it('invalidates epoch and aborts the turn immediately on 710012001', async () => {
    const session = makeSession(60_000)
    const capturedEpoch = session.getEpoch()
    const turnAbort = new AbortController()
    const fatalErrors: unknown[] = []

    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ code: 710012001, msg: 'session expired' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    vi.stubGlobal('fetch', fetchMock)

    await runToolLocalResponder({
      uniqueKey: 'u2',
      session,
      capturedEpoch,
      isStreamDone: () => false,
      signal: session.createTurnAbortSignal(turnAbort.signal),
      declaredTools: [],
      onToolCalls: () => {},
      onFatalError: (err) => {
        fatalErrors.push(err)
        turnAbort.abort(err)
      },
      pollIntervalMs: 1,
      baseBackoffMs: 1,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(session.getEpoch()).toBe(capturedEpoch + 1)
    expect(turnAbort.signal.aborted).toBe(true)
    expect(fatalErrors).toHaveLength(1)
    expect(fatalErrors[0]).toMatchObject({ code: 710012001 })
  })

  it('does NOT count normal not-ready 710010702 polling responses toward the 5-error cap', async () => {
    const session = makeSession(60_000)
    const capturedEpoch = session.getEpoch()
    let calls = 0
    let finished = false

    const fetchMock = vi.fn(async () => {
      calls += 1
      // Return 8 consecutive 710010702 ("seq not created yet"), then agent_finished
      if (calls <= 8) {
        return new Response(
          JSON.stringify({ code: 710010702, msg: 'msg not ready' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      finished = true
      return new Response(
        JSON.stringify({
          code: 0,
          data: { msgs: [{ body: { agent_finished: { status: 'ok' } } }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    await runToolLocalResponder({
      uniqueKey: 'u3',
      session,
      capturedEpoch,
      isStreamDone: () => false,
      signal: session.createTurnAbortSignal(),
      declaredTools: [],
      onToolCalls: () => {},
      pollIntervalMs: 1,
      baseBackoffMs: 1,
    })

    expect(calls).toBe(9)
    expect(finished).toBe(true)
    expect(session.isRiskCircuitOpen()).toBe(false)
  })

  it('uses exponential backoff and stops after 5 consecutive unexpected errors', async () => {
    const session = makeSession(60_000)
    const capturedEpoch = session.getEpoch()
    const delays: number[] = []
    let calls = 0

    const fetchMock = vi.fn(async () => {
      calls += 1
      return new Response(
        JSON.stringify({ code: 500123, msg: 'unexpected upstream glitch' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    await runToolLocalResponder({
      uniqueKey: 'u4',
      session,
      capturedEpoch,
      isStreamDone: () => false,
      signal: session.createTurnAbortSignal(),
      declaredTools: [],
      onToolCalls: () => {},
      pollIntervalMs: 10,
      baseBackoffMs: 20,
      sleep: async (ms) => { delays.push(ms) },
    })

    expect(calls).toBe(5)
    // Backoff after error 1..4: 20, 40, 80, 160 (stops immediately on 5th)
    expect(delays).toEqual([20, 40, 80, 160])
    expect(session.isRiskCircuitOpen()).toBe(false)
  })
})
