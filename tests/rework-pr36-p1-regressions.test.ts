/**
 * PR #36 post-acceptance P1 regression suite (TDD red -> green):
 *   - RT-01 + AccountSession.openApiStream(): chat SSE via session fetch seam,
 *     non-2xx JSON business code (710022004 / 710012001) handling, header-only timeout.
 *   - NEW-01: `brief_list` uses `invalidateOnAuthFailure: false`.
 *   - RT-07: `isProgressFrame` / `hasMeaningfulValue` rejects `0`, `false`, and
 *     unknown heartbeat frames so they cannot defeat the 15s `graceTimer`.
 *   - RT-10: `available_skills`/`mcp_catalog`/`hindsight_pages`/`hindsight_knowledge`
 *     stripping, `sessionKeyOf` dynamic-block stripping, and `system`-message count
 *     resilience in `isContinuation` / `continuationDelta`.
 *   - RT-11: Cancelled/failed re-login while already signed in returns `ok: false`,
 *     preserves `authError`, and never fires `POST /quota`.
 *   - RT-13 + MA-01: Empty profile result caching (with `scanRoots` key) and single
 *     `listProfileDirs()` probe in `ModelDiscoveryService.list()`.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ConversationStore,
  continuationDelta,
  isContinuation,
  messagesPrefixHash,
  sessionKeyOf,
} from '../src/domain/session/index.ts'
import {
  CODE_RATE_LIMITED,
  CODE_SESSION_DEAD,
  DoubaoUpstreamError,
  StreamAssembler,
  classifyDoubaoFailure,
  isProgressFrame,
} from '../src/domain/wire/index.ts'
import {
  listDoubaoProfiles,
  resetProfileProbeCache,
  type DoubaoCredentials,
} from '../src/infra/account/index.ts'
import { createModelDiscovery } from '../src/infra/discovery/index.ts'
import { UpstreamTransport } from '../src/infra/upstream/index.ts'
import { DOUBAO_AUTH_PATH, registerDoubaoAuthRoute } from '../src/app/status/index.ts'
import { postAuthLogin } from '../src/client/card-api.ts'
import { DOUBAO_WRITE_HEADER } from '../src/shared/index.ts'
import { jsonResponse, makeTestSession, sseFrame } from './helpers/test-session.ts'

const VALID_CREDS: DoubaoCredentials = {
  ok: true,
  header: 'sessionid=s; sessionid_ss=s; sid_tt=t; uid_tt=u; msToken=ms-1',
  pairs: new Map([
    ['sessionid', 's'],
    ['sessionid_ss', 's'],
    ['sid_tt', 't'],
    ['uid_tt', 'u'],
    ['msToken', 'ms-1'],
  ]),
}

describe('P1 RT-01: AccountSession.openApiStream() & UpstreamTransport unification', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-rt01-'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('uses session injected fetch (not globalThis.fetch) and classifies non-2xx 710022004 / 710012001 JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('global fetch must not be called when AccountSession has custom fetch')
    }))

    // 1. Non-2xx 710022004 opens RiskCircuit
    {
      const sessionFetch = vi.fn(async () =>
        new Response(JSON.stringify({ code: CODE_RATE_LIMITED, msg: 'slider required' }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        }),
      )
      const session = makeTestSession({ tag: 'rt01-risk', tempDir, fetch: sessionFetch, credentials: VALID_CREDS, riskCooldownMs: 60_000 })
      const transport = new UpstreamTransport()
      const err = await session
        .withTurnSlot(undefined, (lease) => transport.sendTurn(lease, session, 'hi', { taskMode: false }))
        .catch((e: unknown) => e)

      expect(sessionFetch).toHaveBeenCalledTimes(1)
      expect(err).toBeInstanceOf(DoubaoUpstreamError)
      expect((err as DoubaoUpstreamError).code).toBe(CODE_RATE_LIMITED)
      expect((err as DoubaoUpstreamError).rateLimited).toBe(true)
      expect(classifyDoubaoFailure(err as DoubaoUpstreamError)).toBe('rate_limited')
      expect(session.isRiskCircuitOpen()).toBe(true)
    }

    // 2. Non-2xx 710012001 invalidates epoch and classifies as session_dead
    {
      const sessionFetch = vi.fn(async () =>
        new Response(JSON.stringify({ code: CODE_SESSION_DEAD, msg: 'session expired' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      )
      const session = makeTestSession({ tag: 'rt01-dead', tempDir, fetch: sessionFetch, credentials: VALID_CREDS })
      const initialEpoch = session.getEpoch()
      const transport = new UpstreamTransport()
      const err = await session
        .withTurnSlot(undefined, (lease) => transport.sendTurn(lease, session, 'hi', { taskMode: false }))
        .catch((e: unknown) => e)

      expect(err).toBeInstanceOf(DoubaoUpstreamError)
      expect((err as DoubaoUpstreamError).code).toBe(CODE_SESSION_DEAD)
      expect(classifyDoubaoFailure(err as DoubaoUpstreamError)).toBe('session_dead')
      expect(session.getEpoch()).toBeGreaterThan(initialEpoch)
    }
  })

  it('aborts hanging response headers via headerTimeoutMs without aborting active SSE body streaming', async () => {
    const sessionFetch = vi.fn(async (_input: string | URL, init?: RequestInit) =>
      await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'))
        }, { once: true })
      }),
    )
    const session = makeTestSession({ tag: 'rt01-hdr-timeout', tempDir, fetch: sessionFetch, credentials: VALID_CREDS })
    const transport = new UpstreamTransport({ headerTimeoutMs: 60 })

    const started = Date.now()
    const err = await session
      .withTurnSlot(undefined, (lease) => transport.sendTurn(lease, session, 'hi', { taskMode: false }))
      .catch((e: unknown) => e)

    expect(Date.now() - started).toBeLessThan(1_000)
    expect(err).toBeInstanceOf(DoubaoUpstreamError)
    expect((err as DoubaoUpstreamError).transport).toBe(true)
  })

  it('does not abort an active SSE body stream that runs longer than headerTimeoutMs', async () => {
    const encoder = new TextEncoder()
    const sessionFetch = vi.fn(async () => new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode(sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'c-long' } })))
          await new Promise((r) => setTimeout(r, 120))
          controller.enqueue(encoder.encode(sseFrame('STREAM_CHUNK', {
            content: { content_block: [{ block_type: 10000, content: { text_block: { text: 'survived' } } }] },
          })))
          controller.enqueue(encoder.encode(sseFrame('SSE_REPLY_END', {})))
          controller.close()
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    ))
    const session = makeTestSession({ tag: 'rt01-hdr-ok', tempDir, fetch: sessionFetch, credentials: VALID_CREDS })
    const transport = new UpstreamTransport({ headerTimeoutMs: 50 })

    const res = await session.withTurnSlot(undefined, (lease) =>
      transport.sendTurn(lease, session, 'hi', { taskMode: false }),
    )
    expect(res.text).toBe('survived')
  })
})

describe('P1 NEW-01: brief_list never invalidates epoch or wipes disk DPAPI credentials on 401/403', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-new01-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('preserves session epoch and disk credentials when brief_list returns HTTP 401', async () => {
    const credFile = join(tempDir, 'creds-brief.dpapi')
    writeFileSync(credFile, Buffer.from('sealed-dpapi'))

    const session = makeTestSession({
      tag: 'new01',
      tempDir,
      credentialsPath: credFile,
      credentials: VALID_CREDS,
      fetch: vi.fn(async () => new Response('unauthorized', { status: 401 })),
    })
    const initialEpoch = session.getEpoch()
    const discovery = createModelDiscovery({ session, listProfileDirs: () => [] })

    const models = await discovery.refresh({ force: true })
    expect(models.length).toBeGreaterThan(0)
    expect(session.getEpoch()).toBe(initialEpoch)
    expect(existsSync(credFile)).toBe(true)
  })
})

describe('P1 RT-07: isProgressFrame rejects 0, false, and unknown heartbeat frames', () => {
  it('returns false for numeric 0, boolean false, and unknown heartbeat/ping events', () => {
    expect(isProgressFrame({ event: 'STREAM_CHUNK', data: JSON.stringify({ seq: 0, is_finish: false, text: '' }) })).toBe(false)
    expect(isProgressFrame({ event: 'STREAM_CHUNK', data: JSON.stringify({ seq: 1, timestamp: 1700000000, is_finish: false, text: '' }) })).toBe(false)
    expect(isProgressFrame({ event: 'CHUNK_DELTA', data: JSON.stringify({ ok: false, count: 0 }) })).toBe(false)
    expect(isProgressFrame({ event: 'HEARTBEAT', data: JSON.stringify({ ts: 1700000000 }) })).toBe(false)
    expect(isProgressFrame({ event: 'PING', data: JSON.stringify({ pong: 'ok' }) })).toBe(false)
    expect(isProgressFrame({ event: 'KEEPALIVE', data: JSON.stringify({ seq: 1 }) })).toBe(false)
    // Legitimate progress frames remain true
    expect(isProgressFrame({ event: 'SSE_ACK', data: '{}' })).toBe(true)
    expect(isProgressFrame({ event: 'TASK_PROGRESS', data: JSON.stringify({ stage: 'subagent_running' }) })).toBe(true)
    expect(isProgressFrame({ event: 'STREAM_CHUNK', data: JSON.stringify({ text: 'hello' }) })).toBe(true)
  })

  it('does not let unknown HEARTBEAT or zero/false STREAM_CHUNK frames extend graceTimer after STREAM_TIMEOUT_CONTROL', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'dsh-rt07-'))
    const encoder = new TextEncoder()
    let spamTimer: ReturnType<typeof setInterval> | undefined
    try {
      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/chat/completion')) {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-rt07' } })))
              controller.enqueue(encoder.encode(sseFrame('STREAM_TIMEOUT_CONTROL', { timeout: 300 })))
              let i = 0
              spamTimer = setInterval(() => {
                i += 1
                try {
                  controller.enqueue(encoder.encode(
                    i % 2 === 0
                      ? sseFrame('HEARTBEAT', { ts: Date.now() })
                      : sseFrame('STREAM_CHUNK', { seq: 0, is_finish: false, text: '' }),
                  ))
                } catch { /* ignore */ }
              }, 25)
              init?.signal?.addEventListener('abort', () => {
                if (spamTimer !== undefined) clearInterval(spamTimer)
                try { controller.close() } catch { /* ignore */ }
              })
            },
          })
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        return jsonResponse({ code: 710010702 })
      })
      const session = makeTestSession({ tag: 'rt07', tempDir, fetch: fetchMock, credentials: VALID_CREDS })
      const transport = new UpstreamTransport({ taskIdleTimeoutMs: 2_000, streamTimeoutGraceMs: 80 })
      const started = Date.now()
      const err = await session
        .withTurnSlot(undefined, (lease) => transport.sendTurn(lease, session, 'hi', { taskMode: true }))
        .catch((e: unknown) => e)
      expect(Date.now() - started).toBeLessThan(800)
      expect(err).toBeInstanceOf(DoubaoUpstreamError)
    } finally {
      if (spamTimer !== undefined) clearInterval(spamTimer)
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})

describe('P1 RT-10: conversation-store tags, sessionKeyOf dynamic stripping & system-message slice stability', () => {
  it('strips available_skills, mcp_catalog, hindsight_pages, hindsight_knowledge in prefix hash and sessionKeyOf', () => {
    const m1 = [
      {
        role: 'user',
        content: [
          '<available_skills>skill-a</available_skills>',
          '<mcp_catalog>mcp-v1</mcp_catalog>',
          '<hindsight_pages>p1</hindsight_pages>',
          '<hindsight_knowledge>k1</hindsight_knowledge>',
          '<time-context>10:00</time-context>',
          'Refactor auth module',
        ].join('\n'),
      },
    ]
    const m2 = [
      {
        role: 'user',
        content: [
          '<available_skills>skill-a,skill-b</available_skills>',
          '<mcp_catalog>mcp-v2</mcp_catalog>',
          '<hindsight_pages>p2</hindsight_pages>',
          '<hindsight_knowledge>k2</hindsight_knowledge>',
          '<time-context>10:05</time-context>',
          'Refactor auth module',
        ].join('\n'),
      },
    ]

    expect(messagesPrefixHash(m1, 1)).toBe(messagesPrefixHash(m2, 1))
    expect(sessionKeyOf(m1)).toBe(sessionKeyOf(m2))
  })

  it('keeps isContinuation and continuationDelta aligned when system messages are added or removed between turns', () => {
    const turn1 = [
      { role: 'system', content: 'sys-1' },
      { role: 'user', content: 'hello' },
    ]
    const store = new ConversationStore()
    // 1 non-system message in turn1 -> after assistant reply, 2 non-system messages remembered
    store.remember('k', 'conv-sys', 2, Date.now(), undefined, {
      prefixHash: messagesPrefixHash(turn1, 1),
      prefixHashCount: 1,
    })
    const state = store.get('k')!

    // Turn 2 adds a second system message
    const turn2AddedSys = [
      { role: 'system', content: 'sys-1' },
      { role: 'system', content: 'sys-2' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' },
      { role: 'user', content: 'follow-up' },
    ]
    expect(isContinuation(turn2AddedSys, state)).toBe(true)
    expect(continuationDelta(turn2AddedSys, state)).toEqual([{ role: 'user', content: 'follow-up' }])

    // Turn 2 removes the system message entirely
    const turn2RemovedSys = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' },
      { role: 'user', content: 'follow-up' },
    ]
    expect(isContinuation(turn2RemovedSys, state)).toBe(true)
    expect(continuationDelta(turn2RemovedSys, state)).toEqual([{ role: 'user', content: 'follow-up' }])
  })
})

describe('P1 RT-11: failed/cancelled relogin while already signed in returns ok:false', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-rt11-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('returns ok:false while preserving signedIn:true when relogin is cancelled or fingerprint fails', async () => {
    const session = makeTestSession({ tag: 'rt11', tempDir, credentials: VALID_CREDS })
    let registeredHandler: ((req: unknown, res: unknown) => Promise<void>) | undefined

    registerDoubaoAuthRoute(
      {
        webServer: {
          register(route) {
            registeredHandler = route.handler as (req: unknown, res: unknown) => Promise<void>
            return () => {}
          },
        },
      },
      {
        session,
        browserLogin: async () => ({ ok: false, reason: '用户关闭了登录窗口', fingerprintMissing: true }),
      },
    )

    const bodyJson = JSON.stringify({ action: 'login' })
    let statusCode = 0
    let responseBody = ''
    const req = {
      method: 'POST',
      url: DOUBAO_AUTH_PATH,
      headers: {
        host: '127.0.0.1:8080',
        [DOUBAO_WRITE_HEADER]: '1',
        'content-type': 'application/json',
      },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(bodyJson)
      },
    }
    const res = {
      statusCode: 0,
      writeHead(code: number) {
        this.statusCode = code
      },
      setHeader() {},
      end(chunk?: string) {
        statusCode = this.statusCode
        responseBody = chunk ?? ''
      },
    }

    await registeredHandler!(req, res)
    expect(statusCode).toBe(200)
    const view = JSON.parse(responseBody) as { ok: boolean; signedIn: boolean; detail: string | null }
    expect(view.ok).toBe(false)
    expect(view.signedIn).toBe(true)
    expect(view.detail).toContain('用户关闭了登录窗口')
  })

  it('postAuthLogin returns HTTP 200 ok:false DoubaoAuthView with detail instead of throwing "HTTP 200"', async () => {
    const fetchStub = vi.fn(async () => new Response(
      JSON.stringify({ ok: false, signedIn: true, detail: '用户关闭了登录窗口' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    vi.stubGlobal('fetch', fetchStub)
    try {
      const view = await postAuthLogin()
      expect(view.ok).toBe(false)
      expect(view.signedIn).toBe(true)
      expect(view.detail).toBe('用户关闭了登录窗口')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('P1 post-recheck: regressed SSE snapshots & active Lane B trailing tool_local handoff', () => {
  it('ignores regressed/out-of-order snapshots in notify and cumulative chunk modes without duplicating text', () => {
    const emitted: string[] = []
    const asm = new StreamAssembler({ onText: (d) => emitted.push(d) })
    const chunk = (text: string) => ({
      event: 'STREAM_CHUNK',
      data: JSON.stringify({ content: { content_block: [{ block_type: 10000, content: { text_block: { text } } }] } }),
    })
    const notify = (text: string) => ({
      event: 'STREAM_MSG_NOTIFY',
      data: JSON.stringify({ content: { content_block: [{ block_type: 10000, content: { text_block: { text } } }] } }),
    })

    asm.handleFrame(chunk('Hello'))
    asm.handleFrame(chunk('Hello World'))
    // Stale shorter snapshot must be ignored and must not flip streamKind to incremental
    asm.handleFrame(chunk('Hello'))
    asm.handleFrame(chunk('Hello World!'))
    asm.handleFrame(notify('Hello'))
    asm.handleFrame(notify('Hello World!!'))
    asm.handleFrame({ event: 'SSE_REPLY_END', data: '{}' })

    expect(emitted.join('')).toBe('Hello World!!')
    expect(asm.finalize().text).toBe('Hello World!!')
  })

  it('preserves trailing Lane B cmd_call when SSE ends normally after active tool_local bookkeeping', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'dsh-laneb-tail-'))
    const encoder = new TextEncoder()
    let ackSeq0Sent = false
    let ackCalls = 0
    let resolveSeq1Started!: () => void
    const seq1Started = new Promise<void>((resolve) => { resolveSeq1Started = resolve })
    try {
      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/chat/completion')) {
          return new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                controller.enqueue(encoder.encode(sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'c-tail' } })))
                controller.enqueue(encoder.encode(sseFrame('STREAM_CHUNK', {
                  content: { content_block: [{ block_type: 10000, content: { text_block: { text: 'working' } } }] },
                })))
                // Wait until Lane B has completed seq:0 bookkeeping and entered seq:1 poll, then end SSE normally
                await seq1Started
                controller.enqueue(encoder.encode(sseFrame('SSE_REPLY_END', {})))
                controller.close()
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        if (url.includes('/tool_local/msg/ack')) {
          ackCalls += 1
          if (!ackSeq0Sent) {
            ackSeq0Sent = true
            return jsonResponse({
              code: 0,
              data: {
                msgs: [{
                  body: {
                    cmd_call: {
                      id: 'init_agent_workspace',
                      input: JSON.stringify({
                        request_id: 'req-0',
                        operations: [{ type: 'ensure_dir', path: '.sessions/task-1' }],
                      }),
                    },
                  },
                }],
              },
            })
          }
          resolveSeq1Started()
          // Trailing seq:1 arrives slightly after SSE_REPLY_END
          await new Promise((r) => setTimeout(r, 40))
          return jsonResponse({
            code: 0,
            data: {
              msgs: [{
                body: {
                  cmd_call: {
                    id: 'workspace_apply',
                    input: JSON.stringify({
                      request_id: 'req-1',
                      operations: [{ type: 'write_file', path: 'note.txt', content: 'hello' }],
                    }),
                  },
                },
              }],
            },
          })
        }
        return jsonResponse({ code: 0, data: {} })
      })

      const session = makeTestSession({ tag: 'laneb-tail', tempDir, fetch: fetchMock, credentials: VALID_CREDS })
      const transport = new UpstreamTransport()
      const res = await session.withTurnSlot(undefined, (lease) =>
        transport.sendTurn(lease, session, 'read README', {
          taskMode: true,
          workspaceRoot: tempDir,
          declaredTools: [
            { type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } } },
          ],
        }),
      )

      expect(ackCalls).toBeGreaterThanOrEqual(2)
      expect(res.toolCalls?.length ?? 0).toBeGreaterThan(0)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})

describe('P1 RT-13 + MA-01: empty profile caching (with scanRoots key) & single probe in ModelDiscoveryService.list()', () => {
  beforeEach(() => {
    resetProfileProbeCache()
  })

  afterEach(() => {
    resetProfileProbeCache()
  })

  it('caches empty profile probe results within TTL and distinguishes different scanRoots', () => {
    let processCalls = 0
    const common = {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\NoSuchLocal', APPDATA: 'C:\\NoSuchRoaming' },
      appDataBases: [] as string[],
      exists: () => false,
      processCommandLines: () => {
        processCalls += 1
        return []
      },
      now: () => 10_000,
    }

    expect(listDoubaoProfiles({ ...common, scanRoots: ['Z:\\empty-a'] })).toEqual([])
    expect(listDoubaoProfiles({ ...common, scanRoots: ['Z:\\empty-a'] })).toEqual([])
    expect(processCalls).toBe(1)

    // Different scanRoots must miss the cache key
    expect(listDoubaoProfiles({ ...common, scanRoots: ['Z:\\empty-b'] })).toEqual([])
    expect(processCalls).toBe(2)
  })

  it('calls listProfileDirs only once per ModelDiscoveryService.list() cache miss', () => {
    let listDirCalls = 0
    const discovery = createModelDiscovery({
      listProfileDirs: () => {
        listDirCalls += 1
        return []
      },
    })
    discovery.list(1_000)
    expect(listDirCalls).toBe(1)
  })
})
