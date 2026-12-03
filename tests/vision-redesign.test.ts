/**
 * Vision redesign regression suite (Ticket #18, Spec §3, ADR-0005).
 *
 * Covers:
 *   1. Extract-before-trim (never JSON.stringify image_url, never silently drop image-bearing history)
 *   2. Image-only turn placeholder injection (「请查看这张图片」)
 *   3. SvgInlineText (image/svg+xml <= 32 KiB decoded into prompt; > 32 KiB rejected with PNG/WebP hint)
 *   4. Remote http(s) URL rejection (anti-SSRF) & unsupported bitmap format rejection
 *   5. STS UploadTicket reuse across 20 images (1 prepare_upload call)
 *   6. Serial www.doubao.com metadata + 3-way concurrent tos-*.snssdk.com putObject only
 *   7. Three separated header builders (no cookie on TOS, no last-event-id/agw-js-conv/cookie on ImageX)
 *   8. Shared AbortController + RiskCircuit (710022004 aborts all in-flight uploads)
 *   9. TOS (epoch, md5) cache hit skips TOS upload but still mints fresh identifier & calls pre_handle
 *  10. 64 MiB LoopbackShim MAX_BODY_BYTES & all 7 REQUEST_IMAGE_BUDGETS fields aligned
 *  11. Upload/moderation failure classified as content_blocked without silently dropping images
 */
import { describe, expect, it } from 'vitest'
import {
  DoubaoUpstreamError,
  IMAGE_ONLY_PLACEHOLDER_TEXT,
  SVG_INLINE_MAX_BYTES,
  extractVisionFromMessages,
  fitPromptToByteBudget,
} from '../src/domain/wire/index.ts'

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`

describe('Vision domain extraction & extract-before-trim (Spec §3)', () => {
  it('extracts InlineImage before fitPromptToByteBudget and strips image_url from text messages', () => {
    const hugeBase64 = 'A'.repeat(400_000) // > 256 KiB if erroneously counted in text budget
    const hugePngUrl = `data:image/png;base64,${hugeBase64}`
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: '请帮我分析这张高分辨率截图里的报错信息' },
          { type: 'image_url', image_url: { url: hugePngUrl } },
        ],
      },
    ]

    const extracted = extractVisionFromMessages(messages)
    expect(extracted.images).toHaveLength(1)
    expect(extracted.images[0]?.mime).toBe('image/png')
    expect(extracted.imageMessageIndices.has(0)).toBe(true)

    // After extraction, normalized messages contain zero image_url blocks and easily fit the 256 KiB text budget.
    const fitted = fitPromptToByteBudget(extracted.messages, '', {
      imageMessageIndices: extracted.imageMessageIndices,
    })
    expect(fitted.dropped).toBe(0)
    expect(fitted.truncated).toBe(false)
    expect(JSON.stringify(fitted.messages)).not.toContain('image_url')
  })

  it('refuses to silently drop history messages that contain images when text exceeds byte budget', () => {
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: '第一轮发了一张 UI 截图' },
          { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
        ],
      },
      { role: 'assistant', content: 'A'.repeat(150_000) },
      { role: 'user', content: 'B'.repeat(150_000) },
    ]

    const extracted = extractVisionFromMessages(messages)
    expect(() =>
      fitPromptToByteBudget(extracted.messages, '', {
        imageMessageIndices: extracted.imageMessageIndices,
      }),
    ).toThrow(DoubaoUpstreamError)

    try {
      fitPromptToByteBudget(extracted.messages, '', {
        imageMessageIndices: extracted.imageMessageIndices,
      })
    } catch (error) {
      expect(error).toBeInstanceOf(DoubaoUpstreamError)
      expect((error as DoubaoUpstreamError).kindHint).toBe('context_overflow')
      expect((error as Error).message).toContain('图片')
    }
  })

  it('decodes image/svg+xml <= 32 KiB as SvgInlineText into the prompt without queuing a bitmap upload', () => {
    const svgXml = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>'
    const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(svgXml, 'utf8').toString('base64')}`

    expect(SVG_INLINE_MAX_BYTES).toBe(32 * 1024)
    const extracted = extractVisionFromMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: '帮我优化这个图标' },
          { type: 'image_url', image_url: { url: svgDataUrl } },
        ],
      },
    ])

    expect(extracted.images).toHaveLength(0)
    expect(extracted.svgTexts).toHaveLength(1)
    expect(extracted.svgTexts[0]?.xml).toBe(svgXml)
    expect(JSON.stringify(extracted.messages)).toContain('<circle cx=\\"12\\" cy=\\"12\\" r=\\"10\\"/>')
  })

  it('rejects image/svg+xml > 32 KiB with an actionable hint to export as PNG/WebP', () => {
    const oversizedSvg = `<svg xmlns="http://www.w3.org/2000/svg">${'x'.repeat(32 * 1024 + 1)}</svg>`
    const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(oversizedSvg, 'utf8').toString('base64')}`

    expect(() =>
      extractVisionFromMessages([
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: svgDataUrl } }],
        },
      ]),
    ).toThrow(/32\s*KiB.*PNG.*WebP/i)
  })

  it('rejects remote http(s) image URLs to prevent SSRF', () => {
    for (const remoteUrl of ['https://example.invalid/cat.png', 'http://127.0.0.1:8080/secret.png']) {
      expect(() =>
        extractVisionFromMessages([
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: remoteUrl } }],
          },
        ]),
      ).toThrow(/http\(s\)|外链|data URL/i)
    }
  })

  it('keeps only the 4 verified bitmap formats (png/jpeg/jpg/webp) and rejects gif/bmp', () => {
    const gifUrl = `data:image/gif;base64,${Buffer.from('GIF89a').toString('base64')}`
    expect(() =>
      extractVisionFromMessages([
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: gifUrl } }],
        },
      ]),
    ).toThrow(/png.*jpeg.*jpg.*webp/i)

    expect(IMAGE_ONLY_PLACEHOLDER_TEXT).toBe('请查看这张图片')
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, vi } from 'vitest'
import {
  AccountSession,
  REQUIRED_COOKIE_NAMES,
} from '../src/infra/account/index.ts'
import {
  TOS_PUT_CONCURRENCY,
  uploadImages,
} from '../src/infra/upload/index.ts'
import { TEST_WEB_FINGERPRINT } from './setup-env.ts'

describe('Infra upload pipeline (src/infra/upload/ — ADR-0005)', () => {
  let tmpDir = ''

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'doubao-vision-upload-'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function makeSession(nowFn: () => number = Date.now): AccountSession {
    return new AccountSession({
      accountId: 'vision-acct',
      credentialsPath: join(tmpDir, 'creds.dat'),
      riskStatePath: join(tmpDir, 'circuit.json'),
      riskCooldownMs: 60_000,
      minIntervalMs: 0,
      jitterMaxMs: 0,
      now: nowFn,
      loadCredentials: () => ({
        ok: true,
        header: 'sessionid=secret-cookie-val; sid_tt=secret-sid',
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

  function jsonRes(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }

  function makeUniquePng(index: number): { bytes: Uint8Array; mime: string } {
    return {
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, index & 0xff, (index >> 8) & 0xff, 1, 2, 3]),
      mime: 'image/png',
    }
  }

  it('reuses STS UploadTicket across 20 images (only 1 prepare_upload call) and enforces 3 separated header sets', async () => {
    const session = makeSession()
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = []
    let applySeq = 0

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      )
      calls.push({ url, method: (init?.method ?? 'GET').toUpperCase(), headers })

      if (url.includes('/alice/resource/prepare_upload')) {
        return jsonRes({
          code: 0,
          data: {
            service_id: 'svc-1',
            upload_auth_token: {
              access_key: 'AK1',
              secret_key: 'SK1',
              session_token: 'ST1',
              expired_time: new Date(Date.now() + 3_600_000).toISOString(),
              current_time: new Date().toISOString(),
            },
          },
        })
      }
      if (url.includes('Action=ApplyImageUpload')) {
        applySeq += 1
        return jsonRes({
          Result: {
            UploadAddress: {
              StoreInfos: [{ StoreUri: `tos/img-${applySeq}.png`, Auth: `auth-${applySeq}` }],
              UploadHosts: ['tos-lf-x.snssdk.com'],
              UploadHeader: null,
              SessionKey: `sk-${applySeq}`,
            },
          },
        })
      }
      if (url.includes('/upload/v1/')) {
        return jsonRes({ code: 2000 })
      }
      if (url.includes('Action=CommitImageUpload')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { SessionKey: string }
        const n = body.SessionKey.replace('sk-', '')
        return jsonRes({
          Result: {
            Results: [{ Uri: `tos/img-${n}.png`, UriStatus: 2000 }],
            PluginResult: [{ ImageUri: `tos/img-${n}.png`, ImageWidth: 100, ImageHeight: 80, ImageFormat: 'png' }],
          },
        })
      }
      if (url.includes('/alice/message/pre_handle_v2_without_conv')) {
        return jsonRes({ code: 0, data: { pre_generate_id: 'pg-1' } })
      }
      throw new Error(`unexpected url: ${url}`)
    }))

    const twentyImages = Array.from({ length: 20 }, (_, i) => makeUniquePng(i + 1))
    const attachments = await uploadImages(twentyImages, {
      session,
      metadataJitterMs: 0,
    })

    expect(attachments).toHaveLength(20)
    // STS ticket reused: 20 images -> exactly 1 prepare_upload!
    expect(calls.filter((c) => c.url.includes('/alice/resource/prepare_upload'))).toHaveLength(1)
    expect(calls.filter((c) => c.url.includes('Action=ApplyImageUpload'))).toHaveLength(20)
    expect(calls.filter((c) => c.url.includes('/upload/v1/'))).toHaveLength(20)
    expect(calls.filter((c) => c.url.includes('Action=CommitImageUpload'))).toHaveLength(20)
    expect(calls.filter((c) => c.url.includes('/alice/message/pre_handle_v2_without_conv'))).toHaveLength(20)

    // Verify 3 separated header builders:
    // 1. API headers carry cookie & WebFingerprint
    const prepareHeaders = calls.find((c) => c.url.includes('/alice/resource/prepare_upload'))!.headers
    expect(prepareHeaders.cookie).toContain('sessionid=secret-cookie-val')
    expect(prepareHeaders['user-agent']).toBe(TEST_WEB_FINGERPRINT.userAgent)
    // 2. ImageX headers carry WebFingerprint UA/Referer/SigV4, NEVER cookie / last-event-id / agw-js-conv
    const applyHeaders = calls.find((c) => c.url.includes('Action=ApplyImageUpload'))!.headers
    expect(applyHeaders['user-agent']).toBe(TEST_WEB_FINGERPRINT.userAgent)
    expect(applyHeaders.cookie).toBeUndefined()
    expect(applyHeaders['last-event-id']).toBeUndefined()
    expect(applyHeaders['agw-js-conv']).toBeUndefined()
    // 3. TOS headers NEVER carry cookie
    for (const putCall of calls.filter((c) => c.url.includes('/upload/v1/'))) {
      expect(putCall.headers.cookie).toBeUndefined()
      expect(putCall.headers.authorization).toBeTruthy()
      expect(putCall.headers['content-crc32']).toMatch(/^[0-9a-f]{8}$/)
    }
  })

  it('keeps www.doubao.com metadata strictly serial while running ONLY tos putObject at concurrency 3', async () => {
    const session = makeSession()
    let activeMeta = 0
    let maxMetaConcurrency = 0
    let activeTosPut = 0
    let maxTosPutConcurrency = 0
    let applySeq = 0

    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const isTosPut = url.includes('tos-lf-x.snssdk.com/upload/v1/')
      if (isTosPut) {
        activeTosPut += 1
        maxTosPutConcurrency = Math.max(maxTosPutConcurrency, activeTosPut)
        await delay(25)
        activeTosPut -= 1
        return jsonRes({ code: 2000 })
      }

      activeMeta += 1
      maxMetaConcurrency = Math.max(maxMetaConcurrency, activeMeta)
      await delay(5)
      activeMeta -= 1

      if (url.includes('/alice/resource/prepare_upload')) {
        return jsonRes({
          code: 0,
          data: {
            service_id: 'svc-1',
            upload_auth_token: {
              access_key: 'AK1',
              secret_key: 'SK1',
              session_token: 'ST1',
              expired_time: new Date(Date.now() + 3_600_000).toISOString(),
            },
          },
        })
      }
      if (url.includes('Action=ApplyImageUpload')) {
        applySeq += 1
        return jsonRes({
          Result: {
            UploadAddress: {
              StoreInfos: [{ StoreUri: `tos/p-${applySeq}.png`, Auth: `auth-${applySeq}` }],
              UploadHosts: ['tos-lf-x.snssdk.com'],
              UploadHeader: null,
              SessionKey: `sk-${applySeq}`,
            },
          },
        })
      }
      if (url.includes('Action=CommitImageUpload')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { SessionKey: string }
        const n = body.SessionKey.replace('sk-', '')
        return jsonRes({
          Result: {
            Results: [{ Uri: `tos/p-${n}.png`, UriStatus: 2000 }],
            PluginResult: [{ ImageUri: `tos/p-${n}.png`, ImageWidth: 10, ImageHeight: 10, ImageFormat: 'png' }],
          },
        })
      }
      if (url.includes('/alice/message/pre_handle_v2_without_conv')) {
        return jsonRes({ code: 0 })
      }
      throw new Error(`unexpected url: ${url}`)
    }))

    expect(TOS_PUT_CONCURRENCY).toBe(3)
    const sixImages = Array.from({ length: 6 }, (_, i) => makeUniquePng(i + 100))
    const attachments = await uploadImages(sixImages, {
      session,
      metadataJitterMs: 0,
    })

    expect(attachments).toHaveLength(6)
    expect(maxMetaConcurrency).toBe(1)
    expect(maxTosPutConcurrency).toBe(3)
  })

  it('aborts all in-flight concurrent uploads and opens RiskCircuit immediately on 710022004', async () => {
    const session = makeSession()
    const abortedSignals: AbortSignal[] = []
    let applySeq = 0
    let putCount = 0

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/alice/resource/prepare_upload')) {
        return jsonRes({
          code: 0,
          data: {
            service_id: 'svc-1',
            upload_auth_token: {
              access_key: 'AK1',
              secret_key: 'SK1',
              session_token: 'ST1',
              expired_time: new Date(Date.now() + 3_600_000).toISOString(),
            },
          },
        })
      }
      if (url.includes('Action=ApplyImageUpload')) {
        applySeq += 1
        return jsonRes({
          Result: {
            UploadAddress: {
              StoreInfos: [{ StoreUri: `tos/r-${applySeq}.png`, Auth: `auth-${applySeq}` }],
              UploadHosts: ['tos-lf-x.snssdk.com'],
              UploadHeader: null,
              SessionKey: `sk-${applySeq}`,
            },
          },
        })
      }
      if (url.includes('/upload/v1/')) {
        putCount += 1
        if (putCount === 1) {
          // First putObject triggers 710022004 risk control!
          return jsonRes({ code: 710022004, msg: 'risk slider required' }, 200)
        }
        // Other concurrent putObjects hang until aborted by the shared AbortController
        const signal = init?.signal
        if (signal) abortedSignals.push(signal)
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          }, { once: true })
        })
      }
      throw new Error(`unexpected url: ${url}`)
    }))

    const fourImages = Array.from({ length: 4 }, (_, i) => makeUniquePng(i + 200))
    await expect(
      uploadImages(fourImages, { session, metadataJitterMs: 0 }),
    ).rejects.toMatchObject({ code: 710022004, rateLimited: true })

    expect(session.isRiskCircuitOpen()).toBe(true)
    expect(abortedSignals.length).toBeGreaterThanOrEqual(1)
    for (const sig of abortedSignals) {
      expect(sig.aborted).toBe(true)
    }
  })

  it('skips TOS upload on (epoch, md5) cache hit but mints a fresh identifier and re-runs pre_handle', async () => {
    const session = makeSession()
    const calls: string[] = []
    const preHandleIdentifiers: string[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)
      if (url.includes('/alice/resource/prepare_upload')) {
        return jsonRes({
          code: 0,
          data: {
            service_id: 'svc-1',
            upload_auth_token: {
              access_key: 'AK1',
              secret_key: 'SK1',
              session_token: 'ST1',
              expired_time: new Date(Date.now() + 3_600_000).toISOString(),
            },
          },
        })
      }
      if (url.includes('Action=ApplyImageUpload')) {
        return jsonRes({
          Result: {
            UploadAddress: {
              StoreInfos: [{ StoreUri: 'tos/cached.png', Auth: 'auth-c' }],
              UploadHosts: ['tos-lf-x.snssdk.com'],
              UploadHeader: null,
              SessionKey: 'sk-c',
            },
          },
        })
      }
      if (url.includes('/upload/v1/')) {
        return jsonRes({ code: 2000 })
      }
      if (url.includes('Action=CommitImageUpload')) {
        return jsonRes({
          Result: {
            Results: [{ Uri: 'tos/cached.png', UriStatus: 2000 }],
            PluginResult: [{ ImageUri: 'tos/cached.png', ImageWidth: 64, ImageHeight: 64, ImageFormat: 'png' }],
          },
        })
      }
      if (url.includes('/alice/message/pre_handle_v2_without_conv')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { uplink_entity: { identifier: string } }
        preHandleIdentifiers.push(body.uplink_entity.identifier)
        return jsonRes({ code: 0 })
      }
      throw new Error(`unexpected url: ${url}`)
    }))

    const img = makeUniquePng(77)
    // Turn 1: cache miss -> full upload
    const [att1] = await uploadImages([img], { session, metadataJitterMs: 0 })
    expect(att1?.uri).toBe('tos/cached.png')
    expect(calls.filter((u) => u.includes('Action=ApplyImageUpload'))).toHaveLength(1)
    expect(calls.filter((u) => u.includes('/upload/v1/'))).toHaveLength(1)
    expect(calls.filter((u) => u.includes('Action=CommitImageUpload'))).toHaveLength(1)
    expect(calls.filter((u) => u.includes('/alice/message/pre_handle_v2_without_conv'))).toHaveLength(1)

    // Turn 2: same image -> TOS cache hit -> 0 Apply/putObject/Commit, but fresh identifier + pre_handle!
    const [att2] = await uploadImages([img], { session, metadataJitterMs: 0 })
    expect(att2?.uri).toBe('tos/cached.png')
    expect(att2?.identifier).not.toBe(att1?.identifier)
    expect(calls.filter((u) => u.includes('Action=ApplyImageUpload'))).toHaveLength(1)
    expect(calls.filter((u) => u.includes('/upload/v1/'))).toHaveLength(1)
    expect(calls.filter((u) => u.includes('Action=CommitImageUpload'))).toHaveLength(1)
    expect(calls.filter((u) => u.includes('/alice/message/pre_handle_v2_without_conv'))).toHaveLength(2)
    expect(preHandleIdentifiers).toHaveLength(2)
    expect(preHandleIdentifiers[0]).not.toBe(preHandleIdentifiers[1])
  })
})

import { ConversationStore } from '../src/domain/session/index.ts'
import { DoubaoStatsTracker } from '../src/domain/stats/index.ts'
import { SingleAccountSessionProvider } from '../src/infra/account/index.ts'
import { UpstreamTransport } from '../src/infra/upstream/index.ts'
import { TurnExecutor } from '../src/app/turn/index.ts'
import { MAX_BODY_BYTES } from '../src/app/shim/index.ts'
import { REQUEST_IMAGE_BUDGETS } from '../src/app/adapter/index.ts'

describe('TurnExecutor vision integration, 64 MiB shim cap & 7 REQUEST_IMAGE_BUDGETS (Spec §3)', () => {
  let tmpDir = ''

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'doubao-vision-turn-'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function makeSession(): AccountSession {
    return new AccountSession({
      accountId: 'vision-turn-acct',
      credentialsPath: join(tmpDir, 'creds.dat'),
      riskStatePath: join(tmpDir, 'circuit.json'),
      riskCooldownMs: 60_000,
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

  it('allows image-only turns with zero text by injecting 「请查看这张图片」', async () => {
    const session = makeSession()
    const chatBodies: Array<Record<string, any>> = []

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/alice/resource/prepare_upload')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            service_id: 'svc-1',
            upload_auth_token: {
              access_key: 'AK',
              secret_key: 'SK',
              session_token: 'ST',
              expired_time: new Date(Date.now() + 3_600_000).toISOString(),
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('Action=ApplyImageUpload')) {
        return new Response(JSON.stringify({
          Result: {
            UploadAddress: {
              StoreInfos: [{ StoreUri: 'tos/only.png', Auth: 'auth-1' }],
              UploadHosts: ['tos-lf-x.snssdk.com'],
              UploadHeader: null,
              SessionKey: 'sk-only',
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/upload/v1/')) {
        return new Response(JSON.stringify({ code: 2000 }), { status: 200 })
      }
      if (url.includes('Action=CommitImageUpload')) {
        return new Response(JSON.stringify({
          Result: {
            Results: [{ Uri: 'tos/only.png', UriStatus: 2000 }],
            PluginResult: [{ ImageUri: 'tos/only.png', ImageWidth: 1, ImageHeight: 1, ImageFormat: 'png' }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/alice/message/pre_handle_v2_without_conv')) {
        return new Response(JSON.stringify({ code: 0 }), { status: 200 })
      }
      if (url.includes('/chat/completion')) {
        chatBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(
          frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-only' } })
          + frame('STREAM_CHUNK', { content: { content_block: [{ block_type: 10000, content: { text_block: { text: '收到图片' } } }] } })
          + frame('SSE_REPLY_END', {}),
          { status: 200 },
        )
      }
      throw new Error(`unexpected url: ${url}`)
    }))

    const executor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(session),
      sessions: new ConversationStore(),
      stats: new DoubaoStatsTracker(),
      transport: new UpstreamTransport(),
      fetchQuota: async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }),
    })

    const result = await executor.execute({
      request: {
        stream: false,
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } }],
          },
        ],
      },
    })

    expect(result.content).toBe('收到图片')
    expect(chatBodies).toHaveLength(1)
    const blocks = chatBodies[0]?.messages?.[0]?.content_block as Array<Record<string, any>>
    expect(blocks.map((b) => b.block_type)).toEqual([10000, 10052])
    expect(blocks[0]?.content?.text_block?.text).toBe('请查看这张图片')
  })

  it('classifies upload moderation refusal as content_blocked without silently dropping images', async () => {
    const session = makeSession()

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/alice/resource/prepare_upload')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            service_id: 'svc-1',
            upload_auth_token: {
              access_key: 'AK',
              secret_key: 'SK',
              session_token: 'ST',
              expired_time: new Date(Date.now() + 3_600_000).toISOString(),
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('Action=ApplyImageUpload')) {
        return new Response(JSON.stringify({
          Result: {
            UploadAddress: {
              StoreInfos: [{ StoreUri: 'tos/bad.png', Auth: 'auth-bad' }],
              UploadHosts: ['tos-lf-x.snssdk.com'],
              UploadHeader: null,
              SessionKey: 'sk-bad',
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/upload/v1/')) {
        return new Response(JSON.stringify({ code: 2000 }), { status: 200 })
      }
      if (url.includes('Action=CommitImageUpload')) {
        return new Response(
          JSON.stringify({ ResponseMetadata: { Error: { Code: 'RiskRejected', Message: '图片涉嫌违规，未通过审核' } } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`unexpected url: ${url}`)
    }))

    const executor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(session),
      sessions: new ConversationStore(),
      stats: new DoubaoStatsTracker(),
      transport: new UpstreamTransport(),
      fetchQuota: async () => ({ exhausted: false, windows: [], fetchedAt: Date.now() }),
    })

    await expect(executor.execute({
      request: {
        stream: false,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '分析这张图' },
              { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } },
            ],
          },
        ],
      },
    })).rejects.toMatchObject({ kindHint: 'content_blocked' })
  })

  it('aligns LoopbackShim MAX_BODY_BYTES (64 MiB) and all 7 REQUEST_IMAGE_BUDGETS fields', () => {
    expect(MAX_BODY_BYTES).toBe(64 * 1024 * 1024)
    expect(REQUEST_IMAGE_BUDGETS).toEqual({
      maxRequestImages: 20,
      requestImageBudgetCount: 20,
      imageOffloadCountQuantum: 20,
      requestImageMaxBytes: 10 * 1024 * 1024,
      maxImageBytes: 10 * 1024 * 1024,
      maxRequestImageBytes: 42 * 1024 * 1024,
      requestImagePixelBudget: 16_777_216,
    })
  })
})
