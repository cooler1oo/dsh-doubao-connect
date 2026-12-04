/**
 * One DSH session, one Doubao conversation.
 *
 * The Harness resends the whole transcript every turn, so this plugin used to
 * guess "same chat?" from the first user message — and a session whose opening
 * turn was rewritten (compaction, an edited first prompt, the标题 provider in
 * between) split into several Doubao conversations. The host stamps every
 * request with a session id, and the adapter forwards it as a private header;
 * the shim prefers that id and only falls back to the old hash when it is
 * absent.
 *
 * These tests pin the observable half of that contract: which turn continues
 * which, that the id never leaks into a log or an upstream body, and that a
 * rejected continuation still recovers inside the same turn.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTestSessionProvider } from './helpers/test-session.ts'
import { createDoubaoAdapter } from '../src/app/adapter/index.ts'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/infra/account/index.ts'
import { DOUBAO_PROVIDER } from '../src/domain/catalog/index.ts'
import { createDoubaoShim, type DoubaoShim } from '../src/app/shim/index.ts'

const realFetch = globalThis.fetch

const credentials: DoubaoCredentials = {
  ok: true,
  header: REQUIRED_COOKIE_NAMES.map((name) => `${name}=test`).join('; '),
  pairs: new Map(REQUIRED_COOKIE_NAMES.map((name) => [name, 'test'])),
}

function frame(event: string, data: unknown): string {
  return `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

let shims: DoubaoShim[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const shim of shims.splice(0)) await shim.close()
})

/** Capture every upstream chat body, answering with the given conversation id. */
function stubUpstream(
  reply: (call: number) => Response,
): Array<Record<string, any>> {
  const bodies: Array<Record<string, any>> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
      if (url.startsWith('http://127.0.0.1:')) {
        return realFetch(input as RequestInfo | URL, init)
      }
      if (url.includes('/quota/summary/')) {
        return new Response(
          JSON.stringify({ data: { window_limit_section: { usage_exhausted: false } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/chat/completion')) {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, any>)
        return reply(bodies.length)
      }
      throw new Error(`unexpected fetch in test: ${url}`)
    }),
  )
  return bodies
}

function answer(conversationId: string, text = '好的'): Response {
  return sseResponse([
    frame('SSE_ACK', { ack_client_meta: { conversation_id: conversationId } }),
    frame('STREAM_CHUNK', {
      block_type: 10000,
      block_id: 'ans-1',
      parent_id: '',
      content: { text_block: { text } },
    }),
    frame('SSE_REPLY_END', { end_type: 1 }),
  ])
}

async function post(
  shim: DoubaoShim,
  base: string,
  body: unknown,
  sessionId?: string,
): Promise<Response> {
  const response = await realFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${shim.token()}`,
      'content-type': 'application/json',
      ...(sessionId === undefined ? {} : { 'x-dsh-doubao-session': sessionId }),
    },
    body: JSON.stringify(body),
  })
  expect(response.status).toBe(200)
  return response
}

const turn = (...messages: Array<{ role: string; content: string }>) => ({
  model: '0',
  stream: true,
  messages,
})

describe('a title-generation request is isolated from the main conversation', () => {
  it('runs standalone and is not remembered, so the next real turn still continues its own thread', async () => {
    const bodies = stubUpstream((call) => answer(`conv-${call}`))
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)
    await shim.baseUrl()
    const { adapter } = createDoubaoAdapter({ shim })

    const drive = async (
      messages: Array<{ role: string; content: Array<{ type: 'text'; text: string }> }>,
      purpose?: string,
    ) => {
      for await (const _chunk of adapter.stream({
        provider: DOUBAO_PROVIDER,
        model: '3',
        sessionId: 'host-title-session',
        ...(purpose === undefined ? {} : { purpose }),
        messages,
      } as any)) { /* drain */ }
    }

    const first = [{ role: 'user', content: [{ type: 'text', text: '第一轮问题' }] }]
    await drive(first)
    // The host generates a title between the user's two turns, on the SAME session.
    await drive(
      [{ role: 'user', content: [{ type: 'text', text: 'Create a concise title for an AI coding-assistant session…' }] }],
      'session-title',
    )
    await drive([
      ...first,
      { role: 'user', content: [{ type: 'text', text: '第二轮问题' }] },
      { role: 'user', content: [{ type: 'text', text: '继续追问' }] },
    ])

    // Standalone: the title turn must not continue conv-1…
    expect(bodies[1]?.client_meta?.conversation_id).toBe('')
    // …and must not become the thread the next turn continues.
    expect(bodies[2]?.client_meta?.conversation_id).toBe('conv-1')
    expect(shim.stats().sessions).toHaveLength(1)
  })
})

describe('the adapter forwards the host session id to the shim', () => {
  it('keeps one conversation for a session whose transcript was rewritten', async () => {
    const bodies = stubUpstream((call) => answer(`conv-adapter-${call}`))
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)
    await shim.baseUrl()
    const { adapter } = createDoubaoAdapter({ shim })

    const drive = async (messages: Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> }>) => {
      for await (const _chunk of adapter.stream({
        provider: DOUBAO_PROVIDER,
        model: '3',
        sessionId: 'host-adapter-session',
        messages,
      } as any)) { /* drain */ }
    }

    await drive([{ role: 'user', content: [{ type: 'text', text: '最初的开口' }] }])
    // Longer than the remembered turn, so the shim may continue — and a
    // different opening, so only the forwarded session id can match it.
    await drive([
      { role: 'user', content: [{ type: 'text', text: '被改写过的开口' }] },
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
      { role: 'user', content: [{ type: 'text', text: '再继续' }] },
    ])

    expect(bodies[1]?.client_meta?.conversation_id).toBe('')
  })
})

describe('a host session id decides the Doubao conversation', () => {
  it('continues the same conversation even when the transcript opening changed', async () => {
    const bodies = stubUpstream((call) => answer(`conv-${call}`))
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)
    const base = await shim.baseUrl()

    await post(shim, base, turn({ role: 'user', content: '第一版开头' }), 'host-session-1')
    // Second turn: same host session, but the opening turn was rewritten and the
    // transcript is longer. The old hash would open a brand-new conversation.
    await post(shim, base, turn(
      { role: 'user', content: '压缩后的开头' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '继续' },
    ), 'host-session-1')

    expect(bodies[1]?.client_meta?.conversation_id).toBe('')
    expect(shim.stats().totals.continuations).toBe(0)
    // One key, so one session entry — not two.
    expect(shim.stats().sessions).toHaveLength(1)
  })

  it('keeps two host sessions apart even with an identical opening', async () => {
    const bodies = stubUpstream((call) => answer(`conv-${call}`))
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)
    const base = await shim.baseUrl()

    const opening = { role: 'user', content: '同一句话开头' }
    await post(shim, base, turn(opening), 'host-a')
    await post(shim, base, turn(opening), 'host-b')
    await post(shim, base, turn(opening, { role: 'assistant', content: '好的' }, { role: 'user', content: 'a 的追问' }), 'host-a')

    // host-b starts fresh: it must not inherit host-a's thread.
    expect(bodies[1]?.client_meta?.conversation_id).toBe('')
    // …while host-a's own next turn still continues conv-1.
    expect(bodies[2]?.client_meta?.conversation_id).toBe('conv-1')
    expect(shim.stats().sessions).toHaveLength(2)
  })

  it('changes nothing when the host sent no session id', async () => {
    const bodies = stubUpstream((call) => answer(`conv-${call}`))
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)
    const base = await shim.baseUrl()

    await post(shim, base, turn({ role: 'user', content: '旧行为：开头 A' }))
    await post(shim, base, turn(
      { role: 'user', content: '旧行为：开头 B' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '继续' },
    ))
    // Different opening under the old hash = different conversation, exactly as before.
    expect(bodies[1]?.client_meta?.conversation_id).toBe('')

    await post(shim, base, turn(
      { role: 'user', content: '旧行为：开头 B' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '继续' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '再继续' },
    ))
    // Same opening and a longer transcript still continues, as before.
    expect(bodies[2]?.client_meta?.conversation_id).toBe('conv-2')
  })

  it('never writes the session id to a log or an upstream body', async () => {
    const bodies = stubUpstream(() => answer('conv-1'))
    const logged: string[] = []
    for (const stream of [process.stdout, process.stderr] as const) {
      const original = stream.write.bind(stream)
      vi.spyOn(stream, 'write').mockImplementation(((chunk: any, ...rest: any[]) => {
        logged.push(String(chunk))
        return original(chunk, ...rest)
      }) as any)
    }
    process.env.DSH_DOUBAO_CONNECT_DEBUG_PLAN = '1'
    try {
      const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
      shims.push(shim)
      const base = await shim.baseUrl()
      const secret = 'host-session-do-not-log-9f3a'
      await post(shim, base, turn({ role: 'user', content: '你好' }), secret)
      await post(shim, base, turn(
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '好的' },
        { role: 'user', content: '再问一句' },
      ), secret)

      expect(logged.join('')).not.toContain(secret)
      expect(JSON.stringify(bodies)).not.toContain(secret)
    } finally {
      delete process.env.DSH_DOUBAO_CONNECT_DEBUG_PLAN
    }
  })

  it('recovers a rejected continuation as a new conversation under the same key', async () => {
    const bodies = stubUpstream((call) => {
      // Turn 2 reuses conv-1, which the server says is gone.
      if (call === 2) {
        return sseResponse([
          frame('STREAM_ERROR', { error_code: 710020202, error_msg: 'common invalid param' }),
        ])
      }
      return answer(`conv-${call}`)
    })
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)
    const base = await shim.baseUrl()

    await post(shim, base, turn({ role: 'user', content: '开头' }), 'host-recover')
    const second = await post(shim, base, turn(
      { role: 'user', content: '开头' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '追问' },
    ), 'host-recover')
    const text = await second.text()
    expect(text).not.toContain('710020202')

    // Call 2 was the rejected continuation, call 3 the same-turn retry.
    expect(bodies[1]?.client_meta?.conversation_id).toBe('conv-1')
    expect(bodies[2]?.client_meta?.conversation_id).toBe('')

    // The retry's id is remembered under the SAME host key: the next turn
    // continues conv-3 instead of starting over.
    await post(shim, base, turn(
      { role: 'user', content: '开头' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '追问' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '再追问' },
    ), 'host-recover')
    expect(bodies[3]?.client_meta?.conversation_id).toBe('conv-3')
    expect(shim.stats().sessions).toHaveLength(1)
  })
})
