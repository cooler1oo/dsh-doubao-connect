/**
 * The request body, pinned against a CDP-captured client request and
 * ADR-0006 (`B-mode3` for task models without the `Local_PC` runtime shell).
 *
 * These assertions are deliberately literal. They are transcribed from the
 * captured request, not derived from the constants: a test that recomputes the
 * expected value from the same constant it is checking cannot fail.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { buildChatBody, buildHeaders, buildQueryUrl } from '../src/infra/upstream/index.ts'
import { assembleReplyText } from '../src/domain/wire/index.ts'
import { DOUBAO_MODELS, doubaoCatalogEntries, findReasoningLevel, levelIdOf } from '../src/domain/catalog/index.ts'

/** A body for the default chat turn. */
function body(overrides: Record<string, unknown> = {}) {
  return buildChatBody('hello', overrides) as Record<string, any>
}

afterEach(() => {
  delete process.env.DSH_DOUBAO_CONNECT_MODE_ID
  delete process.env.DSH_DOUBAO_CONNECT_DEEP_THINK
})

describe('browser QR-session fingerprint overrides', () => {
  it('uses one browser identity across query and headers', () => {
    const profile = {
      userAgent: 'Mozilla/5.0 Chrome/157.0.0.0 Safari/537.36',
      referer: 'https://www.doubao.com/chat/',
      secChUa: '"Not-A.Brand";v="99", "Google Chrome";v="157", "Chromium";v="157"',
      query: {
        aid: '497858', real_aid: '497858',
        pc_version: '3.46.7', doubao_pc_version: '3.46.7',
        device_id: 'browser-device', tea_uuid: 'browser-tea', web_id: 'browser-tea',
        fp: 'verify_browser', device_platform: 'web', web_platform: 'browser',
        doubao_device_platform: 'web',
      },
    }
    const headers = buildHeaders({ header: 'sessionid=test' } as any, {}, profile)
    expect(headers['User-Agent']).toBe(profile.userAgent)
    expect(headers.Referer).toBe(profile.referer)
    expect(headers['sec-ch-ua']).toBe(profile.secChUa)
    const url = new URL(buildQueryUrl('https://www.doubao.com/chat/completion', undefined, profile))
    for (const [key, value] of Object.entries(profile.query)) {
      expect(url.searchParams.get(key)).toBe(value)
    }
    // Desktop-only fields must not leak into the browser identity.
    expect(url.searchParams.has('runtime_version')).toBe(false)
    expect(url.searchParams.has('chromium_version')).toBe(false)
    expect(url.searchParams.has('channel')).toBe(false)
    expect(url.searchParams.has('client_platform')).toBe(false)
  })
})

describe('chat mode is what the desktop client actually sends', () => {
  it('sends agent_mode 2 — NOT 1 (the 710010702 regression)', () => {
    const b = body()
    expect(b.option.agent_mode).toBe(2)
    expect(b.ext.agent_mode).toBe('2')
    expect(b.option.aggregate_params.agent_mode).toBe('2')
  })

  it('leaves need_deep_think at 0 and keeps the level in reasoning_effort', () => {
    const b = body()
    expect(b.option.need_deep_think).toBe(0)
    expect(b.ext.use_deep_think).toBe('0')
    // Default level is 高 → 5, carried by reasoning_effort, mirrored three ways.
    expect(b.option.model_config.reasoning_effort).toBe(5)
    expect(b.option.aggregate_params.reasoning_effort).toBe('5')
    expect(b.option.conversation_init_ext.reasoning_effort).toBe('5')
  })

  it('declares model + mode + effort in conversation_init_ext', () => {
    const b = body({ modelKey: '3' })
    expect(b.option.conversation_init_ext).toEqual({
      model_item_key: '3',
      reasoning_effort: '5',
      mode_id: '1',
    })
    expect(b.option.aggregate_params.mode_id).toBe('1')
  })

  it('carries the client default general_task_param as OBJECT + STRING pair', () => {
    const b = body()
    expect(b.option.general_task_param).toEqual({ server_do_compare: true })
    expect(b.ext.general_task_param).toBe(JSON.stringify({ server_do_compare: true }))
  })

  it('does not send the invented compatibility markers from the guessing phase', () => {
    const b = body()
    for (const key of ['general_agent', 'cot_switch', 'bot_source', 'llm_intention', 'chat_ability']) {
      expect(b.ext).not.toHaveProperty(key)
    }
  })

  it('leaves model_extra_params empty, as the client does', () => {
    expect(body().option.model_config.model_extra_params).toEqual({})
  })

  it('reports the client permissions the app echoes', () => {
    expect(body().client_meta.local_permissions).toHaveLength(3)
  })

  it('starts a new conversation every turn', () => {
    expect(body().option.need_create_conversation).toBe(true)
    expect(body().option.conversation_init_option).toEqual({ need_ack_conversation: true })
  })
})

describe('task models use B-mode3 protocol without Local_PC shell (ADR-0006)', () => {
  for (const modelKey of ['5', 'seed-lite-7b', '9'] as const) {
    it(`sends B-mode3 fields and omits all Local_PC runtime fields for model "${modelKey}"`, () => {
      const b = body({ modelKey })
      expect(b.option.conversation_init_ext.mode_id).toBe('3')
      expect(b.option.aggregate_params.mode_id).toBe('3')
      expect(b.option.conversation_init_ext.model_item_key).toBe(modelKey)
      expect(b.option.model_config.model_item_key).toBe(modelKey)
      expect(b.option.aggregate_params.model_item_key).toBe(modelKey)
      expect(b.option.conversation_mode).toBe(2)
      expect(b.option.aggregate_params.conversation_mode).toBe('2')
      expect(b.option.need_deep_think).toBe(10001)
      expect(b.ext.use_deep_think).toBe('10001')
      expect(b.option.model_config.model_extra_params).toEqual(
        modelKey === 'seed-lite-7b'
          ? { input_token_limit: '256k', reasoning_effort: 'high' }
          : { input_token_limit: '256k' },
      )
      // Must NOT enter Local_PC agent_mode 1 or send Local_PC runtime_type/sandbox/agent_task_param.
      expect(b.option.agent_mode).toBe(2)
      expect(b.ext.agent_mode).toBe('2')
      expect(b.option.aggregate_params.agent_mode).toBe('2')
      expect(b.option.general_task_param).toEqual({ server_do_compare: true })
      expect(b.ext.general_task_param).toBe(JSON.stringify({ server_do_compare: true }))

      const raw = JSON.stringify(b)
      expect(raw).not.toContain('runtime_type')
      expect(raw).not.toContain('enable_sandbox')
      expect(raw).not.toContain('agent_task_param')
      expect(raw).not.toContain('sandbox_auth_type')
      expect(raw).not.toContain('local_device_id')
      expect(raw).not.toContain('local_app_id')
      expect(raw).not.toContain('client_option')
    })
  }

  it('keeps agent_mode 2 and plain general_task_param even when taskMode: true is passed explicitly', () => {
    const b = body({ modelKey: 'person-kimi-k3-261111', taskMode: true })
    expect(b.option.agent_mode).toBe(2)
    expect(b.ext.agent_mode).toBe('2')
    expect(b.option.conversation_init_ext.mode_id).toBe('3')
    expect(b.option.conversation_mode).toBe(2)
    expect(b.option.aggregate_params.conversation_mode).toBe('2')
    expect(b.option.need_deep_think).toBe(10001)
    expect(b.option.model_config.model_extra_params).toEqual({ input_token_limit: '256k' })
    expect(b.option.general_task_param).toEqual({ server_do_compare: true })
    expect(b.ext.general_task_param).toBe(JSON.stringify({ server_do_compare: true }))
  })

  it('omits conversation_mode on continuation turns while preserving B-mode3 parameters', () => {
    const b = body({ modelKey: '5', continueConversation: true, conversationId: 'conv-1' })
    expect(b.option.conversation_mode).toBeUndefined()
    expect(b.option.aggregate_params.conversation_mode).toBe('')
    expect(b.option.conversation_init_ext.mode_id).toBe('3')
    expect(b.option.agent_mode).toBe(2)
    expect(b.option.need_deep_think).toBe(10001)
    expect(b.option.model_config.model_extra_params).toEqual({ input_token_limit: '256k' })
  })
})

describe('a reply is notify opening + chunk deltas, never only one of them', () => {
  it('keeps the first character, which lives in the notification', () => {
    expect(assembleReplyText('1', '+1等于2。')).toBe('1+1等于2。')
  })

  it('handles a reply that is entirely in the notification', () => {
    expect(assembleReplyText('你好', '')).toBe('你好')
  })

  it('handles a reply with no notification text at all', () => {
    expect(assembleReplyText('', '好的')).toBe('好的')
  })

  it('does not duplicate a cumulative chunk stream', () => {
    expect(assembleReplyText('你好', '你好世界')).toBe('你好世界')
  })

  it('is empty when nothing arrived', () => {
    expect(assembleReplyText('', '')).toBe('')
  })
})

describe('thinking levels', () => {
  it('carries the two rungs the client menu declares beyond 高', () => {
    expect(findReasoningLevel('xhigh').level).toBe(6)
    expect(findReasoningLevel('max').level).toBe(7)
    expect(levelIdOf(6)).toBe('xhigh')
    expect(levelIdOf(7)).toBe('max')
    expect(levelIdOf(9)).toBe('9')
  })

  it('reports a per-model ladder instead of the catalog-wide one', () => {
    const [glm] = doubaoCatalogEntries([
      {
        id: 'person-glm-5-3-261111',
        name: 'GLM 5.3',
        reasoning: true,
        reasoningOptions: [{ level: 3, name: '低' }, { level: 5, name: '高' }, { level: 7, name: '最高' }],
      },
    ])
    expect(glm?.reasoningLevels.map((level) => level.level)).toEqual([3, 5, 7])
    expect(glm?.reasoningLevels.map((level) => level.name)).toEqual(['低', '高', '最高'])
    expect(glm?.reasoningLevels.at(-1)?.verified).toBe(false)
  })

  it('keeps a rate tag verbatim and exposes it on the catalog entry', () => {
    const [pro] = doubaoCatalogEntries([
      { id: '5', name: '豆包 2.1 Pro', reasoning: true, rate: { text: '0.65x', kind: 'ratio' } },
    ])
    expect(pro?.rate).toEqual({ text: '0.65x', kind: 'ratio' })
  })
})

describe('the advertised catalog is only what actually works', () => {
  it('offers the 对话-mode models, the 工作任务-mode models (2.1 Lite / 2.1 Pro / 自动), and the image-generation alias', () => {
    expect(DOUBAO_MODELS.map((m) => m.id)).toEqual(['0', '3', 'seed-lite-7b', '5', '9', 'image-gen'])
  })

  it('does not advertise the retiring Turbo model', () => {
    const ids = DOUBAO_MODELS.map((m) => m.id)
    expect(ids).not.toContain('4')
  })
})
