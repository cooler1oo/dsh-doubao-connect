/**
 * 思考档位映射与端到端往返回归测试：
 *   adapter (toPiModel) -> shim (requestOptions) -> upstream (buildChatBody)
 *
 * 重点覆盖 Defect #1：「中」档 ('mid' / 'medium') 与 自动 的裸数字序号 '8'
 * 必须原样到达上游 reasoning_effort，绝不静默退回「高」档 (5)。
 */
import { describe, expect, it } from 'vitest'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import { toPiModel } from '../src/app/adapter/index.ts'
import { DOUBAO_PROVIDER, findReasoningLevel, type DoubaoModelInfo } from '../src/domain/catalog/index.ts'
import { requestOptions } from '../src/app/shim/index.ts'
import { buildChatBody } from '../src/infra/upstream/index.ts'

/** 三档：mimo-v2-6-flash 的菜单只发布 低(3) / 中(4) / 高(5)。 */
const MIMO: DoubaoModelInfo = {
  id: 'mimo-v2-6-flash',
  name: 'MiMo V2.6 Flash',
  reasoning: true,
  reasoningOptions: [{ level: 3, name: '低' }, { level: 4, name: '中' }, { level: 5, name: '高' }],
}

/** 五档：deepseek-v4-1-flash 发布 低(3) / 中(4) / 高(5) / 极高(6) / 最高(7)。 */
const V4_FLASH: DoubaoModelInfo = {
  id: 'person-deepseek-v4-1-flash-261017',
  name: 'DeepSeek V4.1 Flash',
  reasoning: true,
  reasoningOptions: [
    { level: 3, name: '低' }, { level: 4, name: '中' }, { level: 5, name: '高' },
    { level: 6, name: '极高' }, { level: 7, name: '最高' },
  ],
}

/** 自动：菜单发布 低(3) / 中(8) / 高(5)，中档为裸数字序号 8。 */
const AUTO_MODEL: DoubaoModelInfo = {
  id: '9',
  name: '自动',
  badge: '工作任务',
  reasoning: true,
  taskMode: true,
  reasoningOptions: [{ level: 3, name: '低' }, { level: 8, name: '中' }, { level: 5, name: '高' }],
}

/** 2.1 Lite：工作任务模型，额外在 model_extra_params 中携带字符串 reasoning_effort。 */
const LITE_MODEL: DoubaoModelInfo = {
  id: 'seed-lite-7b',
  name: '豆包 2.1 Lite',
  badge: '工作任务',
  reasoning: true,
  taskMode: true,
  reasoningOptions: [{ level: 3, name: '低' }, { level: 4, name: '中' }, { level: 5, name: '高' }],
}

const descriptorOf = (info: DoubaoModelInfo) => toPiModel(info, 'http://127.0.0.1:1/v1', DOUBAO_PROVIDER)

function wireReasoningEffort(model: string, reasoningEffort: string | null | undefined): number {
  const opts = requestOptions({ model, reasoning_effort: reasoningEffort })
  const body = buildChatBody('ping', opts) as {
    option?: {
      model_config?: { reasoning_effort?: number }
      aggregate_params?: { reasoning_effort?: number }
    }
  }
  const fromConfig = body.option?.model_config?.reasoning_effort
  const fromAggregate = body.option?.aggregate_params?.reasoning_effort
  expect(String(fromConfig)).toBe(String(fromAggregate))
  return fromConfig as number
}

describe('thinking level mapping', () => {
  it('a three level model offers three options and a five level model offers five', () => {
    expect(getSupportedThinkingLevels(descriptorOf(MIMO))).toEqual(['low', 'medium', 'high'])
    expect(getSupportedThinkingLevels(descriptorOf(V4_FLASH)))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('a level upstream never declared is unsupported instead of being clamped to the last one', () => {
    expect(descriptorOf(MIMO).thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: 'low',
      medium: 'mid',
      high: 'high',
      xhigh: null,
      max: null,
    })
  })

  it('each option sends the ordinal the catalog gave and no ordinal repeats', () => {
    for (const [info, expected] of [
      [MIMO, [3, 4, 5]],
      [V4_FLASH, [3, 4, 5, 6, 7]],
      [AUTO_MODEL, [3, 8, 5]],
    ] as const) {
      const map = descriptorOf(info).thinkingLevelMap ?? {}
      const ordinals = getSupportedThinkingLevels(descriptorOf(info))
        .map((level) => findReasoningLevel(map[level] ?? undefined).level)
      expect(ordinals).toEqual(expected)
      expect(new Set(ordinals).size).toBe(ordinals.length)
    }
  })
})

describe('end-to-end reasoning level round-trip (adapter -> shim -> upstream)', () => {
  it('preserves mid and medium as ordinal 4 instead of falling back to high (5)', () => {
    const map = descriptorOf(MIMO).thinkingLevelMap ?? {}
    expect(map.medium).toBe('mid')
    expect(wireReasoningEffort(MIMO.id, map.medium)).toBe(4)
    expect(wireReasoningEffort(MIMO.id, 'medium')).toBe(4)
    expect(wireReasoningEffort(MIMO.id, 'mid')).toBe(4)
  })

  it('preserves bare numeric ordinal "8" for 自动 medium instead of falling back to high (5)', () => {
    const map = descriptorOf(AUTO_MODEL).thinkingLevelMap ?? {}
    expect(map.medium).toBe('8')
    expect(requestOptions({ model: AUTO_MODEL.id, reasoning_effort: map.medium }).reasoningLevel).toBe('8')
    expect(wireReasoningEffort(AUTO_MODEL.id, map.medium)).toBe(8)
    expect(wireReasoningEffort(AUTO_MODEL.id, '8')).toBe(8)
  })

  it('round-trips every supported rung of 3-level, 5-level, and 自动 models through requestOptions -> buildChatBody', () => {
    for (const [info, expected] of [
      [MIMO, [3, 4, 5]],
      [V4_FLASH, [3, 4, 5, 6, 7]],
      [AUTO_MODEL, [3, 8, 5]],
    ] as const) {
      const descriptor = descriptorOf(info)
      const map = descriptor.thinkingLevelMap ?? {}
      const wireOrdinals = getSupportedThinkingLevels(descriptor)
        .map((level) => wireReasoningEffort(info.id, map[level]))
      expect(wireOrdinals).toEqual(expected)
    }
  })

  it('maps OpenAI aliases (minimal -> 3, medium -> 4) and off -> deepThink false', () => {
    expect(wireReasoningEffort('3', 'minimal')).toBe(3)
    expect(wireReasoningEffort('3', 'medium')).toBe(4)

    const offOpts = requestOptions({ model: '3', reasoning_effort: 'off' })
    expect(offOpts.deepThink).toBe(false)
    expect(offOpts.reasoningLevel).toBeUndefined()
    const body = buildChatBody('ping', offOpts) as { option?: { need_deep_think?: number } }
    expect(body.option?.need_deep_think).toBe(0)
  })

  it('preserves mid in seed-lite-7b model_extra_params.reasoning_effort', () => {
    const map = descriptorOf(LITE_MODEL).thinkingLevelMap ?? {}
    const opts = requestOptions({ model: LITE_MODEL.id, reasoning_effort: map.medium })
    const body = buildChatBody('ping', opts) as {
      option?: {
        model_config?: {
          reasoning_effort?: number
          model_extra_params?: { reasoning_effort?: string }
        }
      }
    }
    expect(body.option?.model_config?.reasoning_effort).toBe(4)
    expect(body.option?.model_config?.model_extra_params?.reasoning_effort).toBe('mid')
  })
})
