/**
 * Rework Batch 4 (#42): Windows hardening & local image download safety boundaries.
 *
 * Covers:
 *   - CDP client System32 absolute paths for `reg.exe` and `taskkill.exe` + bounded `taskkill` timeout
 *   - Local image download (`imageMarkdownLocal`) HTTPS enforcement, timeout, size cap,
 *     Content-Type extension mapping, and collision-resistant random suffix
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  TASKKILL_TIMEOUT_MS,
  findBrowser,
  resolveSystem32Binary,
  terminateBrowser,
} from '../src/infra/account/index.ts'
import {
  LOCAL_IMAGE_MAX_BYTES,
  LOCAL_IMAGE_TIMEOUT_MS,
  imageMarkdownLocal,
} from '../src/app/turn/image-local.ts'

const cdpSource = readFileSync(new URL('../src/infra/account/cdp-client.ts', import.meta.url), 'utf8')

describe('CDP client System32 hardening (#42)', () => {
  it('resolves System32 binaries from SystemRoot, windir, or default C:\\Windows', () => {
    expect(resolveSystem32Binary('reg.exe', {})).toBe('C:\\Windows\\System32\\reg.exe')
    expect(resolveSystem32Binary('taskkill.exe', { SystemRoot: 'D:\\WinOS' })).toBe(
      'D:\\WinOS\\System32\\taskkill.exe',
    )
    expect(resolveSystem32Binary('reg.exe', { windir: 'E:\\Windows' })).toBe(
      'E:\\Windows\\System32\\reg.exe',
    )
  })

  it('invokes System32 reg.exe (never bare reg) in registry browser lookup', () => {
    const chromePath = 'D:\\Custom\\chrome.exe'
    const spawnSyncMock = vi.fn(() => ({
      status: 0,
      stdout: `    (Default)    REG_SZ    "${chromePath}"\r\n`,
      stderr: '',
    }))
    const found = findBrowser({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      existsFn: (p) => p === chromePath,
      spawnSyncFn: spawnSyncMock as never,
    })
    expect(found).toBe(chromePath)
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)
    expect(spawnSyncMock).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\reg.exe',
      expect.arrayContaining(['query']),
      expect.objectContaining({ encoding: 'utf8', timeout: 1500, windowsHide: true }),
    )
  })

  it('invokes System32 taskkill.exe (never bare taskkill) with bounded timeout', () => {
    expect(TASKKILL_TIMEOUT_MS).toBeGreaterThan(0)
    expect(TASKKILL_TIMEOUT_MS).toBeLessThanOrEqual(10_000)

    const spawnSyncMock = vi.fn()
    const killMock = vi.fn()
    terminateBrowser(
      { pid: 9876, kill: killMock },
      {
        platform: 'win32',
        env: { SystemRoot: 'D:\\Windows' },
        spawnSyncFn: spawnSyncMock as never,
      },
    )
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)
    expect(spawnSyncMock).toHaveBeenCalledWith(
      'D:\\Windows\\System32\\taskkill.exe',
      ['/PID', '9876', '/T', '/F'],
      expect.objectContaining({
        stdio: 'ignore',
        windowsHide: true,
        timeout: TASKKILL_TIMEOUT_MS,
      }),
    )
    expect(killMock).not.toHaveBeenCalled()
  })

  it('contains zero bare reg or taskkill spawnSync invocations in cdp-client.ts', () => {
    expect(cdpSource).not.toMatch(/spawnSync\(\s*'reg'/)
    expect(cdpSource).not.toMatch(/run\(\s*'taskkill'/)
  })
})

describe('local image download safety boundaries (#42)', () => {
  let outDir = ''

  beforeEach(() => {
    outDir = mkdtempSync(join(tmpdir(), 'dsh-img-local-'))
  })

  afterEach(() => {
    rmSync(outDir, { recursive: true, force: true })
  })

  it('blocks https-to-http redirect downgrade, cancels body, and falls back without writing', async () => {
    const cancelSpy = vi.fn(async () => {})
    const fakeStream = {
      cancel: cancelSpy,
      getReader: () => {
        throw new Error('should not read downgraded response body')
      },
    }
    const downgradedRes = new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    })
    Object.defineProperty(downgradedRes, 'url', {
      value: 'http://insecure.example.com/downgraded.png',
    })
    Object.defineProperty(downgradedRes, 'body', {
      value: fakeStream,
    })

    const fetchSpy = vi.fn(async () => downgradedRes)
    const md = await imageMarkdownLocal(
      [{ url: 'https://cdn.example.com/redirect.png' }],
      { dir: outDir, fetchFn: fetchSpy as never },
    )
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(md).toBe('![豆包生图 1](https://cdn.example.com/redirect.png)')
    expect(readdirSync(outDir)).toEqual([])
  })

  it('rejects non-https URLs without issuing any fetch call', async () => {
    const fetchSpy = vi.fn()
    const md = await imageMarkdownLocal(
      [
        { url: 'http://cdn.example.com/a.png' },
        { url: 'file:///etc/passwd' },
        { url: 'not-a-valid-url' },
      ],
      { dir: outDir, fetchFn: fetchSpy as never },
    )
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(md).toContain('http://cdn.example.com/a.png')
    expect(readdirSync(outDir)).toEqual([])
  })

  it('enforces bounded request timeout via AbortSignal and falls back on abort', async () => {
    expect(LOCAL_IMAGE_TIMEOUT_MS).toBeGreaterThan(0)
    expect(LOCAL_IMAGE_TIMEOUT_MS).toBeLessThanOrEqual(30_000)

    let receivedSignal: AbortSignal | undefined
    const slowFetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      receivedSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'))
        })
      })
    })
    const md = await imageMarkdownLocal(
      [{ url: 'https://cdn.example.com/slow.png' }],
      { dir: outDir, fetchFn: slowFetch as never, timeoutMs: 25 },
    )
    expect(receivedSignal).toBeDefined()
    expect(receivedSignal?.aborted).toBe(true)
    expect(md).toBe('![豆包生图 1](https://cdn.example.com/slow.png)')
    expect(readdirSync(outDir)).toEqual([])
  })

  it('enforces response size limit via Content-Length and streaming body cap', async () => {
    expect(LOCAL_IMAGE_MAX_BYTES).toBeGreaterThan(0)

    // 1. Oversized Content-Length rejected before buffering
    const headerOversizeFetch = vi.fn(async () =>
      new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'content-length': '9999',
        },
      }),
    )
    const md1 = await imageMarkdownLocal(
      [{ url: 'https://cdn.example.com/big-header.png' }],
      { dir: outDir, fetchFn: headerOversizeFetch as never, maxBytes: 128 },
    )
    expect(md1).toBe('![豆包生图 1](https://cdn.example.com/big-header.png)')
    expect(readdirSync(outDir)).toEqual([])

    // 2. Streaming body without Content-Length exceeding maxBytes rejected without writing
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(80))
        controller.enqueue(new Uint8Array(80))
        controller.close()
      },
    })
    const streamOversizeFetch = vi.fn(async () =>
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    )
    const md2 = await imageMarkdownLocal(
      [{ url: 'https://cdn.example.com/big-stream.png' }],
      { dir: outDir, fetchFn: streamOversizeFetch as never, maxBytes: 128 },
    )
    expect(md2).toBe('![豆包生图 1](https://cdn.example.com/big-stream.png)')
    expect(readdirSync(outDir)).toEqual([])
  })

  it('maps extension strictly from Content-Type (ignoring URL suffix) and rejects non-image types', async () => {
    const fetchMock = vi
      .fn()
      // URL pretends .exe, Content-Type is image/webp -> saved as .webp
      .mockResolvedValueOnce(
        new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
          status: 200,
          headers: { 'content-type': 'image/webp; charset=binary' },
        }),
      )
      // Disallowed text/html -> rejected, fallback to URL
      .mockResolvedValueOnce(
        new Response('<html>oops</html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      )
      // Disallowed image/svg+xml -> rejected, fallback to URL
      .mockResolvedValueOnce(
        new Response('<svg></svg>', {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        }),
      )

    const md = await imageMarkdownLocal(
      [
        { url: 'https://cdn.example.com/payload.exe' },
        { url: 'https://cdn.example.com/error.png' },
        { url: 'https://cdn.example.com/vector.svg' },
      ],
      { dir: outDir, fetchFn: fetchMock as never },
    )
    const files = readdirSync(outDir)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/\.webp$/)
    expect(md).toContain(files[0]!)
    expect(md).toContain('![豆包生图 2](https://cdn.example.com/error.png)')
    expect(md).toContain('![豆包生图 3](https://cdn.example.com/vector.svg)')
  })

  it('appends a random suffix so two downloads in the same second never collide', async () => {
    const fixedNow = () => new Date('2026-12-04T06:00:00.000Z')
    const fetchMock = vi.fn(async () =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    )

    const md1 = await imageMarkdownLocal([{ url: 'https://cdn.example.com/1.png' }], {
      dir: outDir,
      fetchFn: fetchMock as never,
      now: fixedNow,
    })
    const md2 = await imageMarkdownLocal([{ url: 'https://cdn.example.com/2.png' }], {
      dir: outDir,
      fetchFn: fetchMock as never,
      now: fixedNow,
    })

    const files = readdirSync(outDir)
    expect(files).toHaveLength(2)
    expect(files[0]).not.toBe(files[1])
    expect(md1).not.toBe(md2)
  })
})
