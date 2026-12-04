import { describe, expect, it } from 'vitest'
import {
  ConversationStore,
  countNonSystemMessages,
  isContinuation,
  messagesPrefixHash,
} from '../src/domain/session/index.ts'

describe('Rework #41 — Slice 1: prefix hash resilience against system & dynamic injections', () => {
  it('ignores system messages and strips dynamic injected blocks when computing prefix hash', () => {
    const turn1 = [
      { role: 'system', content: 'System prompt v1 at 10:00:00' },
      {
        role: 'user',
        content: '<system-reminder>Dynamic reminder A</system-reminder>\nPlease fix the bug in foo.ts',
      },
    ]
    const turn2 = [
      { role: 'system', content: 'System prompt v2 at 10:05:00 with different tools' },
      {
        role: 'user',
        content: [
          '<system-reminder>Dynamic reminder B</system-reminder>',
          '<hindsight_page_refresh>page=2</hindsight_page_refresh>',
          '<time-context>2026-12-04T14:00:00+09:00</time-context>',
          '<runtime-context cwd="/tmp">node 22</runtime-context>',
          'Please fix the bug in foo.ts',
        ].join('\n'),
      },
      { role: 'assistant', content: 'I will inspect foo.ts.' },
      { role: 'user', content: 'Great, go ahead.' },
    ]

    const store = new ConversationStore()
    const nonSysCount = countNonSystemMessages(turn1)
    store.remember('sess-1', 'conv-1', nonSysCount + 1, Date.now(), undefined, {
      prefixHash: messagesPrefixHash(turn1, nonSysCount),
      prefixHashCount: nonSysCount,
    })

    const state = store.get('sess-1')
    expect(isContinuation(turn2, state)).toBe(true)
  })

  it('strips dynamic injected blocks inside multimodal array content while still rejecting real history edits', () => {
    const turn1 = [
      {
        role: 'user',
        content: [
          { type: 'text', text: '<time-context>t1</time-context>\nAnalyze this screenshot' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA=' } },
        ],
      },
    ]
    const turn2Same = [
      {
        role: 'user',
        content: [
          { type: 'text', text: '<system-reminder>injected</system-reminder>' },
          { type: 'text', text: '<time-context>t2</time-context>\nAnalyze this screenshot' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA=' } },
        ],
      },
      { role: 'assistant', content: 'Looks like a login form.' },
      { role: 'user', content: 'What is the error?' },
    ]
    const turn2Edited = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Completely different question' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA=' } },
        ],
      },
      { role: 'assistant', content: 'Looks like a login form.' },
      { role: 'user', content: 'What is the error?' },
    ]

    const store = new ConversationStore()
    store.remember('sess-mm', 'conv-mm', turn1.length + 1, Date.now(), undefined, {
      prefixHash: messagesPrefixHash(turn1, turn1.length),
      prefixHashCount: turn1.length,
    })

    expect(isContinuation(turn2Same, store.get('sess-mm'))).toBe(true)
    expect(isContinuation(turn2Edited, store.get('sess-mm'))).toBe(false)
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, vi } from 'vitest'
import { DoubaoStatsTracker } from '../src/domain/stats/index.ts'
import { SingleAccountSessionProvider } from '../src/infra/account/index.ts'
import { UpstreamTransport } from '../src/infra/upstream/index.ts'
import { TurnExecutor } from '../src/app/turn/index.ts'
import {
  TEST_FINGERPRINT,
  makeTestCredentials,
  makeTestSession,
  sseFrame,
} from './helpers/test-session.ts'

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function okSseResponse(text: string, convId: string): Response {
  return new Response(
    sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: convId } })
      + sseFrame('STREAM_CHUNK', { content: { content_block: [{ block_type: 10000, content: { text_block: { text } } }] } })
      + sseFrame('SSE_REPLY_END', {}),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

describe('Rework #41 — Slice 2: queued epoch bump recomputes continuation & vision inside Lane A lease', () => {
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'doubao-rework41-s2-'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('sends full history and Turn-1 image when relogin bumps epoch while Turn 2 is queued', async () => {
    const capturedBodies: Array<Record<string, any>> = []
    let turnNum = 0

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      turnNum += 1
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')))
      return okSseResponse(`reply-${turnNum}`, `conv-${turnNum}`)
    }))

    const session = makeTestSession({ tag: 'queued-epoch', tempDir })
    const uploadImagesMock = vi.fn(async (images: readonly unknown[]) =>
      images.map((_, idx) => ({
        identifier: `att-${turnNum}-${idx}`,
        name: `img-${idx}.png`,
        uri: `tos/img-${idx}.png`,
        width: 1,
        height: 1,
        format: 'png',
      })),
    )

    const executor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(session),
      sessions: new ConversationStore(),
      stats: new DoubaoStatsTracker(),
      transport: new UpstreamTransport(),
      fetchQuota: async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }),
      uploadImages: uploadImagesMock,
    })

    const turn1UserMsg = {
      role: 'user',
      content: [
        { type: 'text', text: 'TURN_1_CRITICAL_CONTEXT' },
        { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
      ],
    }

    // Turn 1 establishes conv-1 at epoch 0
    await executor.execute({
      hostSessionId: 'sess-queued',
      request: { stream: false, messages: [turn1UserMsg] },
    })
    expect(uploadImagesMock).toHaveBeenCalledTimes(1)

    // Hold Lane A slot so Turn 2 queues behind it
    let releaseBlocker!: () => void
    const blockerHeld = new Promise<void>((resolve) => {
      void session.withTurnSlot(undefined, async () => {
        resolve()
        await new Promise<void>((done) => { releaseBlocker = done })
      })
    })
    await blockerHeld

    // Start Turn 2 while Lane A is occupied
    const turn2Promise = executor.execute({
      hostSessionId: 'sess-queued',
      request: {
        stream: false,
        messages: [
          turn1UserMsg,
          { role: 'assistant', content: 'reply-1' },
          { role: 'user', content: 'TURN_2_FOLLOWUP' },
        ],
      },
    })

    // Let Turn 2 pass quota check and enter the Lane A wait queue
    await new Promise((r) => setTimeout(r, 25))

    // Relogin happens while Turn 2 is queued -> bumps epoch!
    const freshCreds = makeTestCredentials('relogin', 'ms-relogin')
    session.onRelogin(freshCreds.pairs, TEST_FINGERPRINT)
    releaseBlocker()

    await turn2Promise

    expect(capturedBodies).toHaveLength(2)
    const turn2Body = capturedBodies[1]!
    expect(turn2Body.option?.need_create_conversation).toBe(true)
    expect(turn2Body.client_meta?.conversation_id).toBe('')
    const textSent = turn2Body.messages?.[0]?.content_block?.[0]?.content?.text_block?.text as string
    expect(textSent).toContain('TURN_1_CRITICAL_CONTEXT')
    expect(textSent).toContain('TURN_2_FOLLOWUP')
    // Must also re-upload Turn 1's image because Turn 2 opened a brand-new conversation
    expect(uploadImagesMock).toHaveBeenCalledTimes(2)
    expect(turn2Body.messages?.[0]?.content_block).toHaveLength(2)
  })
})

import { DOUBAO_PROVIDER } from '../src/domain/catalog/index.ts'
import { CODE_RATE_LIMITED, DoubaoUpstreamError } from '../src/domain/wire/index.ts'
import { createDoubaoAdapter } from '../src/app/adapter/index.ts'
import { createLoopbackShim, type DoubaoShim } from '../src/app/shim/index.ts'

describe('Rework #41 — Slice 3: zero auto-retries, x-should-retry: false & no [DONE] on mid-stream error', () => {
  const shims: DoubaoShim[] = []

  afterEach(async () => {
    while (shims.length > 0) {
      await shims.pop()!.close()
    }
  })

  it('configures DoubaoAdapter with explicit maxRetries: 0 retry policy', () => {
    const fakeShim: DoubaoShim = {
      baseUrl: async () => 'http://127.0.0.1:43210',
      baseUrlSync: () => 'http://127.0.0.1:43210',
      token: () => 'secret',
      stats: () => ({} as any),
      resetStats: () => {},
      close: async () => {},
    }
    const { adapter } = createDoubaoAdapter({ shim: fakeShim })
    const policy = adapter.providerRetryPolicy(DOUBAO_PROVIDER)
    expect(policy).toBeDefined()
    expect(policy?.mode).toBe('normal')
    if (policy?.mode === 'normal') {
      expect(policy.maxRetries).toBe(0)
    }
  })

  it('returns x-should-retry: false for local RiskCircuit cooldown and TaskMode bounded timeout', async () => {
    const errors = [
      new DoubaoUpstreamError('local cooldown active', CODE_RATE_LIMITED, true, {
        kind: 'rate_limited',
        local: true,
      }),
      new DoubaoUpstreamError(
        'Doubao TaskMode stream stalled 15s after STREAM_TIMEOUT_CONTROL; retry the turn.',
        undefined,
        false,
        { kind: 'network', transport: true },
      ),
    ]
    let idx = 0
    const fakeExecutor = {
      execute: async () => {
        throw errors[idx++]!
      },
    } as unknown as TurnExecutor

    const shim = createLoopbackShim({ turnExecutor: fakeExecutor })
    shims.push(shim)
    const base = await shim.baseUrl()

    for (const expectedStatus of [429, 502]) {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${shim.token()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: '0', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      })
      expect(res.status).toBe(expectedStatus)
      expect(res.headers.get('x-should-retry')).toBe('false')
    }
  })

  it('ends SSE stream immediately after mid-stream error frame without appending [DONE]', async () => {
    const fakeExecutor = {
      execute: async (input: { onEvent?: (event: any) => void }) => {
        input.onEvent?.({ type: 'text', delta: 'partial answer' })
        throw new DoubaoUpstreamError('upstream stream dropped', undefined, false, {
          kind: 'network',
          transport: true,
        })
      },
    } as unknown as TurnExecutor

    const shim = createLoopbackShim({ turnExecutor: fakeExecutor })
    shims.push(shim)
    const base = await shim.baseUrl()

    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${shim.token()}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: '0', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    const bodyText = await res.text()
    expect(bodyText).toContain('partial answer')
    expect(bodyText).toContain('"error"')
    expect(bodyText).not.toContain('[DONE]')
  })
})

import {
  KIND_STATUS,
  classifyDoubaoFailure,
  describeDoubaoFailure,
  extractVisionFromMessages,
} from '../src/domain/wire/index.ts'

describe('Rework #41 — Slice 4: non-streaming heartbeat, 4xx local validation & scoped --resume hint', () => {
  const shims: DoubaoShim[] = []

  afterEach(async () => {
    while (shims.length > 0) {
      await shims.pop()!.close()
    }
  })

  it('forwards onEvent activity heartbeats on non-streaming requests to refresh the idle watchdog', async () => {
    const fakeExecutor = {
      execute: async (input: { signal?: AbortSignal; onEvent?: (event: any) => void }) => {
        // Emit 4 activity heartbeats spaced 35ms apart (total 140ms > 80ms idleMs)
        for (let i = 0; i < 4; i += 1) {
          await new Promise<void>((resolve, reject) => {
            if (input.signal?.aborted) {
              reject(input.signal.reason ?? new Error('aborted'))
              return
            }
            const timer = setTimeout(resolve, 35)
            input.signal?.addEventListener('abort', () => {
              clearTimeout(timer)
              reject(input.signal?.reason ?? new Error('aborted'))
            }, { once: true })
          })
          input.onEvent?.({ type: 'activity' })
        }
        return {
          modelId: '0',
          requestedModel: { name: 'Doubao', item_key: '0' },
          content: 'long task finished',
          visibleAnswerText: 'long task finished',
          imageMarkdown: '',
          toolCalls: [],
          finishReason: 'stop',
          emulate: false,
          usage: {
            openai: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          },
          completedAt: Date.now(),
          raw: { text: 'long task finished', images: [] },
        }
      },
    } as unknown as TurnExecutor

    const shim = createLoopbackShim({
      turnExecutor: fakeExecutor,
      streamIdleTimeoutMs: 80,
    } as any)
    shims.push(shim)
    const base = await shim.baseUrl()

    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${shim.token()}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: '0', stream: false, messages: [{ role: 'user', content: 'run long task' }] }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.choices[0].message.content).toBe('long task finished')
  })

  it('classifies local parameter & format rejections as 4xx invalid_request and restricts --resume to local rate_limited', () => {
    const cases: Array<() => unknown> = [
      () => extractVisionFromMessages([{
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'https://example.com/pic.png' } }],
      }]),
      () => extractVisionFromMessages([{
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'not-a-data-url' } }],
      }]),
      () => extractVisionFromMessages([{
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: `data:image/svg+xml;base64,${Buffer.from(`<svg>${'a'.repeat(33_000)}</svg>`).toString('base64')}` } }],
      }]),
      () => extractVisionFromMessages([{
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: `data:image/gif;base64,${Buffer.from('GIF89a').toString('base64')}` } }],
      }]),
    ]

    for (const run of cases) {
      let caught: unknown
      try {
        run()
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(DoubaoUpstreamError)
      const err = caught as DoubaoUpstreamError
      const kind = classifyDoubaoFailure(err)
      expect(KIND_STATUS[kind]).toBeGreaterThanOrEqual(400)
      expect(KIND_STATUS[kind]).toBeLessThan(500)
      expect(describeDoubaoFailure(err)).not.toContain('--resume')
    }

    // Local context_overflow also must NOT suggest --resume
    const overflowErr = new DoubaoUpstreamError('图片超过上限', undefined, false, {
      kind: 'context_overflow',
      local: true,
    })
    expect(describeDoubaoFailure(overflowErr)).not.toContain('--resume')

    // Local RiskCircuit rate_limited MUST include --resume
    const riskErr = new DoubaoUpstreamError('本机风控冷却中', CODE_RATE_LIMITED, true, {
      kind: 'rate_limited',
      local: true,
    })
    expect(describeDoubaoFailure(riskErr)).toContain('--resume')
  })
})

import { Readable } from 'node:stream'
import { DOUBAO_WRITE_HEADER } from '../src/shared/index.ts'
import { registerDoubaoAuthRoute, type WebServerLike } from '../src/app/status/index.ts'
import type { BrowserLoginResult } from '../src/infra/account/index.ts'

function createFakeWebServer() {
  let registered: Parameters<WebServerLike['register']>[0] | undefined
  const webServer: WebServerLike = {
    register(route) {
      registered = route
      return () => {}
    },
  }
  async function invoke(method: string, body?: unknown) {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
    const req = Readable.from(chunks) as any
    req.method = method
    req.url = registered?.path ?? '/'
    req.headers = {
      host: '127.0.0.1:3000',
      origin: 'http://127.0.0.1:3000',
      'content-type': 'application/json',
      ...(method === 'POST' ? { [DOUBAO_WRITE_HEADER]: '1' } : {}),
    }
    let status = 200
    let payload = ''
    const res = {
      writeHead(code: number) { status = code; return res },
      end(chunk?: string) { if (chunk !== undefined) payload += chunk; return res },
    } as any
    await registered!.handler(req, res)
    return { status, body: JSON.parse(payload) }
  }
  return { webServer, invoke }
}

describe('Rework #41 — Slice 5: login route single-flight mutex & cancel relogin fidelity', () => {
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'doubao-rework41-s5-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('deduplicates concurrent POST /auth login requests behind a single-flight mutex', async () => {
    const { webServer, invoke } = createFakeWebServer()
    const session = makeTestSession({ tag: 'singleflight', tempDir })
    let releaseLogin!: (result: BrowserLoginResult) => void
    const browserLoginMock = vi.fn(() => new Promise<BrowserLoginResult>((resolve) => {
      releaseLogin = resolve
    }))
    const saveCredentialsMock = vi.fn()
    const onSignedInMock = vi.fn()

    registerDoubaoAuthRoute({ webServer }, {
      session,
      browserLogin: browserLoginMock,
      saveCredentials: saveCredentialsMock,
      onSignedIn: onSignedInMock,
    })

    const req1 = invoke('POST', { action: 'login' })
    const req2 = invoke('POST', { action: 'login' })

    // Give both handlers a tick to reach browserLogin
    await new Promise((r) => setTimeout(r, 20))
    expect(browserLoginMock).toHaveBeenCalledTimes(1)

    const freshCreds = makeTestCredentials('fresh-sf', 'ms-sf')
    releaseLogin({ ok: true, pairs: freshCreds.pairs, capturedFingerprint: TEST_FINGERPRINT })

    const [res1, res2] = await Promise.all([req1, req2])
    expect(res1.status).toBe(200)
    expect(res2.status).toBe(200)
    expect(res1.body.signedIn).toBe(true)
    expect(res2.body.signedIn).toBe(true)
    expect(browserLoginMock).toHaveBeenCalledTimes(1)
    expect(saveCredentialsMock).toHaveBeenCalledTimes(1)
    expect(onSignedInMock).toHaveBeenCalledTimes(1)
  })

  it('preserves real signedIn: true status when relogin is cancelled or throws on an already-signed-in session', async () => {
    const { webServer, invoke } = createFakeWebServer()
    const session = makeTestSession({ tag: 'cancel-preserve', tempDir })

    let mode: 'cancel' | 'throw' = 'cancel'
    registerDoubaoAuthRoute({ webServer }, {
      session,
      browserLogin: async () => {
        if (mode === 'cancel') return { ok: false, reason: '用户关闭了登录窗口' }
        throw new Error('browser launch aborted')
      },
      saveCredentials: () => {},
    })

    const cancelled = await invoke('POST', { action: 'login' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.signedIn).toBe(true)
    expect(cancelled.body.detail).toContain('用户关闭了登录窗口')

    mode = 'throw'
    const failed = await invoke('POST', { action: 'login' })
    expect(failed.status).toBe(200)
    expect(failed.body.signedIn).toBe(true)
    expect(failed.body.detail).toContain('browser launch aborted')
  })
})

import { DOUBAO_MODELS } from '../src/domain/catalog/index.ts'
import type { HostBridge } from '../src/app/host-bridge.ts'

describe('Rework #41 — Slice 6: HostBridge direct EnabledModels & retired legacy seams', () => {
  it('reads EnabledModels live from HostBridge without cached setEnabledModelIds setter', async () => {
    let enabled: string[] | undefined = [DOUBAO_MODELS[0]!.id]
    const bridge: HostBridge = {
      getLiveModels: () => DOUBAO_MODELS,
      getEnabledModelIds: () => enabled,
      isToolEmulationEnabled: () => true,
      resolveAttachments: () => undefined as any,
      resolveProcessPath: () => undefined,
    }
    const fakeShim: DoubaoShim = {
      baseUrl: async () => 'http://127.0.0.1:43211',
      baseUrlSync: () => 'http://127.0.0.1:43211',
      token: () => 'secret',
      stats: () => ({} as any),
      resetStats: () => {},
      close: async () => {},
    }

    const created = createDoubaoAdapter({ shim: fakeShim, hostBridge: bridge })
    expect('setEnabledModelIds' in created).toBe(false)

    const initialModels = await created.adapter.listModels(DOUBAO_PROVIDER)
    expect(initialModels.map((m) => m.id)).toEqual([DOUBAO_MODELS[0]!.id])

    // Mutate HostBridge backing state directly and invalidate — no setter call needed
    enabled = []
    created.invalidate()
    expect(await created.adapter.listModels(DOUBAO_PROVIDER)).toEqual([])

    enabled = undefined
    created.invalidate()
    expect((await created.adapter.listModels(DOUBAO_PROVIDER)).length).toBe(DOUBAO_MODELS.length)
  })
})
