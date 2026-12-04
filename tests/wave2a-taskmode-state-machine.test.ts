import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CODE_TASK_RUNTIME_UNAVAILABLE,
  DoubaoUpstreamError,
  StreamAssembler,
  collectBlocks,
  createBlockCollectState,
  fitPromptToByteBudget,
  isRetryableFailure,
  utf8ByteLength,
} from '../src/domain/wire/index.ts'
import { UpstreamTransport } from '../src/infra/upstream/index.ts'
import { jsonResponse, makeTestSession, sseFrame } from './helpers/test-session.ts'

describe('Wave 2A (#33): TaskMode bounded state machine & wire codec fixes', () => {
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-wave2a-'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('keeps thinking child blocks (10000 inside 10040) strictly isolated from answer text', () => {
    const state = createBlockCollectState()
    const into = { answer: [] as string[], thinking: [] as string[] }

    // Container 10040 -> child 10000 -> subsequent delta referencing child id
    collectBlocks([
      { block_type: 10040, block_id: 'think-root', content: { thinking_block: { streaming_title: '分析代码' } } },
      { block_type: 10000, block_id: 'think-child-1', parent_id: 'think-root', content: { text_block: { text: '第一步思考' } } },
    ], into, state)
    collectBlocks({ id: 'think-child-1', text: '第二步思考' }, into, state)
    collectBlocks({ block_type: 10000, block_id: 'ans-1', content: { text_block: { text: '最终答案' } } }, into, state)

    expect(into.thinking.join('')).toContain('第一步思考')
    expect(into.thinking.join('')).toContain('第二步思考')
    expect(into.answer.join('')).toBe('最终答案')
    expect(into.answer.join('')).not.toContain('第二步思考')
  })

  it('deduplicates prefixes in real-time onText and onThinking callbacks', () => {
    const textDeltas: string[] = []
    const thinkingDeltas: string[] = []
    const assembler = new StreamAssembler({
      onText: (d) => textDeltas.push(d),
      onThinking: (d) => thinkingDeltas.push(d),
    })

    assembler.handleFrame({
      event: 'STREAM_MSG_NOTIFY',
      data: JSON.stringify({
        content: {
          content_block: [
            { block_type: 10040, block_id: 't1', content: { text_block: { text: '先想' } } },
            { block_type: 10000, block_id: 'a1', content: { text_block: { text: '你好' } } },
          ],
        },
      }),
    })
    assembler.handleFrame({
      event: 'STREAM_CHUNK',
      data: JSON.stringify({
        patch_op: [
          { patch_value: { content_block: [{ block_type: 10040, block_id: 't1', content: { text_block: { text: '先想清楚' } } }] } },
          { patch_value: { content_block: [{ block_type: 10000, block_id: 'a1', content: { text_block: { text: '你好世界' } } }] } },
        ],
      }),
    })
    assembler.handleFrame({ event: 'SSE_REPLY_END', data: '{}' })

    expect(thinkingDeltas.join('')).toBe('先想清楚')
    expect(textDeltas.join('')).toBe('你好世界')
  })

  it('truncates 110k+ Chinese character prompts by true UTF-8 bytes preserving non-empty latest tail', () => {
    const longChinese = '汉'.repeat(115_000) + '结尾标记'
    const result = fitPromptToByteBudget([{ role: 'user', content: longChinese }], '')
    expect(result.truncated).toBe(true)
    const content = result.messages[0]?.content as string
    expect(content.length).toBeGreaterThan(50_000)
    expect(content.endsWith('结尾标记')).toBe(true)
    expect(utf8ByteLength(content)).toBeLessThanOrEqual(220_000 - 8_192)
  })

  it('closes SSE immediately and returns bridged DSH tool calls without hanging on idle tail stream', async () => {
    const encoder = new TextEncoder()
    let sseAborted = false
    let ackCount = 0

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/chat/completion')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-1' } })))
            init?.signal?.addEventListener('abort', () => {
              sseAborted = true
              try { controller.close() } catch { /* ignore */ }
            })
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (url.includes('/tool_local/msg/ack')) {
        ackCount += 1
        if (ackCount === 1) {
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
        return jsonResponse({ code: 710010702 })
      }
      return jsonResponse({ code: 0, data: {} })
    }))

    const session = makeTestSession({ tag: 'handoff', tempDir })
    const transport = new UpstreamTransport({ taskIdleTimeoutMs: 5_000, streamTimeoutGraceMs: 2_000 })
    const startedAt = Date.now()
    const result = await session.withTurnSlot(undefined, (lease) =>
      transport.sendTurn(lease, session, 'read README.md', {
        taskMode: true,
        declaredTools: [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } }],
      }),
    )

    expect(Date.now() - startedAt).toBeLessThan(2_000)
    expect(sseAborted).toBe(true)
    expect(result.toolCalls?.length).toBeGreaterThan(0)
  })

  it('bounds TaskMode stream after STREAM_TIMEOUT_CONTROL grace window without resetting on duplicate control frames', async () => {
    const encoder = new TextEncoder()
    let spamTimer: ReturnType<typeof setInterval> | undefined
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/chat/completion')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-timeout' } })))
            controller.enqueue(encoder.encode(sseFrame('STREAM_TIMEOUT_CONTROL', { timeout: 300 })))
            // Repeated STREAM_TIMEOUT_CONTROL frames every 35ms must NOT extend the 100ms grace window
            spamTimer = setInterval(() => {
              try {
                controller.enqueue(encoder.encode(sseFrame('STREAM_TIMEOUT_CONTROL', { timeout: 300 })))
              } catch { /* ignore */ }
            }, 35)
            init?.signal?.addEventListener('abort', () => {
              if (spamTimer !== undefined) clearInterval(spamTimer)
              try { controller.close() } catch { /* ignore */ }
            })
          },
          cancel() {
            if (spamTimer !== undefined) clearInterval(spamTimer)
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return jsonResponse({ code: 710010702 })
    }))

    const session = makeTestSession({ tag: 'grace', tempDir })
    const transport = new UpstreamTransport({
      streamTimeoutGraceMs: 100,
      taskIdleTimeoutMs: 5_000,
    })

    const startedAt = Date.now()
    const error = await session.withTurnSlot(undefined, (lease) =>
      transport.sendTurn(lease, session, 'hello', { taskMode: true }),
    ).catch((e: unknown) => e)
    if (spamTimer !== undefined) clearInterval(spamTimer)

    expect(Date.now() - startedAt).toBeLessThan(600)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    expect(isRetryableFailure(error)).toBe(true)
  })

  it('does NOT let empty STREAM_CHUNK or CHUNK_DELTA frames keep resetting the TaskMode idle ceiling', async () => {
    const encoder = new TextEncoder()
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/chat/completion')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-empty' } })))
            let tick = 0
            heartbeatTimer = setInterval(() => {
              tick += 1
              try {
                const ev = tick % 2 === 0 ? 'STREAM_CHUNK' : 'CHUNK_DELTA'
                controller.enqueue(encoder.encode(sseFrame(ev, {})))
              } catch { /* ignore */ }
            }, 30)
            init?.signal?.addEventListener('abort', () => {
              if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)
              try { controller.close() } catch { /* ignore */ }
            })
          },
          cancel() {
            if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return jsonResponse({ code: 710010702 })
    }))

    const session = makeTestSession({ tag: 'empty-chunks', tempDir })
    const transport = new UpstreamTransport({
      taskIdleTimeoutMs: 110,
      streamTimeoutGraceMs: 5_000,
    })

    const startedAt = Date.now()
    const error = await session.withTurnSlot(undefined, (lease) =>
      transport.sendTurn(lease, session, 'hello', { taskMode: true }),
    ).catch((e: unknown) => e)
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)

    expect(Date.now() - startedAt).toBeLessThan(600)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    expect(isRetryableFailure(error)).toBe(true)
  })

  it('does NOT silently downgrade TaskMode to plain chat on 710010702', async () => {
    const encoder = new TextEncoder()
    let chatCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('/chat/completion')) {
        chatCalls += 1
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(sseFrame('STREAM_ERROR', {
              error_code: CODE_TASK_RUNTIME_UNAVAILABLE,
              error_msg: 'task runtime unavailable',
            })))
            controller.close()
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return jsonResponse({ code: 710010702 })
    }))

    const session = makeTestSession({ tag: 'nodowngrade', tempDir })
    const transport = new UpstreamTransport()

    const error = await session.withTurnSlot(undefined, (lease) =>
      transport.sendTurn(lease, session, 'hello', { taskMode: true }),
    ).catch((e: unknown) => e)

    expect(chatCalls).toBe(1)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    expect((error as DoubaoUpstreamError).code).toBe(CODE_TASK_RUNTIME_UNAVAILABLE)
    expect(isRetryableFailure(error)).toBe(false)
  })
})
