import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationStore } from '../src/domain/session/index.ts'
import { DoubaoStatsTracker } from '../src/domain/stats/index.ts'
import { CODE_INVALID_PARAM, CODE_SESSION_DEAD, DoubaoUpstreamError } from '../src/domain/wire/index.ts'
import {
  AccountSession,
  REQUIRED_COOKIE_NAMES,
  SingleAccountSessionProvider,
} from '../src/infra/account/index.ts'
import { UpstreamTransport } from '../src/infra/upstream/index.ts'
import { TurnExecutor } from '../src/app/turn/index.ts'
import { createLoopbackShim } from '../src/app/shim/index.ts'
import { TEST_WEB_FINGERPRINT } from './setup-env.ts'

let dir = ''

function makeSession(cooldownMs = 60_000): AccountSession {
  return new AccountSession({
    accountId: 'turn-acct',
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

function frame(event: string, data: unknown): string {
  return `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function okStreamResponse(text: string, convId = 'conv-new'): Response {
  return new Response(
    frame('SSE_ACK', { ack_client_meta: { conversation_id: convId } })
    + frame('STREAM_CHUNK', { content: { content_block: [{ block_type: 10000, content: { text_block: { text } } }] } })
    + frame('SSE_REPLY_END', {}),
    { status: 200 },
  )
}

function errorStreamResponse(code: number, msg: string): Response {
  return new Response(
    frame('STREAM_ERROR', { error_code: code, error_msg: msg }),
    { status: 200 },
  )
}

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-turn-exec-'))
})

afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

describe('TurnExecutor unified stream & non-stream orchestration', () => {
  it('blocks immediately on RiskCircuit BEFORE fetchQuota and image upload (zero upstream requests)', async () => {
    const session = makeSession(60_000)
    session.openRiskCircuit(session.getEpoch(), '710022004')

    const fetchQuotaMock = vi.fn(async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }))
    const uploadImagesMock = vi.fn(async () => ([{
      identifier: 'id-1',
      name: 'a.png',
      uri: 'tos/a.png',
      width: 1,
      height: 1,
      format: 'png',
    }]))
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const executor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(session),
      sessions: new ConversationStore(),
      stats: new DoubaoStatsTracker(),
      transport: new UpstreamTransport(),
      fetchQuota: fetchQuotaMock,
      uploadImages: uploadImagesMock,
    })

    await expect(executor.execute({
      request: {
        stream: false,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'describe this image' },
            { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
          ],
        }],
      },
    })).rejects.toMatchObject({ code: 710022004, local: true })

    expect(fetchQuotaMock).not.toHaveBeenCalled()
    expect(uploadImagesMock).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('retries non-streaming (stream: false) 710020202 by rebuilding full history & attachments without self-deadlock', async () => {
    const session = makeSession(60_000)
    const sessions = new ConversationStore()
    const capturedBodies: Array<Record<string, any>> = []
    let callNum = 0

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      callNum += 1
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')))
      if (callNum === 1) return okStreamResponse('first answer', 'conv-old')
      if (callNum === 2) return errorStreamResponse(CODE_INVALID_PARAM, 'common invalid param')
      return okStreamResponse('recovered answer', 'conv-fresh')
    }))

    const uploadImagesMock = vi.fn(async (images: readonly unknown[]) => images.map(() => ({
      identifier: `id-${Math.random()}`,
      name: 'img.png',
      uri: 'tos/img.png',
      width: 1,
      height: 1,
      format: 'png',
    })))

    const executor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(session),
      sessions,
      stats: new DoubaoStatsTracker(),
      transport: new UpstreamTransport(),
      fetchQuota: async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }),
      uploadImages: uploadImagesMock,
    })

    // Turn 1: establishes conv-old with an image in turn 1
    const turn1 = await executor.execute({
      hostSessionId: 'sess-1',
      request: {
        stream: false,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'TURN_ONE_CONTEXT' },
            { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
          ],
        }],
      },
    })
    expect(turn1.content).toBe('first answer')
    expect(uploadImagesMock).toHaveBeenCalledTimes(1)

    // Turn 2 (stream: false): continuation hits 710020202 -> must rebuild FULL history + turn-1 image
    const turn2 = await executor.execute({
      hostSessionId: 'sess-1',
      request: {
        stream: false,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'TURN_ONE_CONTEXT' },
              { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
            ],
          },
          { role: 'assistant', content: 'first answer' },
          { role: 'user', content: 'TURN_TWO_FOLLOWUP' },
        ],
      },
    })

    expect(turn2.content).toBe('recovered answer')
    expect(callNum).toBe(3)
    // Attempt 2 was continuation (delta only, carrying conv-old)
    expect(capturedBodies[1]?.option?.need_create_conversation).toBe(false)
    expect(capturedBodies[1]?.client_meta?.conversation_id).toBe('conv-old')
    expect(capturedBodies[1]?.messages?.[0]?.content_block?.[0]?.content?.text_block?.text).not.toContain('TURN_ONE_CONTEXT')
    // Attempt 3 was full-history rebuild (new conversation, contains TURN_ONE_CONTEXT + TURN_TWO_FOLLOWUP + attachment block!)
    expect(capturedBodies[2]?.option?.need_create_conversation).toBe(true)
    expect(capturedBodies[2]?.client_meta?.conversation_id).toBe('')
    const rebuiltText = capturedBodies[2]?.messages?.[0]?.content_block?.[0]?.content?.text_block?.text as string
    expect(rebuiltText).toContain('TURN_ONE_CONTEXT')
    expect(rebuiltText).toContain('TURN_TWO_FOLLOWUP')
    expect(capturedBodies[2]?.messages?.[0]?.content_block).toHaveLength(2) // text + 10052 attachment
    expect(uploadImagesMock).toHaveBeenCalledTimes(2)
  })

  it('invalidates session epoch on non-streaming (stream: false) session_dead', async () => {
    const session = makeSession(60_000)
    const epochBefore = session.getEpoch()

    vi.stubGlobal('fetch', vi.fn(async () => errorStreamResponse(CODE_SESSION_DEAD, 'session expired')))

    const executor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(session),
      sessions: new ConversationStore(),
      stats: new DoubaoStatsTracker(),
      transport: new UpstreamTransport(),
      fetchQuota: async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }),
    })

    await expect(executor.execute({
      hostSessionId: 'sess-dead',
      request: {
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
    })).rejects.toMatchObject({ code: CODE_SESSION_DEAD })

    expect(session.getEpoch()).toBe(epochBefore + 1)
  })

  it('guards 710020202 retry with !emittedAnyDelta so partial streaming output is never duplicated', async () => {
    const session = makeSession(60_000)
    const sessions = new ConversationStore()
    let callNum = 0

    vi.stubGlobal('fetch', vi.fn(async () => {
      callNum += 1
      if (callNum === 1) return okStreamResponse('first', 'conv-1')
      // Continuation emits a delta and THEN fails with 710020202
      return new Response(
        frame('STREAM_CHUNK', { content: { content_block: [{ block_type: 10000, content: { text_block: { text: 'partial-' } } }] } })
        + frame('STREAM_ERROR', { error_code: CODE_INVALID_PARAM, error_msg: 'common invalid param' }),
        { status: 200 },
      )
    }))

    const executor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(session),
      sessions,
      stats: new DoubaoStatsTracker(),
      transport: new UpstreamTransport(),
      fetchQuota: async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }),
    })

    await executor.execute({
      hostSessionId: 'sess-partial',
      request: { stream: true, messages: [{ role: 'user', content: 'turn 1' }] },
    })

    const received: string[] = []
    await expect(executor.execute({
      hostSessionId: 'sess-partial',
      request: {
        stream: true,
        messages: [
          { role: 'user', content: 'turn 1' },
          { role: 'assistant', content: 'first' },
          { role: 'user', content: 'turn 2' },
        ],
      },
      onEvent: (event) => {
        if (event.type === 'text') received.push(event.delta)
      },
    })).rejects.toBeInstanceOf(DoubaoUpstreamError)

    expect(received).toEqual(['partial-'])
    // Must NOT have retried after emitting a delta
    expect(callNum).toBe(2)
  })

  it('LoopbackShim removes obsolete /quota route (returns 404)', async () => {
    const shim = createLoopbackShim()
    try {
      const base = await shim.baseUrl()
      const res = await fetch(`${base}/quota`, {
        headers: { Authorization: `Bearer ${shim.token()}` },
      })
      expect(res.status).toBe(404)
    } finally {
      await shim.close()
    }
  })

  it('toolEmulation 开启时流式阶段不透传原始 onText，避免 doubao-tool 代码块泄露与正文重复', async () => {
    const session = makeSession()
    const provider = new SingleAccountSessionProvider(session)
    const streamedChunks: string[] = []
    const transport = {
      sendTurn: vi.fn(async (_lease, _sess, _prompt, options) => {
        const raw = '先查一下仓库。\n\n```doubao-tool\n{"name":"run_code","arguments":{"code":"1+1"}}\n```'
        options?.callbacks?.onText?.(raw)
        return {
          text: raw,
          images: [],
          conversationId: 'conv-emul-1',
        }
      }),
    }
    const executor = new TurnExecutor({
      sessionProvider: provider,
      sessions: new ConversationStore(),
      stats: new DoubaoStatsTracker(),
      transport: transport as never,
      fetchQuota: vi.fn(async () => ({ exhausted: false } as never)),
      getLiveModels: () => [],
      toolEmulation: () => true,
    })

    const turn = await executor.execute({
      request: {
        model: 'doubao-seed-2.0-code',
        stream: true,
        messages: [{ role: 'user', content: '查仓库' }],
        tools: [{
          type: 'function',
          function: {
            name: 'run_code',
            parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
          },
        }],
      },
      onEvent: (event) => {
        if (event.type === 'text') streamedChunks.push(event.delta)
      },
    })

    expect(streamedChunks).toEqual(['先查一下仓库。'])
    expect(streamedChunks.join('')).not.toContain('doubao-tool')
    expect(turn.emulate).toBe(true)
    expect(turn.visibleAnswerText).toBe('先查一下仓库。')
    expect(turn.visibleAnswerText).not.toContain('doubao-tool')
    expect(turn.toolCalls).toHaveLength(1)
    expect(turn.toolCalls[0]?.name).toBe('run_code')
  })
})
