/**
 * Rework #39 (`[Rework 2/5]`): UpstreamTransport & WireCodec seam regression tests.
 *
 * Covers all 6 acceptance criteria at the public module seams:
 *   1. TaskMode slow-thinking idle ceiling (90s–120s), 15s grace window after
 *      STREAM_TIMEOUT_CONTROL, and activity refresh on all valid progress frames.
 *   2. Best-effort, non-blocking, risk-safe Doubao task stop/finalize protocol
 *      on tool handoff and bounded timeout.
 *   3. Synchronous Lane B tool_local abort on bounded timeout (zero extra polls,
 *      immediate cancellation of in-flight ack HTTP request).
 *   4. Bridged DSH tool call preservation when upload/complete ack transiently
 *      fails (while still aborting on 710022004 / 710012001 / HTTP 401/403).
 *   5. Unified SSE deduplication & final text source of truth (2+ char repeated
 *      incremental deltas preserved; cumulative snapshots never double-joined).
 *   6. Explicit `context_overflow` error when tool contract exceeds byte budget.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DoubaoUpstreamError,
  classifyDoubaoFailure,
  fitPromptToByteBudget,
} from '../src/domain/wire/index.ts'

describe('Rework #39: prompt-builder tool contract byte budget overflow', () => {
  it('throws context_overflow when tool contract alone exceeds byte budget instead of truncating user message to 1 char', () => {
    const oversizedContract = 'T'.repeat(230_000)
    let caught: unknown
    try {
      fitPromptToByteBudget([{ role: 'user', content: '请帮我重构这个模块' }], oversizedContract)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    expect(classifyDoubaoFailure(caught as DoubaoUpstreamError)).toBe('context_overflow')
    expect((caught as DoubaoUpstreamError).local).toBe(true)
  })

  it('throws context_overflow when remaining budget after tool contract cannot fit even 1 character of user message', () => {
    // Budget is 220_000 - 8_192 = 211_808 bytes; leave only 2 bytes while a Chinese char needs 3 UTF-8 bytes.
    const almostFullContract = 'T'.repeat(220_000 - 8_192 - 2)
    let caught: unknown
    try {
      fitPromptToByteBudget([{ role: 'user', content: '你好世界' }], almostFullContract)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DoubaoUpstreamError)
    expect(classifyDoubaoFailure(caught as DoubaoUpstreamError)).toBe('context_overflow')
  })
})

describe('Rework #39: unified SSE deduplication & final text source of truth', () => {
  it('preserves 2+ char repeated incremental CHUNK_DELTA and STREAM_CHUNK deltas for both answer and thinking', async () => {
    const { StreamAssembler } = await import('../src/domain/wire/index.ts')
    const textDeltas: string[] = []
    const thinkingDeltas: string[] = []
    const assembler = new StreamAssembler({
      onText: (d) => textDeltas.push(d),
      onThinking: (d) => thinkingDeltas.push(d),
    })

    // Repeated 2-char thinking tokens in STREAM_CHUNK (no trailing STREAM_MSG_NOTIFY replay!)
    assembler.handleFrame({
      event: 'STREAM_CHUNK',
      data: JSON.stringify({ block_type: 10040, block_id: 't1', content: { text_block: { text: 'ha' } } }),
    })
    assembler.handleFrame({
      event: 'STREAM_CHUNK',
      data: JSON.stringify({ block_type: 10040, block_id: 't1', content: { text_block: { text: 'ha' } } }),
    })

    // Repeated 2+ char answer tokens in CHUNK_DELTA (indentation + repeated words)
    assembler.handleFrame({
      event: 'STREAM_CHUNK',
      data: JSON.stringify({ block_type: 10000, block_id: 'a1', content: { text_block: { text: '哈哈' } } }),
    })
    assembler.handleFrame({
      event: 'STREAM_CHUNK',
      data: JSON.stringify({ block_type: 10000, block_id: 'a1', content: { text_block: { text: '哈哈' } } }),
    })
    assembler.handleFrame({ event: 'CHUNK_DELTA', data: JSON.stringify({ text: '  ' }) })
    assembler.handleFrame({ event: 'CHUNK_DELTA', data: JSON.stringify({ text: '  ' }) })
    assembler.handleFrame({ event: 'CHUNK_DELTA', data: JSON.stringify({ text: '哈哈哈哈' }) })
    assembler.handleFrame({ event: 'SSE_REPLY_END', data: '{}' })

    const final = assembler.finalize()
    expect(thinkingDeltas.join('')).toBe('haha')
    expect(final.reasoningText).toBe('haha')
    expect(textDeltas.join('')).toBe('哈哈哈哈    哈哈哈哈')
    expect(final.text).toBe('哈哈哈哈    哈哈哈哈')
  })

  it('never double-concatenates cumulative STREAM_CHUNK snapshots in finalize() or partialResult()', async () => {
    const { StreamAssembler } = await import('../src/domain/wire/index.ts')
    const textDeltas: string[] = []
    const thinkingDeltas: string[] = []
    const assembler = new StreamAssembler({
      onText: (d) => textDeltas.push(d),
      onThinking: (d) => thinkingDeltas.push(d),
    })

    assembler.handleFrame({
      event: 'STREAM_CHUNK',
      data: JSON.stringify({
        patch_op: [
          { patch_value: { content_block: [{ block_type: 10040, block_id: 't1', content: { text_block: { text: '先想' } } }] } },
          { patch_value: { content_block: [{ block_type: 10000, block_id: 'a1', content: { text_block: { text: '你好' } } }] } },
        ],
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
    assembler.handleFrame({
      event: 'STREAM_CHUNK',
      data: JSON.stringify({
        patch_op: [
          { patch_value: { content_block: [{ block_type: 10000, block_id: 'a1', content: { text_block: { text: '你好世界！' } }, is_finish: true }] } },
        ],
      }),
    })
    // Trailing duplicate is_finish snapshot must not duplicate text
    assembler.handleFrame({
      event: 'STREAM_CHUNK',
      data: JSON.stringify({
        patch_op: [
          { patch_value: { content_block: [{ block_type: 10000, block_id: 'a1', content: { text_block: { text: '你好世界！' } }, is_finish: true }] } },
        ],
      }),
    })

    const partial = assembler.partialResult()
    expect(partial.text).toBe('你好世界！')
    expect(partial.reasoningText).toBe('先想清楚')

    assembler.handleFrame({ event: 'SSE_REPLY_END', data: '{}' })
    const final = assembler.finalize()
    expect(textDeltas).toEqual(['你好', '世界', '！'])
    expect(thinkingDeltas).toEqual(['先想', '清楚'])
    expect(final.text).toBe('你好世界！')
    expect(final.reasoningText).toBe('先想清楚')
  })
})

const WRITE_FILE_TOOL = {
  type: 'function' as const,
  function: {
    name: 'write_file',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
  },
}

function makeWorkspaceAckPayload(path = 'note.txt', content = 'hello') {
  return {
    code: 0,
    data: {
      msgs: [{
        body: {
          cmd_call: {
            id: 'workspace_apply',
            input: JSON.stringify({
              request_id: 'req-1',
              operations: [{ type: 'write_file', path, content }],
            }),
          },
        },
      }],
    },
  }
}

describe('Rework #39: tool-local ack resilience (preserve bridged DSH tool calls)', () => {
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-rework39-ack-'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('preserves bridged DSH tool calls when upload_command_result transiently fails with HTTP 500 or network error', async () => {
    const { UpstreamTransport } = await import('../src/infra/upstream/index.ts')
    const { jsonResponse, makeTestSession, sseFrame } = await import('./helpers/test-session.ts')
    const encoder = new TextEncoder()

    for (const mode of ['http500', 'networkError'] as const) {
      let ackCount = 0
      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/chat/completion')) {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: `conv-${mode}` } })))
              init?.signal?.addEventListener('abort', () => {
                try { controller.close() } catch { /* ignore */ }
              })
            },
          })
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        if (url.includes('/tool_local/msg/ack')) {
          ackCount += 1
          return ackCount === 1 ? jsonResponse(makeWorkspaceAckPayload()) : jsonResponse({ code: 710010702 })
        }
        if (url.includes('/tool_local/upload_command_result')) {
          if (mode === 'networkError') throw new TypeError('socket hang up')
          return new Response('internal error', { status: 500 })
        }
        return jsonResponse({ code: 0, data: {} })
      })
      vi.stubGlobal('fetch', fetchMock)

      const session = makeTestSession({ tag: `upload-${mode}`, tempDir, fetch: fetchMock })
      const transport = new UpstreamTransport({ taskIdleTimeoutMs: 5_000, streamTimeoutGraceMs: 2_000 })
      const result = await session.withTurnSlot(undefined, (lease) =>
        transport.sendTurn(lease, session, 'write note.txt', {
          taskMode: true,
          declaredTools: [WRITE_FILE_TOOL],
        }),
      )

      expect(result.toolCalls).toHaveLength(1)
      expect(result.toolCalls?.[0]?.name).toBe('write_file')
      expect(session.isRiskCircuitOpen()).toBe(false)
    }
  })

  it('preserves bridged DSH tool calls when msg/complete transiently fails with HTTP 502', async () => {
    const { UpstreamTransport } = await import('../src/infra/upstream/index.ts')
    const { jsonResponse, makeTestSession, sseFrame } = await import('./helpers/test-session.ts')
    const encoder = new TextEncoder()
    let ackCount = 0

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/chat/completion')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-comp-502' } })))
            init?.signal?.addEventListener('abort', () => {
              try { controller.close() } catch { /* ignore */ }
            })
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (url.includes('/tool_local/msg/ack')) {
        ackCount += 1
        return ackCount === 1 ? jsonResponse(makeWorkspaceAckPayload()) : jsonResponse({ code: 710010702 })
      }
      if (url.includes('/tool_local/upload_command_result')) {
        return jsonResponse({ code: 0, data: {} })
      }
      if (url.includes('/tool_local/msg/complete')) {
        return new Response('bad gateway', { status: 502 })
      }
      return jsonResponse({ code: 0, data: {} })
    })
    vi.stubGlobal('fetch', fetchMock)

    const session = makeTestSession({ tag: 'complete-502', tempDir, fetch: fetchMock })
    const transport = new UpstreamTransport({ taskIdleTimeoutMs: 5_000, streamTimeoutGraceMs: 2_000 })
    const result = await session.withTurnSlot(undefined, (lease) =>
      transport.sendTurn(lease, session, 'write note.txt', {
        taskMode: true,
        declaredTools: [WRITE_FILE_TOOL],
      }),
    )

    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls?.[0]?.name).toBe('write_file')
  })

  it('still aborts and refuses bridged tool calls when upload_command_result returns 710022004 or HTTP 401', async () => {
    const { UpstreamTransport } = await import('../src/infra/upstream/index.ts')
    const { jsonResponse, makeTestSession, sseFrame } = await import('./helpers/test-session.ts')
    const encoder = new TextEncoder()

    for (const fatalCase of ['risk', 'auth401'] as const) {
      let ackCount = 0
      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/chat/completion')) {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: `conv-${fatalCase}` } })))
              init?.signal?.addEventListener('abort', () => {
                try { controller.close() } catch { /* ignore */ }
              })
            },
          })
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        if (url.includes('/tool_local/msg/ack')) {
          ackCount += 1
          return ackCount === 1 ? jsonResponse(makeWorkspaceAckPayload()) : jsonResponse({ code: 710010702 })
        }
        if (url.includes('/tool_local/upload_command_result')) {
          return fatalCase === 'risk'
            ? jsonResponse({ code: 710022004, msg: 'captcha required' })
            : new Response('unauthorized', { status: 401 })
        }
        return jsonResponse({ code: 0, data: {} })
      })
      vi.stubGlobal('fetch', fetchMock)

      const session = makeTestSession({ tag: `fatal-${fatalCase}`, tempDir, riskCooldownMs: 60_000, fetch: fetchMock })
      const initialEpoch = session.getEpoch()
      const transport = new UpstreamTransport({ taskIdleTimeoutMs: 5_000, streamTimeoutGraceMs: 2_000 })
      const error = await session.withTurnSlot(undefined, (lease) =>
        transport.sendTurn(lease, session, 'write note.txt', {
          taskMode: true,
          declaredTools: [WRITE_FILE_TOOL],
        }),
      ).catch((e: unknown) => e)

      expect(error).toBeInstanceOf(DoubaoUpstreamError)
      if (fatalCase === 'risk') {
        expect(session.isRiskCircuitOpen()).toBe(true)
        expect(classifyDoubaoFailure(error as DoubaoUpstreamError)).toBe('rate_limited')
      } else {
        expect(session.getEpoch()).toBe(initialEpoch + 1)
        expect(classifyDoubaoFailure(error as DoubaoUpstreamError)).toBe('session_dead')
      }
    }
  })
})

describe('Rework #39: TaskMode slow-thinking timeout, full progress refresh, sync Lane B abort & stop protocol', () => {
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-rework39-tm-'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('sets default TaskMode slow-thinking idle ceiling to 90s–120s and keeps 15s STREAM_TIMEOUT_CONTROL grace window', async () => {
    const {
      DEFAULT_TASK_IDLE_TIMEOUT_MS,
      DEFAULT_STREAM_TIMEOUT_GRACE_MS,
    } = await import('../src/infra/upstream/index.ts')
    expect(DEFAULT_TASK_IDLE_TIMEOUT_MS).toBeGreaterThanOrEqual(90_000)
    expect(DEFAULT_TASK_IDLE_TIMEOUT_MS).toBeLessThanOrEqual(120_000)
    expect(DEFAULT_STREAM_TIMEOUT_GRACE_MS).toBe(15_000)
  })

  it('refreshes TaskMode activity timer on all valid non-empty server progress frames without premature timeout', async () => {
    const { UpstreamTransport } = await import('../src/infra/upstream/index.ts')
    const { jsonResponse, makeTestSession, sseFrame } = await import('./helpers/test-session.ts')
    const encoder = new TextEncoder()
    const timers: Array<ReturnType<typeof setTimeout>> = []

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/chat/completion')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-slow' } })))
            // Emit valid non-empty progress frames that do NOT trigger onText/onThinking deltas
            timers.push(setTimeout(() => {
              try {
                controller.enqueue(encoder.encode(sseFrame('FULL_MSG_NOTIFY', { message: { message_id: 'msg-1' } })))
              } catch { /* ignore */ }
            }, 50))
            timers.push(setTimeout(() => {
              try {
                controller.enqueue(encoder.encode(sseFrame('STREAM_CHUNK', {
                  block_type: 10040,
                  block_id: 't-shell',
                  content: { thinking_block: { streaming_title: '正在思考' } },
                })))
              } catch { /* ignore */ }
            }, 110))
            timers.push(setTimeout(() => {
              try {
                controller.enqueue(encoder.encode(sseFrame('TASK_PROGRESS', { stage: 'subagent_running' })))
              } catch { /* ignore */ }
            }, 170))
            timers.push(setTimeout(() => {
              try {
                controller.enqueue(encoder.encode(sseFrame('STREAM_CHUNK', {
                  block_type: 10000,
                  block_id: 'ans-1',
                  content: { text_block: { text: '慢思考完成' } },
                })))
                controller.enqueue(encoder.encode(sseFrame('SSE_REPLY_END', {})))
                controller.close()
              } catch { /* ignore */ }
            }, 220))
            init?.signal?.addEventListener('abort', () => {
              for (const t of timers) clearTimeout(t)
              try { controller.close() } catch { /* ignore */ }
            })
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return jsonResponse({ code: 710010702 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const session = makeTestSession({ tag: 'slow-progress', tempDir, fetch: fetchMock })
    const transport = new UpstreamTransport({ taskIdleTimeoutMs: 110, streamTimeoutGraceMs: 110 })
    const result = await session.withTurnSlot(undefined, (lease) =>
      transport.sendTurn(lease, session, 'deep think', { taskMode: true }),
    )
    for (const t of timers) clearTimeout(t)

    expect(result.text).toBe('慢思考完成')
  })

  it('synchronously aborts in-flight Lane B tool_local polling on bounded timeout with zero extra post-timeout polls', async () => {
    const { UpstreamTransport } = await import('../src/infra/upstream/index.ts')
    const { jsonResponse, makeTestSession, sseFrame } = await import('./helpers/test-session.ts')
    const encoder = new TextEncoder()
    let ackCalls = 0
    let secondAckAborted = false

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/chat/completion')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-sync-abort' } })))
            init?.signal?.addEventListener('abort', () => {
              try { controller.close() } catch { /* ignore */ }
            })
          },
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (url.includes('/tool_local/msg/ack')) {
        ackCalls += 1
        if (ackCalls === 1) {
          // Return a bookkeeping command so seq advances to 1 (which previously triggered 8 postStreamPolls)
          return jsonResponse({
            code: 0,
            data: {
              msgs: [{
                body: {
                  cmd_call: {
                    id: 'workspace_apply',
                    input: JSON.stringify({
                      request_id: 'req-bk',
                      operations: [{ type: 'mkdir', path: 'tmp-dir' }],
                    }),
                  },
                },
              }],
            },
          })
        }
        // Second ack hangs indefinitely until aborted by bounded timeout
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            secondAckAborted = true
            reject(new DOMException('Aborted', 'AbortError'))
          }
          if (init?.signal?.aborted) {
            onAbort()
          } else {
            init?.signal?.addEventListener('abort', onAbort, { once: true })
          }
        })
      }
      return jsonResponse({ code: 0, data: {} })
    })
    vi.stubGlobal('fetch', fetchMock)

    const session = makeTestSession({ tag: 'sync-abort', tempDir, fetch: fetchMock })
    const transport = new UpstreamTransport({ taskIdleTimeoutMs: 120, streamTimeoutGraceMs: 120 })
    const startedAt = Date.now()
    const error = await session.withTurnSlot(undefined, (lease) =>
      transport.sendTurn(lease, session, 'hang task', { taskMode: true, workspace: tempDir }),
    ).catch((e: unknown) => e)

    expect(Date.now() - startedAt).toBeLessThan(800)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    expect(secondAckAborted).toBe(true)
    expect(ackCalls).toBe(2)
  })

  it('sends best-effort non-blocking /chat/stop on tool handoff and bounded timeout, and skips it on RiskCircuit', async () => {
    const { UpstreamTransport } = await import('../src/infra/upstream/index.ts')
    const { jsonResponse, makeTestSession, sseFrame } = await import('./helpers/test-session.ts')
    const encoder = new TextEncoder()

    // 1. Tool handoff triggers /chat/stop with conversation_id & unique_key even if /chat/stop returns 404
    {
      let ackCount = 0
      const stopBodies: Array<Record<string, unknown>> = []
      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/chat/completion')) {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(sseFrame('SSE_ACK', {
                ack_client_meta: { conversation_id: 'conv-stop-handoff' },
                query_list: [{ question_id: 'msg-handoff' }],
              })))
              init?.signal?.addEventListener('abort', () => {
                try { controller.close() } catch { /* ignore */ }
              })
            },
          })
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        if (url.includes('/chat/stop')) {
          stopBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
          return new Response('not found', { status: 404 })
        }
        if (url.includes('/tool_local/msg/ack')) {
          ackCount += 1
          return ackCount === 1 ? jsonResponse(makeWorkspaceAckPayload()) : jsonResponse({ code: 710010702 })
        }
        return jsonResponse({ code: 0, data: {} })
      })
      vi.stubGlobal('fetch', fetchMock)

      const session = makeTestSession({ tag: 'stop-handoff', tempDir, fetch: fetchMock })
      const transport = new UpstreamTransport({ taskIdleTimeoutMs: 5_000, streamTimeoutGraceMs: 2_000 })
      const result = await session.withTurnSlot(undefined, (lease) =>
        transport.sendTurn(lease, session, 'write note', { taskMode: true, declaredTools: [WRITE_FILE_TOOL] }),
      )

      expect(result.toolCalls).toHaveLength(1)
      expect(stopBodies).toHaveLength(1)
      expect(stopBodies[0]).toMatchObject({
        conversation_id: 'conv-stop-handoff',
        message_id: 'msg-handoff',
      })
      expect(typeof stopBodies[0]?.unique_key).toBe('string')
    }

    // 2. Bounded timeout triggers /chat/stop even if /chat/stop throws network error
    {
      const stopBodies: Array<Record<string, unknown>> = []
      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/chat/completion')) {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(sseFrame('SSE_ACK', {
                ack_client_meta: { conversation_id: 'conv-stop-timeout' },
              })))
              init?.signal?.addEventListener('abort', () => {
                try { controller.close() } catch { /* ignore */ }
              })
            },
          })
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        if (url.includes('/chat/stop')) {
          stopBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
          throw new TypeError('network down')
        }
        return jsonResponse({ code: 710010702 })
      })
      vi.stubGlobal('fetch', fetchMock)

      const session = makeTestSession({ tag: 'stop-timeout', tempDir, fetch: fetchMock })
      const transport = new UpstreamTransport({ taskIdleTimeoutMs: 90, streamTimeoutGraceMs: 90 })
      const error = await session.withTurnSlot(undefined, (lease) =>
        transport.sendTurn(lease, session, 'stall', { taskMode: true }),
      ).catch((e: unknown) => e)

      expect(error).toBeInstanceOf(DoubaoUpstreamError)
      expect(stopBodies).toHaveLength(1)
      expect(stopBodies[0]?.conversation_id).toBe('conv-stop-timeout')
    }

    // 3. RiskCircuit (710022004) must NEVER call /chat/stop (no risk piercing)
    {
      let stopCalls = 0
      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/chat/completion')) {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(sseFrame('SSE_ACK', {
                ack_client_meta: { conversation_id: 'conv-stop-risk' },
              })))
              init?.signal?.addEventListener('abort', () => {
                try { controller.close() } catch { /* ignore */ }
              })
            },
          })
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        if (url.includes('/chat/stop')) {
          stopCalls += 1
          return jsonResponse({ code: 0 })
        }
        if (url.includes('/tool_local/msg/ack')) {
          return jsonResponse({ code: 710022004, msg: 'captcha' })
        }
        return jsonResponse({ code: 0 })
      })
      vi.stubGlobal('fetch', fetchMock)

      const session = makeTestSession({ tag: 'stop-risk', tempDir, riskCooldownMs: 60_000, fetch: fetchMock })
      const transport = new UpstreamTransport({ taskIdleTimeoutMs: 5_000, streamTimeoutGraceMs: 2_000 })
      const error = await session.withTurnSlot(undefined, (lease) =>
        transport.sendTurn(lease, session, 'risk turn', { taskMode: true }),
      ).catch((e: unknown) => e)

      expect(error).toBeInstanceOf(DoubaoUpstreamError)
      expect(session.isRiskCircuitOpen()).toBe(true)
      expect(stopCalls).toBe(0)
    }
  })
})
