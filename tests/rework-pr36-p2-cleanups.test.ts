/**
 * PR #36 post-acceptance P2 cleanup regression tests:
 *   - image-local.ts passes `redirect: 'manual'`
 *   - errors.ts treats 409 (`CODE_TASK_RUNTIME_UNAVAILABLE`) as non-retryable
 *   - dpapi.ts trims blank `SystemRoot` before falling back to `windir` / `C:\Windows`
 *   - DoubaoCatalogStore isolates shared inflight fetch from individual caller AbortSignal
 *   - cdp-client.ts rejects promptly on socket `close` without waiting for full timeout
 *   - turn-executor.ts resets continuation stats after 710020202 fresh-turn retry
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CODE_INVALID_PARAM,
  CODE_TASK_RUNTIME_UNAVAILABLE,
  DoubaoUpstreamError,
  isRetryableFailure,
} from '../src/domain/wire/index.ts'
import { ConversationStore } from '../src/domain/session/index.ts'
import { DoubaoStatsTracker } from '../src/domain/stats/index.ts'
import { resolveChatUsage } from '../src/domain/tokens/index.ts'
import {
  SingleAccountSessionProvider,
  cdpCommand,
  resolveSystemPowershellPath,
} from '../src/infra/account/index.ts'
import { UpstreamTransport } from '../src/infra/upstream/index.ts'
import { TurnExecutor, imageMarkdownLocal } from '../src/app/turn/index.ts'
import {
  refreshDoubaoCatalog,
  resetCatalogStoreForTests,
} from '../src/client/DoubaoCatalogStore.ts'
import { makeTestSession, sseFrame } from './helpers/test-session.ts'

describe('P2 cleanups regression suite', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    resetCatalogStoreForTests()
  })

  it('passes redirect:"manual" when downloading generated images locally', async () => {
    let seenRedirect: RequestRedirect | undefined
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      seenRedirect = init?.redirect
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/evil' } })
    })
    const md = await imageMarkdownLocal([{ url: 'https://cdn.doubao.com/img.png' }], {
      fetchFn: fetchMock as typeof fetch,
    })
    expect(seenRedirect).toBe('manual')
    expect(md).toContain('https://cdn.doubao.com/img.png')
  })

  it('marks 409 CODE_TASK_RUNTIME_UNAVAILABLE as non-retryable', () => {
    const err = new DoubaoUpstreamError('task runtime unavailable', CODE_TASK_RUNTIME_UNAVAILABLE)
    expect(isRetryableFailure(err)).toBe(false)
  })

  it('trims blank SystemRoot in resolveSystemPowershellPath before falling back to windir', () => {
    const resolved = resolveSystemPowershellPath(
      { SystemRoot: '   ', windir: 'D:\\WinDir' },
      (p) => p.includes('WinDir'),
    )
    expect(resolved).toContain('WinDir')
  })

  it('isolates shared DoubaoCatalogStore fetch from a single caller AbortSignal', async () => {
    resetCatalogStoreForTests()
    let resolveFetch!: (res: Response) => void
    let fetchAborted = false
    const fetchMock = vi.fn((_input: string | URL, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => { fetchAborted = true })
      return new Promise<Response>((resolve) => { resolveFetch = resolve })
    })
    vi.stubGlobal('fetch', fetchMock)

    const ctrlA = new AbortController()
    const pA = refreshDoubaoCatalog(true, ctrlA.signal)
    const pB = refreshDoubaoCatalog(true)

    ctrlA.abort()
    await pA
    expect(fetchAborted).toBe(false)

    resolveFetch(new Response(JSON.stringify({ ok: true, models: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    await pB
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects cdpCommand immediately on socket close instead of waiting for timeout', async () => {
    const listeners = new Map<string, Array<(ev: unknown) => void>>()
    class FakeWebSocket {
      constructor(_url: string) {
        setTimeout(() => {
          for (const fn of listeners.get('close') ?? []) fn({})
        }, 10)
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = listeners.get(type) ?? []
        list.push(fn)
        listeners.set(type, list)
      }
      send() {}
      close() {}
    }
    vi.stubGlobal('WebSocket', FakeWebSocket)

    const started = Date.now()
    const err = await cdpCommand('ws://127.0.0.1:9333/test', 'Storage.getCookies', {}, 10_000).catch((e: unknown) => e)
    expect(Date.now() - started).toBeLessThan(500)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('closed')
  })

  it('resets continuation stats when 710020202 retry rebuilds as a fresh full-history turn', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'dsh-p2-turn-'))
    try {
      let attempt = 0
      const fetchMock = vi.fn(async () => {
        attempt += 1
        if (attempt === 1) {
          return new Response(
            sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-old' } })
            + sseFrame('STREAM_CHUNK', { content: { content_block: [{ block_type: 10000, content: { text_block: { text: 'first' } } }] } })
            + sseFrame('SSE_REPLY_END', {}),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        if (attempt === 2) {
          return new Response(
            sseFrame('STREAM_ERROR', { error_code: CODE_INVALID_PARAM, error_msg: 'invalid conv' }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        return new Response(
          sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-fresh' } })
          + sseFrame('STREAM_CHUNK', { content: { content_block: [{ block_type: 10000, content: { text_block: { text: 'recovered' } } }] } })
          + sseFrame('SSE_REPLY_END', {}),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      })

      const session = makeTestSession({ tag: 'p2-retry', tempDir, fetch: fetchMock })
      const stats = new DoubaoStatsTracker()
      const executor = new TurnExecutor({
        sessionProvider: new SingleAccountSessionProvider(session),
        sessions: new ConversationStore(),
        stats,
        transport: new UpstreamTransport(),
        fetchQuota: async () => ({ exhausted: false, windows: [] }),
      })

      await executor.execute({
        hostSessionId: 's-p2',
        request: { model: 'doubao-seed-2.0-code', messages: [{ role: 'user', content: 'turn 1' }] },
      })
      const res2 = await executor.execute({
        hostSessionId: 's-p2',
        request: {
          model: 'doubao-seed-2.0-code',
          messages: [
            { role: 'user', content: 'turn 1' },
            { role: 'assistant', content: 'first' },
            { role: 'user', content: 'turn 2' },
          ],
        },
      })

      expect(res2.content).toBe('recovered')
      expect(stats.snapshot().totals.continuations).toBe(0)
      expect(res2.usage.cachedInputTokens).toBe(0)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('counts cachedPrefixMessages against non-system messages in resolveChatUsage', () => {
    const withHugeSystem = resolveChatUsage({
      messages: [
        { role: 'system', content: 'S'.repeat(800) },
        { role: 'user', content: 'turn 1' },
        { role: 'assistant', content: 'reply 1' },
        { role: 'user', content: 'turn 2' },
      ],
      cachedPrefixMessages: 2,
      answerText: 'ok',
    })
    const withoutSystem = resolveChatUsage({
      messages: [
        { role: 'user', content: 'turn 1' },
        { role: 'assistant', content: 'reply 1' },
        { role: 'user', content: 'turn 2' },
      ],
      cachedPrefixMessages: 2,
      answerText: 'ok',
    })
    expect(withHugeSystem.cachedInputTokens).toBe(withoutSystem.cachedInputTokens)
  })

  it('marks local missing core cookies in UpstreamTransport with local:true', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'dsh-p2-local-cookie-'))
    try {
      const session = makeTestSession({ tag: 'p2-cookie', tempDir })
      const transport = new UpstreamTransport()
      const err = await session.withTurnSlot(undefined, (lease) =>
        transport.sendTurn(lease, session, 'hi', {
          taskMode: false,
          credentials: { ok: true, header: '', pairs: new Map() },
        }),
      ).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(DoubaoUpstreamError)
      expect((err as DoubaoUpstreamError).local).toBe(true)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('rejects cleanly when cdpCommand socket.send throws synchronously on open', async () => {
    let closed = false
    const listeners = new Map<string, Array<(ev: unknown) => void>>()
    class ThrowingWebSocket {
      constructor(_url: string) {
        setTimeout(() => {
          for (const fn of listeners.get('open') ?? []) fn({})
        }, 5)
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = listeners.get(type) ?? []
        list.push(fn)
        listeners.set(type, list)
      }
      send() {
        throw new Error('InvalidStateError: socket closing')
      }
      close() {
        closed = true
      }
    }
    vi.stubGlobal('WebSocket', ThrowingWebSocket)

    const err = await cdpCommand('ws://127.0.0.1:9333/test', 'Storage.getCookies', {}, 5_000).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('InvalidStateError')
    expect(closed).toBe(true)
  })
})
