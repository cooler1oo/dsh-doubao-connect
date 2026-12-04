import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { Context, ProviderStreams } from '@earendil-works/pi-ai'
import { generationOf, piAiRuntimeFor } from '../src/app/adapter/index.ts'
import {
  adaptLegacyPiAiContext,
  createDoubaoAdapter,
  foldModernContext,
  withLegacyContext,
} from '../src/app/adapter/index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const packageJson = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as Record<string, any>

// 这些是静态断言，验证 pi-ai 的依赖配置和上下文桥接函数。
// 真正的接缝 B（真实宿主首轮对话）属于 HITL，由用户按 docs/acceptance-checklist.md 完成，
// 本文件不声称已验证。
describe('pi-ai 兼容配置与上下文桥接', () => {
  it('依赖锁到宿主实际加载的 pi-ai 版本 + DSH rc.5，peer 声明覆盖 1.x', () => {
    // 宿主 dsh 0.2.2-rc.5 自带 1.7.0，而 pi-ai 是 external（运行时加载宿主那份）。
    // 锁 1.3.0 会让「本地测试通过」与「线上能跑」脱节。
    expect(packageJson.overrides?.['@earendil-works/pi-ai']).toBe('1.7.0')
    expect(packageJson.overrides?.['@deepseek-ai/dsh-llm-pi-ai']).toBe('0.2.2-rc.5')
    expect(packageJson.devDependencies?.['@earendil-works/pi-ai']).toContain('1.7.0')
    expect(packageJson.peerDependencies?.['@earendil-works/pi-ai']).toContain('>=1.0.0-0 <2.0.0')
    expect(packageJson.peerDependenciesMeta?.['@earendil-works/pi-ai']?.optional).not.toBe(true)
  })

  it('代际判定：1.x 一律 modern，解析失败默认 modern', () => {
    expect(generationOf('1.3.0')).toBe('modern')
    expect(generationOf('1.7.0')).toBe('modern')
    expect(generationOf('0.87.1')).toBe('modern')
    expect(generationOf('0.85.1')).toBe('legacy')
    expect(generationOf(undefined)).toBe('modern')
    expect(piAiRuntimeFor(undefined)).toMatchObject({ generation: 'modern', resolvedLocally: false })
  })

  it('modern 桥接把 systemPrompt/tools 折进首条消息且幂等', () => {
    const raw = {
      systemPrompt: '你是豆包助手',
      tools: [{ name: 'lookup' }],
      messages: [{ role: 'user', content: '你好' }],
    } as unknown as Context
    const folded = foldModernContext(raw)
    expect(folded.messages[0]).toMatchObject({
      role: 'system',
      content: '你是豆包助手',
      toolsAdded: [{ name: 'lookup' }],
    })
    expect('systemPrompt' in folded).toBe(false)
    expect('tools' in folded).toBe(false)
    expect(foldModernContext(folded)).toEqual(folded)
  })

  it('legacy 桥接把 normalized 系统消息拆回顶层且幂等', () => {
    const normalized = {
      messages: [
        { role: 'system', content: '你是豆包助手', toolsAdded: [{ name: 'lookup' }] },
        { role: 'user', content: '你好' },
      ],
    } as unknown as Context
    const flat = adaptLegacyPiAiContext(normalized)
    expect(flat.systemPrompt).toBe('你是豆包助手')
    expect(flat.tools).toEqual([{ name: 'lookup' }])
    expect(flat.messages.every((m) => m.role !== 'system')).toBe(true)
    expect(adaptLegacyPiAiContext(flat)).toEqual(flat)
  })

  it('withLegacyContext 两个入口都喂给 API 已归一化的 context', () => {
    const seen: Array<Record<string, unknown>> = []
    const fakeApi = {
      marker: 'kept',
      stream: (_model: unknown, context: unknown) => {
        seen.push(context as Record<string, unknown>)
        return 'stream'
      },
      streamSimple: (_model: unknown, context: unknown) => {
        seen.push(context as Record<string, unknown>)
        return 'simple'
      },
    } as unknown as ProviderStreams
    const wrapped = withLegacyContext(fakeApi, 'modern')
    const raw = {
      systemPrompt: '你是豆包助手',
      tools: [{ name: 'lookup' }],
      messages: [{ role: 'user', content: '你好' }],
    } as unknown as Context
    wrapped.stream({ id: 'm' } as never, raw as never, {})
    wrapped.streamSimple({ id: 'm' } as never, raw as never, {})
    expect(seen).toHaveLength(2)
    for (const context of seen) {
      expect('systemPrompt' in context).toBe(false)
      expect((context.messages as Array<{ role: string }>)[0]?.role).toBe('system')
    }
    expect((wrapped as unknown as { marker: string }).marker).toBe('kept')
  })

  it('createDoubaoAdapter 透传 resolveAttachments 与 resolveImageAccess 给 PiAiAdapter', () => {
    const fakeAttachments = { marker: 'durable-attachments' }
    const fakeShim = {
      baseUrlSync: () => 'http://127.0.0.1:43210',
      baseUrl: async () => 'http://127.0.0.1:43210',
      token: () => 'tok',
      close: async () => {},
    } as never
    const { adapter } = createDoubaoAdapter({
      shim: fakeShim,
      resolveAttachments: () => fakeAttachments as never,
      resolveProcessPath: (p) => `/proc/${p}`,
    })
    const cfg = (adapter as unknown as {
      config?: {
        resolveAttachments?: () => unknown
        resolveImageAccess?: unknown
      }
    }).config
    expect(cfg?.resolveAttachments?.()).toBe(fakeAttachments)
    expect(typeof cfg?.resolveImageAccess).toBe('function')
  })
})
