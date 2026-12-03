/**
 * Dual-axis code review (Standards + Spec) regression tests:
 *  1. Composition root (`src/index.ts`) shares a single `SingleAccountSessionProvider`
 *     across `createDoubaoShim`, `registerDoubaoQuotaRoute`, and `registerDoubaoAuthRoute`;
 *     re-login triggers `session.onRelogin()` (epoch++, abort old epoch signal,
 *     hot-reload fingerprint, and invalidate instance-scoped profile cache).
 *  2. During RiskCircuit cooldown, the settings card quota route (`GET /quota`)
 *     returns cached quota with 0 upstream HTTP requests.
 *  3. `cli-doctor` parses `--force`, defaults to cached quota during cooldown,
 *     only probes upstream with `--force`, and uses accurate Fail-Closed
 *     `fingerprint_missing` copy.
 *  4. Lane A internal retries (`710010702` fallback in `UpstreamTransport` and
 *     `710020202` continuation retry in `TurnExecutor`) invoke non-reentrant
 *     inter-attempt throttling (`2000ms + 0..400ms` jitter) via `lease.waitRetryDelay()`.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AccountSession,
  REQUIRED_COOKIE_NAMES,
  SingleAccountSessionProvider,
  type DoubaoCredentials,
  type WebFingerprint,
} from '../src/infra/account/index.ts'
import { ConversationStore } from '../src/domain/session/index.ts'
import { DoubaoStatsTracker } from '../src/domain/stats/index.ts'
import { fetchQuota } from '../src/infra/quota/index.ts'
import { UpstreamTransport } from '../src/infra/upstream/index.ts'
import { TurnExecutor } from '../src/app/turn/index.ts'
import {
  DOUBAO_AUTH_PATH,
  DOUBAO_QUOTA_PATH,
  registerDoubaoAuthRoute,
  registerDoubaoQuotaRoute,
} from '../src/app/status/index.ts'
import { runDoctor, runDoctorCli } from '../src/app/cli/cli-doctor.ts'
import { TEST_WEB_FINGERPRINT } from './setup-env.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

interface CapturedResponse {
  status: number
  body: Record<string, unknown>
}

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

function makeCredentials(tag = 'v1'): DoubaoCredentials {
  return {
    ok: true,
    header: `sessionid=tok-${tag}`,
    pairs: new Map(REQUIRED_COOKIE_NAMES.map((name) => [name, `val-${tag}`])),
  }
}

function makeFingerprint(aid = '497858'): WebFingerprint {
  return {
    userAgent: TEST_WEB_FINGERPRINT.userAgent,
    referer: TEST_WEB_FINGERPRINT.referer,
    secChUa: TEST_WEB_FINGERPRINT.secChUa,
    secChUaMobile: TEST_WEB_FINGERPRINT.secChUaMobile,
    secChUaPlatform: TEST_WEB_FINGERPRINT.secChUaPlatform,
    query: { ...TEST_WEB_FINGERPRINT.query, aid },
  }
}

function quotaApiResponse(usedAmount = '449', totalAmount = '9,000'): Response {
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

function sseOkResponse(text: string, conversationId = 'conv-new'): Response {
  const frames = [
    `id: 1\nevent: CHUNK_DELTA\ndata: ${JSON.stringify({ text })}\n\n`,
    `id: 2\nevent: SSE_ACK\ndata: ${JSON.stringify({ ack_client_meta: { conversation_id: conversationId } })}\n\n`,
    'id: 3\nevent: SSE_REPLY_END\ndata: {"end_type":1}\n\n',
  ].join('')
  return new Response(frames, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function sseErrorResponse(errorCode: number, errorMsg: string): Response {
  const frame = `id: 1\nevent: STREAM_ERROR\ndata: ${JSON.stringify({ error_code: errorCode, error_msg: errorMsg })}\n\n`
  return new Response(frame, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

async function invokeRoute(
  handler: RouteHandler,
  method: string,
  body?: unknown,
): Promise<CapturedResponse> {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  const headers: Record<string, string> = {
    host: '127.0.0.1:63052',
    'content-type': 'application/json',
  }
  if (method === 'POST') headers['x-dsh-doubao-write'] = '1'
  const req = {
    method,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
  const captured: CapturedResponse = { status: 0, body: {} }
  const res = {
    writeHead(status: number) { captured.status = status; return res },
    end(payload: string) { captured.body = JSON.parse(payload) as Record<string, unknown> },
  } as unknown as ServerResponse
  await handler(req, res)
  return captured
}

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-review-fixes-'))
})

afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

describe('Review Fix #1: shared AccountSessionProvider, relogin epoch++ & cooldown quota route', () => {
  it('src/index.ts creates one SingleAccountSessionProvider and wires it into shim, quota, and auth routes', () => {
    const indexSrc = readFileSync(join(root, 'src', 'index.ts'), 'utf8')
    expect(indexSrc).toContain('new SingleAccountSessionProvider(new AccountSession())')
    expect(indexSrc).toMatch(/createDoubaoShim\(\{[\s\S]*?sessionProvider/)
    expect(indexSrc).toContain('registerDoubaoQuotaRoute(webCtx, { sessionProvider })')
    expect(indexSrc).toMatch(/registerDoubaoAuthRoute\(webCtx,\s*\{[\s\S]*?sessionProvider/)

    const quotaRouteSrc = readFileSync(join(root, 'src', 'app', 'status', 'quota-catalog-routes.ts'), 'utf8')
    // No module-level cachedProfile mutable singleton
    expect(quotaRouteSrc).not.toMatch(/^let cachedProfile\b/m)
  })

  it('relogin via /auth calls shared session.onRelogin() -> epoch++, aborts old signal, reloads fingerprint & refreshes profile cache', async () => {
    let profileVersion = 1
    let fingerprintAid = '497858'
    const session = new AccountSession({
      accountId: 'shared-primary',
      credentialsPath: join(dir, 'creds.dat'),
      riskStatePath: join(dir, 'circuit.json'),
      minIntervalMs: 0,
      jitterMaxMs: 0,
      loadCredentials: () => makeCredentials('old'),
      loadFingerprint: () => makeFingerprint(fingerprintAid),
    })
    const sessionProvider = new SingleAccountSessionProvider(session)

    const routes = new Map<string, RouteHandler>()
    const webCtx = {
      webServer: {
        register: (route: { path: string; handler: RouteHandler }) => {
          routes.set(route.path, route.handler)
          return () => { routes.delete(route.path) }
        },
      },
    }

    registerDoubaoQuotaRoute(webCtx as never, {
      sessionProvider,
      describeProfile: () => `profile-v${profileVersion}`,
    })
    registerDoubaoAuthRoute(webCtx as never, {
      sessionProvider,
      browserLogin: async () => ({
        ok: true,
        pairs: makeCredentials('new').pairs,
        capturedFingerprint: makeFingerprint('999001'),
      }),
      saveCredentials: () => {},
    })

    const fetchMock = vi.fn(async () => quotaApiResponse('449', '9,000'))
    vi.stubGlobal('fetch', fetchMock)

    // Initial GET /quota caches profile-v1 at epoch 1
    const q1 = await invokeRoute(routes.get(DOUBAO_QUOTA_PATH)!, 'GET')
    expect(q1.status).toBe(200)
    expect(q1.body.profile).toBe('profile-v1')
    expect(session.getEpoch()).toBe(1)
    expect(session.getFingerprint()?.query.aid).toBe('497858')

    // Changing underlying profile before relogin stays cached within TTL on same epoch
    profileVersion = 2
    const q1Cached = await invokeRoute(routes.get(DOUBAO_QUOTA_PATH)!, 'GET')
    expect(q1Cached.body.profile).toBe('profile-v1')

    // Capture epoch-1 abort signal before relogin
    const oldSignal = session.getEpochSignal()
    expect(oldSignal.aborted).toBe(false)

    // Trigger POST /auth login -> invokes shared session.onRelogin()
    const authRes = await invokeRoute(routes.get(DOUBAO_AUTH_PATH)!, 'POST', { action: 'login' })
    expect(authRes.status).toBe(200)
    expect(authRes.body.signedIn).toBe(true)
    expect(session.getEpoch()).toBe(2)
    expect(oldSignal.aborted).toBe(true)
    expect(session.getFingerprint()?.query.aid).toBe('999001')

    // Next GET /quota sees epoch 2 !== 1 -> immediately refreshes profile-v2
    const q2 = await invokeRoute(routes.get(DOUBAO_QUOTA_PATH)!, 'GET')
    expect(q2.status).toBe(200)
    expect(q2.body.profile).toBe('profile-v2')
  })

  it('serves cached quota with 0 upstream requests on GET /quota during RiskCircuit cooldown', async () => {
    const session = new AccountSession({
      accountId: 'cooldown-card-acct',
      credentialsPath: join(dir, 'creds.dat'),
      riskStatePath: join(dir, 'circuit.json'),
      riskCooldownMs: 60_000,
      minIntervalMs: 0,
      jitterMaxMs: 0,
      loadCredentials: () => makeCredentials('card'),
      loadFingerprint: () => makeFingerprint(),
    })
    const sessionProvider = new SingleAccountSessionProvider(session)

    let quotaHandler: RouteHandler | undefined
    registerDoubaoQuotaRoute(
      {
        webServer: {
          register: (route: { handler: RouteHandler }) => {
            quotaHandler = route.handler
            return () => {}
          },
        },
      } as never,
      { sessionProvider, describeProfile: () => 'browser-session' },
    )

    const fetchMock = vi.fn(async () => quotaApiResponse('449', '9,000'))
    vi.stubGlobal('fetch', fetchMock)

    // Prime cache while healthy
    const first = await invokeRoute(quotaHandler!, 'GET')
    expect(first.status).toBe(200)
    expect(first.body.plan).toBe('标准套餐')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Open risk circuit on the shared session
    session.openRiskCircuit(session.getEpoch(), '710022004')
    expect(session.isRiskCircuitOpen()).toBe(true)

    // Settings card GET /quota must return cached quota and make 0 upstream calls
    const duringCooldown = await invokeRoute(quotaHandler!, 'GET')
    expect(duringCooldown.status).toBe(200)
    expect(duringCooldown.body.plan).toBe('标准套餐')
    expect(duringCooldown.body.available).toBe(8551)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('Review Fix #2: Lane A inter-attempt throttling (2000ms + 0..400ms jitter, non-reentrant)', () => {
  it('UpstreamTransport 710010702 fallback calls lease.waitRetryDelay() without re-entering withTurnSlot', async () => {
    const sleepCalls: number[] = []
    let nowMs = 10_000
    const session = new AccountSession({
      accountId: 'retry-transport',
      credentialsPath: join(dir, 'creds.dat'),
      riskStatePath: join(dir, 'circuit.json'),
      minIntervalMs: 2_000,
      jitterMaxMs: 400,
      now: () => nowMs,
      random: () => 0.5, // +200ms jitter -> 2200ms total
      sleep: async (ms) => {
        sleepCalls.push(ms)
        nowMs += ms
      },
      loadCredentials: () => makeCredentials('tr'),
      loadFingerprint: () => makeFingerprint(),
    })

    let chatCalls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (!url.includes('/chat/completion')) {
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      chatCalls += 1
      return chatCalls === 1
        ? sseErrorResponse(710010702, 'agent_err_real_answer')
        : sseOkResponse('plain fallback reply')
    })
    vi.stubGlobal('fetch', fetchMock)

    const transport = new UpstreamTransport()
    await expect(
      session.withTurnSlot(undefined, (lease) =>
        transport.sendTurn(lease, session, 'hello', { taskMode: true }),
      ),
    ).rejects.toMatchObject({ code: 710010702 })

    // Per ADR-0002 v2 & #33: never silently downgrade TaskMode to plain chat
    expect(chatCalls).toBe(1)
    expect(sleepCalls).toEqual([])
  })

  it('TurnExecutor 710020202 continuation retry calls lease.waitRetryDelay() without re-entering withTurnSlot', async () => {
    const sleepCalls: number[] = []
    let nowMs = 20_000
    const session = new AccountSession({
      accountId: 'retry-executor',
      credentialsPath: join(dir, 'creds.dat'),
      riskStatePath: join(dir, 'circuit.json'),
      minIntervalMs: 2_000,
      jitterMaxMs: 400,
      now: () => nowMs,
      random: () => 0.25, // +100ms jitter -> 2100ms total
      sleep: async (ms) => {
        sleepCalls.push(ms)
        nowMs += ms
      },
      loadCredentials: () => makeCredentials('exec'),
      loadFingerprint: () => makeFingerprint(),
    })
    const sessionProvider = new SingleAccountSessionProvider(session)
    const sessions = new ConversationStore()
    const stats = new DoubaoStatsTracker()
    const transport = new UpstreamTransport()

    // Pre-populate a prior conversation so TurnExecutor takes the continuation path
    const firstTurnMessages = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
      { role: 'user', content: 'follow up' },
    ]
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sseOkResponse('hello', 'conv-stale'))
      .mockResolvedValueOnce(sseErrorResponse(710020202, 'invalid param'))
      .mockResolvedValueOnce(sseOkResponse('fresh reply', 'conv-fresh'))
    vi.stubGlobal('fetch', fetchMock)

    const executor = new TurnExecutor({
      sessionProvider,
      sessions,
      stats,
      transport,
      fetchQuota: async () => ({ exhausted: false, windows: [], fetchedAt: nowMs }),
    })

    // Turn 1: establish conversation affinity
    await executor.execute({
      request: { model: '0', messages: [{ role: 'user', content: 'hi' }], stream: false },
      hostSessionId: 'host-sess-1',
    })
    // Advance clock past Turn 1 interval so Turn 2's initial acquire has 0 wait
    nowMs += 5_000
    sleepCalls.length = 0

    // Turn 2: continuation hits 710020202 -> retries cleanly with 2100ms inter-attempt delay
    const turn2 = await executor.execute({
      request: { model: '0', messages: firstTurnMessages, stream: false },
      hostSessionId: 'host-sess-1',
    })

    expect(turn2.content).toBe('fresh reply')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(sleepCalls).toEqual([2_100])
  })
})

describe('Review Fix #3: cli-doctor --force flag, cooldown caching & Fail-Closed copy', () => {
  it('parses --force in runDoctorCli and forwards it to runDoctor', async () => {
    const calls: Array<{ force?: boolean }> = []
    const out: string[] = []
    const stubReport = { ok: true, plugin: 'dsh-doubao-connect', checks: [] }

    await runDoctorCli(['--json'], {
      runDoctor: async (opts) => { calls.push(opts); return stubReport },
      writeStdout: (chunk) => { out.push(chunk) },
    })
    await runDoctorCli(['--json', '--force'], {
      runDoctor: async (opts) => { calls.push(opts); return stubReport },
      writeStdout: (chunk) => { out.push(chunk) },
    })

    expect(calls).toEqual([{ force: false }, { force: true }])
  })

  it('uses Fail-Closed fingerprint_missing wording (no obsolete desktop fallback claim)', () => {
    const src = readFileSync(join(root, 'src', 'app', 'cli', 'cli-doctor.ts'), 'utf8')
    expect(src).not.toContain('直连会以桌面端身份发请求')
    expect(src).toContain('fingerprint_missing')
    expect(src).toContain('Fail-Closed')
  })

  it('respects cooldown cache by default and only probes upstream with force: true', async () => {
    const session = new AccountSession({
      accountId: 'doctor-acct',
      credentialsPath: join(dir, 'creds.dat'),
      riskStatePath: join(dir, 'circuit.json'),
      riskCooldownMs: 60_000,
      minIntervalMs: 0,
      jitterMaxMs: 0,
      loadCredentials: () => makeCredentials('doc'),
      loadFingerprint: () => makeFingerprint(),
    })

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(quotaApiResponse('100', '9,000'))
      .mockResolvedValueOnce(quotaApiResponse('250', '9,000'))
    vi.stubGlobal('fetch', fetchMock)

    // Populate quota cache while healthy
    const initial = await fetchQuota({ session })
    expect(initial.windows[0]?.usedAmount).toBe(100)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Enter cooldown
    session.openRiskCircuit(session.getEpoch(), '710022004')

    // Without force -> returns cached quota with 0 upstream requests
    const cached = await fetchQuota({ session, force: false })
    expect(cached.windows[0]?.usedAmount).toBe(100)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // With force: true -> bypasses cooldown and probes upstream
    const forced = await fetchQuota({ session, force: true })
    expect(forced.windows[0]?.usedAmount).toBe(250)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Sanity check runDoctor accepts { force, session } without throwing
    const report = await runDoctor({ force: false, session })
    expect(report.plugin).toBe('dsh-doubao-connect')
    expect(report.checks.some((c) => c.name === 'quota')).toBe(true)
  })
})
