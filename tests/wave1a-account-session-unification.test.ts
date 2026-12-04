import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationStore } from '../src/domain/session/index.ts'
import { DoubaoStatsTracker } from '../src/domain/stats/index.ts'
import { SingleAccountSessionProvider } from '../src/infra/account/index.ts'
import { createModelDiscovery } from '../src/infra/discovery/index.ts'
import { fetchQuota } from '../src/infra/quota/index.ts'
import { uploadImages } from '../src/infra/upload/index.ts'
import { UpstreamTransport, probeAccount } from '../src/infra/upstream/index.ts'
import { TurnExecutor } from '../src/app/turn/index.ts'
import {
  TEST_FINGERPRINT,
  jsonResponse,
  makeTestCredentials,
  makeTestSession,
  sseFrame,
  sseResponse,
} from './helpers/test-session.ts'

describe('Wave 1A (#31): AccountSession unification, RiskCircuit & Lane A upload', () => {
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-wave1a-'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('keeps server-rotated msToken synchronized in both headers and query params', () => {
    const session = makeTestSession({
      tag: 'ms',
      tempDir,
      credentials: makeTestCredentials('a', 'initial-ms'),
    })
    const epoch = session.getEpoch()
    const resHeaders = new Headers({ 'x-ms-token': 'rotated-ms-999' })
    expect(session.absorbSetCookies(epoch, resHeaders)).toBe(true)

    const headers = session.buildApiHeaders()
    const url = new URL(session.buildApiQueryUrl('https://www.doubao.com/chat/completion'))
    expect(headers.cookie).toContain('msToken=rotated-ms-999')
    expect(url.searchParams.get('msToken')).toBe('rotated-ms-999')
  })

  it('opens RiskCircuit on quota 710022004, blocks non-force probes with 0 network calls, and never clears RiskCircuit via quota', async () => {
    const session = makeTestSession({
      tag: 'quota',
      tempDir,
      credentials: makeTestCredentials('q'),
      riskCooldownMs: 60_000,
    })

    let calls = 0
    const fetchMock = vi.fn(async (input: string | URL) => {
      calls += 1
      const url = String(input)
      if (calls === 1) {
        return jsonResponse({ code: 710022004, msg: 'slider required' })
      }
      if (url.includes('/account')) {
        return jsonResponse({ code: 0, data: { name: 'tester' } })
      }
      return jsonResponse({
        code: 0,
        data: {
          window_limit_section: { usage_exhausted: false, window_limit_groups: [] },
          current_subscription: { display: { short_name: 'Pro' } },
        },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const first = await fetchQuota({ session })
    expect(first.error).toContain('710022004')
    expect(session.isRiskCircuitOpen()).toBe(true)
    expect(calls).toBe(1)

    // Non-force quota and probeAccount must make ZERO upstream calls
    const blockedQuota = await fetchQuota({ session })
    expect(blockedQuota.error).toContain('冷却')
    const blockedProbe = await probeAccount(session.getCredentials(), session)
    expect(blockedProbe.ok).toBe(false)
    expect(calls).toBe(1)

    // Force quota probe succeeds but MUST NOT clear RiskCircuit (ADR-0001 §3)
    const recovered = await fetchQuota({ session, force: true })
    expect(recovered.error).toBeUndefined()
    expect(recovered.plan).toBe('Pro')
    expect(session.isRiskCircuitOpen()).toBe(true)
    expect(calls).toBe(2)
    // Only relogin explicitly clears RiskCircuit
    session.onRelogin()
    expect(session.isRiskCircuitOpen()).toBe(false)
  })

  it('wires ModelDiscovery into AccountSession rotated msToken, Set-Cookie absorption, and RiskCircuit', async () => {
    let seenUrl = ''
    let seenCookie = ''
    let calls = 0
    const session = makeTestSession({
      tag: 'discovery',
      tempDir,
      credentials: makeTestCredentials('disc', 'initial-disc-ms'),
      riskCooldownMs: 60_000,
      fetch: async (input, init) => {
        calls += 1
        seenUrl = String(input)
        seenCookie = String((init?.headers as Record<string, string>)?.cookie ?? '')
        if (calls === 1) {
          return jsonResponse(
            {
              code: 0,
              data: {
                entry_list: [{
                  action_bar_key: 'coco_deep_thinking',
                  active_switch_conf: {
                    menu_conf_v2: {
                      model_list: {
                        item_list: [{ model_item_key: 'person-test-1', name: 'Test 1', default_mode: '3' }],
                      },
                    },
                  },
                }],
              },
            },
            { headers: { 'x-ms-token': 'next-disc-ms', 'set-cookie': 'ttwid=fresh-ttwid; Path=/' } },
          )
        }
        return jsonResponse({ code: 710022004, msg: 'brief_list slider required' })
      },
    })
    session.absorbSetCookies(session.getEpoch(), new Headers({ 'x-ms-token': 'rotated-disc-ms' }))
    const discovery = createModelDiscovery({ session, listProfileDirs: () => [] })

    const first = await discovery.refresh({ force: true })
    expect(first.some((m) => m.id === 'person-test-1')).toBe(true)
    expect(new URL(seenUrl).searchParams.get('msToken')).toBe('rotated-disc-ms')
    expect(seenCookie).toContain('msToken=rotated-disc-ms')
    expect(session.getEffectiveMsToken()).toBe('next-disc-ms')
    expect(session.buildApiHeaders().cookie).toContain('ttwid=fresh-ttwid')

    // 710022004 opens RiskCircuit
    await discovery.refresh({ force: true })
    expect(session.isRiskCircuitOpen()).toBe(true)
    expect(calls).toBe(2)

    // Subsequent refresh with open RiskCircuit makes ZERO upstream calls
    await discovery.refresh({ force: true })
    expect(calls).toBe(2)
  })

  it('returns structured fingerprint_missing from probeAccount instead of throwing', async () => {
    const session = makeTestSession({
      tag: 'nofp',
      tempDir,
      credentials: makeTestCredentials('nofp'),
      fingerprint: null,
    })
    const result = await probeAccount(session.getCredentials(), session)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain('fingerprint_missing')
  })

  it('drops stale in-flight quota response after relogin epoch increment', async () => {
    const session = makeTestSession({
      tag: 'epoch',
      tempDir,
      credentials: makeTestCredentials('old'),
    })

    let resolveOldQuota!: (res: Response) => void
    let callCount = 0
    vi.stubGlobal('fetch', vi.fn(() => {
      callCount += 1
      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveOldQuota = resolve
        })
      }
      return Promise.resolve(jsonResponse({
        code: 0,
        data: {
          window_limit_section: { usage_exhausted: false, window_limit_groups: [] },
          current_subscription: { display: { short_name: 'NewAccountPlan' } },
        },
      }))
    }))

    const oldPromise = fetchQuota({ session })
    // User relogs in as a different account before old quota response returns
    session.onRelogin(makeTestCredentials('new').pairs, TEST_FINGERPRINT)
    resolveOldQuota(jsonResponse({
      code: 0,
      data: {
        window_limit_section: { usage_exhausted: false, window_limit_groups: [] },
        current_subscription: { display: { short_name: 'OldAccountPlan' } },
      },
    }))
    await oldPromise

    // Next quota fetch must NOT see OldAccountPlan from cache
    const fresh = await fetchQuota({ session })
    expect(fresh.plan).toBe('NewAccountPlan')
    expect(callCount).toBe(2)
  })

  it('invalidates epoch when uploadImages encounters 710012001', async () => {
    const session = makeTestSession({
      tag: 'updead',
      tempDir,
      credentials: makeTestCredentials('u1'),
    })
    const initialEpoch = session.getEpoch()

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 710012001, msg: 'session expired' })))

    await expect(
      uploadImages(
        [{ bytes: Buffer.from([1, 2, 3, 4]), mime: 'image/png', name: 'a.png' }],
        { session, metadataJitterMs: 0 },
      ),
    ).rejects.toMatchObject({ code: 710012001 })

    expect(session.getEpoch()).toBe(initialEpoch + 1)
  })

  it('runs uploadImages inside TurnExecutor Lane A withTurnSlot through real UpstreamTransport -> fetch seam', async () => {
    const events: string[] = []
    const session = makeTestSession({
      tag: 'lane',
      tempDir,
      credentials: makeTestCredentials('lane'),
    })

    let releaseFirstTurn!: () => void
    const firstTurnEntered = new Promise<void>((resolve) => {
      void session.withTurnSlot(undefined, async () => {
        events.push('turn1:start')
        resolve()
        await new Promise<void>((r) => { releaseFirstTurn = r })
        events.push('turn1:end')
      })
    })
    await firstTurnEntered

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('/chat/completion')) {
        events.push('turn2:send')
        return sseResponse([
          sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-lane' } }),
          sseFrame('STREAM_MSG_NOTIFY', {
            content: { content_block: [{ block_type: 10000, block_id: 'a1', content: { text_block: { text: 'ok' } } }] },
          }),
          sseFrame('SSE_REPLY_END', {}),
        ])
      }
      return jsonResponse({ code: 0, data: {} })
    }))

    let seenCompatEpoch: number | undefined
    const executor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(session),
      sessions: new ConversationStore(),
      stats: new DoubaoStatsTracker(),
      transport: new UpstreamTransport(),
      fetchQuota: async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }),
      uploadImages: async (_imgs, opts) => {
        events.push('turn2:upload')
        seenCompatEpoch = opts.capturedEpoch
        return [{ identifier: 'id-1', name: 'a.png', uri: 'tos://a', width: 10, height: 10, format: 'png' }]
      },
    })

    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')
    const turn2Promise = executor.execute({
      request: {
        model: 'doubao-seed-2-0-pro',
        stream: false,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}` } },
            ],
          },
        ],
      },
    })

    // Give turn2 microtasks a chance to run while turn1 holds Lane A
    await new Promise((r) => setTimeout(r, 20))
    expect(events).toEqual(['turn1:start'])

    releaseFirstTurn()
    const res = await turn2Promise
    expect(res.content).toBe('ok')
    expect(seenCompatEpoch).toBe(session.getEpoch())
    expect(events).toEqual(['turn1:start', 'turn1:end', 'turn2:upload', 'turn2:send'])
  })
})
