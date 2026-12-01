/**
 * 思考档位映射：模型声明几档就给几个选项。
 *
 * 断言在 pi-ai 的模型描述符上（宿主选择器正是读它算出的档位表），不测 UI。
 * 三档 mimo 与五档 deepseek-v4-1-flash 的档位取自真实目录（docs/design-decisions.md D4）。
 */
import { describe, expect, it } from 'vitest'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import { toPiModel } from '../src/doubao-adapter.ts'
import { DOUBAO_PROVIDER, findReasoningLevel, type DoubaoModelInfo } from '../src/doubao-catalog.ts'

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

const descriptorOf = (info: DoubaoModelInfo) => toPiModel(info, 'http://127.0.0.1:1/v1', DOUBAO_PROVIDER)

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
    ] as const) {
      const map = descriptorOf(info).thinkingLevelMap ?? {}
      // findReasoningLevel 是真正上网线的解析器：map 值还原出的序号必须与目录一致。
      const ordinals = getSupportedThinkingLevels(descriptorOf(info))
        .map((level) => findReasoningLevel(map[level] ?? undefined).level)
      expect(ordinals).toEqual(expected)
      expect(new Set(ordinals).size).toBe(ordinals.length)
    }
  })
})
