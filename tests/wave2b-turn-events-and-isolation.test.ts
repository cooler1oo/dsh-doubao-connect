import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ConversationStore,
  isContinuation,
  messagesPrefixHash,
  resolveSessionKey,
} from '../src/domain/session/index.ts'
import { DoubaoStatsTracker } from '../src/domain/stats/index.ts'
import {
  buildToolContract,
  parseToolCalls,
  taskWorkspaceOperationsToDshCalls,
} from '../src/domain/tools/index.ts'
import { SingleAccountSessionProvider } from '../src/infra/account/index.ts'
import { UpstreamTransport } from '../src/infra/upstream/index.ts'
import { TurnExecutor, type TurnEvent } from '../src/app/turn/index.ts'
import { createDoubaoShim } from '../src/app/shim/index.ts'
import { jsonResponse, makeTestSession, sseFrame, sseResponse } from './helpers/test-session.ts'

describe('Wave 2B (#34): 5-event TurnExecutor, strict doubao-tool fence & session isolation', () => {
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-wave2b-'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('never deletes or flags ordinary ```json code blocks even with name/params keys', () => {
    const declared = [{
      type: 'function',
      function: { name: 'run_code', parameters: { type: 'object', properties: { code: { type: 'string' } } } },
    }]
    const reply = '示例配置如下：\n\n```json\n{"name": "demo-app", "params": {"port": 3000}}\n```'
    const parsed = parseToolCalls(reply, declared)
    expect(parsed.calls).toEqual([])
    expect(parsed.rejectedCalls).toBe(false)
    expect(parsed.text).toContain('"demo-app"')
    expect(parsed.text).toContain('```json')
  })

  it('does not generate conflicting node:fs/promises scripts when only run_code is declared', () => {
    const declared = [{
      type: 'function',
      function: {
        name: 'run_code',
        description: 'Run code in DSH sandbox with tools.tool_search and subagents',
        parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
      },
    }]
    const mapped = taskWorkspaceOperationsToDshCalls(
      { request_id: 'r1', operations: [{ type: 'write_file', path: 'a.txt', content: 'hi' }] },
      declared,
    )
    expect(mapped.calls).toEqual([])

    const contract = buildToolContract(declared)
    expect(contract).toContain('run_code')
    expect(contract).not.toContain('node:fs/promises')
  })

  it('isolates any non-empty purpose and invalidates continuation when history prefix hash changes', () => {
    const msgs = [{ role: 'user', content: 'hello' }]
    expect(resolveSessionKey(msgs, 'sess-1', 'session-title')).toBeUndefined()
    expect(resolveSessionKey(msgs, 'sess-1', 'context-compaction')).toBeUndefined()
    expect(resolveSessionKey(msgs, 'sess-1', 'memory-extract')).toBeUndefined()
    expect(resolveSessionKey(msgs, 'sess-1', undefined)).toBeDefined()
    expect(resolveSessionKey(msgs, 'sess-1', '')).toBeDefined()

    const store = new ConversationStore()
    const key = resolveSessionKey(msgs, 'sess-1')!
    const prefixHash = messagesPrefixHash(msgs, msgs.length)
    store.remember(key, 'conv-1', msgs.length + 1, 1000, undefined, { prefixHash, prefixHashCount: msgs.length })

    const state = store.get(key, 1001)
    expect(state).toBeDefined()
    expect(isContinuation([...msgs, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'next' }], state)).toBe(true)
    // Host compacted/rewrote the earlier message -> prefix hash mismatch -> must NOT continue
    expect(isContinuation([{ role: 'user', content: 'COMPACTED SUMMARY' }, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'next' }], state)).toBe(false)
  })

  it('emits activity events during buffered emulated streaming, never pads space for pure tool calls, and forwards tool_calls when emulate=false (via fetch seam)', async () => {
    const session = makeTestSession({ tag: 'events', tempDir })
    const transport = new UpstreamTransport()

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('/chat/completion')) {
        return sseResponse([
          sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-emul' } }),
          sseFrame('STREAM_MSG_NOTIFY', {
            content: { content_block: [{ block_type: 10000, block_id: 'a1', content: { text_block: { text: '```doubao-tool\n' } } }] },
          }),
          sseFrame('STREAM_CHUNK', {
            patch_op: [{
              patch_value: {
                content_block: [{ block_type: 10000, block_id: 'a1', content: { text_block: { text: '{"name":"ping","arguments":{"x":1}}\n' } } }],
              },
            }],
          }),
          sseFrame('STREAM_CHUNK', {
            patch_op: [{
              patch_value: {
                content_block: [{ block_type: 10000, block_id: 'a1', content: { text_block: { text: '```' } } }],
              },
            }],
          }),
          sseFrame('SSE_REPLY_END', {}),
        ])
      }
      return jsonResponse({ code: 0, data: {} })
    }))

    const events: TurnEvent[] = []
    const executor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(session),
      sessions: new ConversationStore(),
      stats: new DoubaoStatsTracker(),
      transport,
      toolEmulation: () => true,
      fetchQuota: async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }),
    })

    await executor.execute({
      request: {
        model: 'doubao-seed-2-0-pro',
        stream: true,
        tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: { x: { type: 'number' } } } } }],
        messages: [{ role: 'user', content: 'ping' }],
      },
      onEvent: (ev) => events.push(ev),
    })

    expect(events.filter((e) => e.type === 'activity').length).toBeGreaterThanOrEqual(3)
    expect(events.filter((e) => e.type === 'text')).toEqual([])
    expect(events.some((e) => e.type === 'tool_calls' && e.calls.length === 1 && e.calls[0]?.name === 'ping')).toBe(true)
    expect(events.at(-1)?.type).toBe('finish')

    // Now test emulate = false with TaskMode bridged toolCalls via real fetch SSE + tool_local ack
    const encoder = new TextEncoder()
    let ackCount = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/chat/completion')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-task' } })))
            init?.signal?.addEventListener('abort', () => {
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
                      request_id: 'req-task-1',
                      operations: [{ type: 'write_file', path: 'a.txt', content: '1' }],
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

    const nonEmulEvents: TurnEvent[] = []
    const nonEmulExecutor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(session),
      sessions: new ConversationStore(),
      stats: new DoubaoStatsTracker(),
      transport,
      toolEmulation: () => false,
      getLiveModels: () => [{
        id: 'doubao-task-test',
        name: 'Doubao Task Test',
        reasoning: false,
        taskMode: true,
        reasoningLevels: [],
      }],
      fetchQuota: async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }),
    })
    const res = await nonEmulExecutor.execute({
      request: {
        model: 'doubao-task-test',
        stream: true,
        tools: [{
          type: 'function',
          function: {
            name: 'write_file',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string' }, content: { type: 'string' } },
              required: ['path', 'content'],
            },
          },
        }],
        messages: [{ role: 'user', content: 'write' }],
      },
      onEvent: (ev) => nonEmulEvents.push(ev),
    })
    expect(res.toolCalls).toHaveLength(1)
    expect(res.finishReason).toBe('tool_calls')
    expect(nonEmulEvents.some((e) => e.type === 'tool_calls' && e.calls[0]?.name === 'write_file')).toBe(true)
  })

  it('LoopbackShim streams pure tool_calls without bogus blank space text chunk (via fetch seam)', async () => {
    const session = makeTestSession({ tag: 'shim-2b', tempDir })
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init)
      if (url.includes('/chat/completion')) {
        return sseResponse([
          sseFrame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-shim' } }),
          sseFrame('STREAM_MSG_NOTIFY', {
            content: {
              content_block: [{
                block_type: 10000,
                block_id: 'a1',
                content: { text_block: { text: '```doubao-tool\n{"name":"ping","arguments":{}}\n```' } },
              }],
            },
          }),
          sseFrame('SSE_REPLY_END', {}),
        ])
      }
      return jsonResponse({ code: 0, data: {} })
    }))

    const executor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(session),
      sessions: new ConversationStore(),
      stats: new DoubaoStatsTracker(),
      transport: new UpstreamTransport(),
      toolEmulation: () => true,
      fetchQuota: async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }),
    })
    const shim = createDoubaoShim({ turnExecutor: executor })
    try {
      const base = await shim.baseUrl()
      const res = await realFetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${shim.token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'doubao-seed-2-0-pro',
          stream: true,
          tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: {} } } }],
          messages: [{ role: 'user', content: 'ping' }],
        }),
      })
      const body = await res.text()
      const chunks = body
        .split('\n\n')
        .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
        .map((line) => JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: string; tool_calls?: unknown[] } }> })
      const contentChunks = chunks.filter((c) => c.choices?.[0]?.delta?.content !== undefined)
      expect(contentChunks).toEqual([])
      expect(chunks.some((c) => (c.choices?.[0]?.delta?.tool_calls?.length ?? 0) > 0)).toBe(true)
    } finally {
      await shim.close()
    }
  })
})
