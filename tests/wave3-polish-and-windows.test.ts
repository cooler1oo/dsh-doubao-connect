import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DOUBAO_IMAGE_MODEL_ID,
  DOUBAO_MODELS,
  doubaoCatalogEntries,
  mergeDiscoveredModels,
} from '../src/domain/catalog/index.ts'
import { extractVisionFromMessages } from '../src/domain/wire/index.ts'
import {
  AccountSession,
  DpapiBlobRejectedError,
  parseDpapiStdout,
  terminateBrowser,
  waitForChatTarget,
  type DoubaoCredentials,
  type WebFingerprint,
} from '../src/infra/account/index.ts'
import { createModelDiscovery, DOUBAO_IMAGE_MODEL_NAME } from '../src/infra/discovery/index.ts'
import { uploadImages } from '../src/infra/upload/index.ts'
import { isCliMainEntry } from '../src/app/cli/index.ts'

const FP: WebFingerprint = {
  userAgent: 'Mozilla/5.0 Chrome/135.0.0.0',
  referer: 'https://www.doubao.com/chat/',
  secChUa: '"Google Chrome";v="135"',
  query: { aid: '497858', device_id: 'dev-1' },
}

const CREDS: DoubaoCredentials = {
  ok: true,
  header: 'sessionid=s1; sessionid_ss=s2; sid_tt=s3; uid_tt=u1',
  pairs: new Map([
    ['sessionid', 's1'],
    ['sessionid_ss', 's2'],
    ['sid_tt', 's3'],
    ['uid_tt', 'u1'],
  ]),
}

function stubUploadFlowWithPreHandle(preHandleBody: unknown): void {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = String(input)
    if (url.includes('prepare_upload')) {
      return new Response(JSON.stringify({
        code: 0,
        data: {
          service_id: 'svc',
          upload_auth_token: { access_key: 'ak', secret_key: 'sk', session_token: 'st', expired_time: Date.now() + 600_000 },
        },
      }), { status: 200 })
    }
    if (url.includes('ApplyImageUpload')) {
      return new Response(JSON.stringify({
        Result: {
          UploadAddress: {
            StoreInfos: [{ StoreUri: 'tos-uri-1', Auth: 'auth-1' }],
            UploadHosts: ['tos-cn.snssdk.com'],
            SessionKey: 'sk-1',
          },
        },
      }), { status: 200 })
    }
    if (url.includes('tos-cn.snssdk.com')) {
      return new Response(JSON.stringify({ code: 2000 }), { status: 200 })
    }
    if (url.includes('CommitImageUpload')) {
      return new Response(JSON.stringify({
        Result: {
          Results: [{ Uri: 'tos-uri-1', UriStatus: 2000 }],
          PluginResult: [{ ImageUri: 'tos-uri-1', ImageWidth: 100, ImageHeight: 100, ImageFormat: 'png', ImageSize: 4 }],
        },
      }), { status: 200 })
    }
    return new Response(JSON.stringify(preHandleBody), { status: 200 })
  }))
}

describe('Wave 3 (#35): ModelRegistry narrowing, vision limits/moderation & Windows details', () => {
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-wave3-'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('inlines image-gen model name with reasoning: false and suppresses false isNew on first install and empty selection', () => {
    expect(DOUBAO_IMAGE_MODEL_NAME).toContain('Seedream')

    const staticImg = DOUBAO_MODELS.find((m) => m.id === DOUBAO_IMAGE_MODEL_ID)
    expect(staticImg?.reasoning).toBe(false)

    const merged = mergeDiscoveredModels([{ key: '999', name: '豆包 3.0 预览', taskOnly: false }])!
    expect(merged.find((m) => m.id === DOUBAO_IMAGE_MODEL_ID)?.reasoning).toBe(false)

    // First install (savedEnabledIds === undefined): no model is falsely marked isNew
    const firstInstall = doubaoCatalogEntries(merged, undefined)
    expect(firstInstall.every((e) => e.isNew === false)).toBe(true)

    // Existing user with saved EnabledModels: genuinely new online model IS marked isNew
    const existingUser = doubaoCatalogEntries(merged, ['0', '5'])
    expect(existingUser.find((e) => e.id === '999')?.isNew).toBe(true)
    expect(existingUser.find((e) => e.id === '5')?.isNew).toBe(false)

    // User explicitly deselected all ([]): known static models stay isNew: false, unknown online model isNew: true
    const deselectedAll = doubaoCatalogEntries(merged, [])
    expect(deselectedAll.find((e) => e.id === '5')?.isNew).toBe(false)
    expect(deselectedAll.find((e) => e.id === '0')?.isNew).toBe(false)
    expect(deselectedAll.find((e) => e.id === '999')?.isNew).toBe(true)

    // Narrow 4-method surface on ModelDiscoveryService
    const discovery = createModelDiscovery({ listProfileDirs: () => [] })
    expect(typeof discovery.list).toBe('function')
    expect(typeof discovery.refresh).toBe('function')
    expect(typeof discovery.resolveRequest).toBe('function')
    expect(typeof discovery.catalogEntries).toBe('function')
  })

  it('rejects >20 images, >10 MiB single image, or >42 MiB total with zero network calls', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const smallPng = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    const twentyOne = Array.from({ length: 21 }, (_, i) => ({
      bytes: smallPng,
      mime: 'image/png',
      name: `img-${i}.png`,
    }))
    await expect(uploadImages(twentyOne)).rejects.toThrow(/20/)
    expect(fetchMock).not.toHaveBeenCalled()

    const over10MiB = Buffer.alloc(10 * 1024 * 1024 + 1, 1)
    await expect(uploadImages([{ bytes: over10MiB, mime: 'image/png', name: 'big.png' }])).rejects.toThrow(/10/)
    expect(fetchMock).not.toHaveBeenCalled()

    const fiveOf9MiB = Array.from({ length: 5 }, (_, i) => ({
      bytes: Buffer.alloc(9 * 1024 * 1024, i + 1),
      mime: 'image/png',
      name: `chunk-${i}.png`,
    }))
    await expect(uploadImages(fiveOf9MiB)).rejects.toThrow(/42/)
    expect(fetchMock).not.toHaveBeenCalled()

    // Also caught in pure domain extractVisionFromMessages before network
    const dataUrl = `data:image/png;base64,${smallPng.toString('base64')}`
    expect(() =>
      extractVisionFromMessages([
        {
          role: 'user',
          content: Array.from({ length: 21 }, () => ({ type: 'image_url', image_url: { url: dataUrl } })),
        },
      ]),
    ).toThrow(/20/)
  })

  it('rejects numeric review_state >= 2 as content_blocked without opening RiskCircuit', async () => {
    const session = new AccountSession({
      accountId: 'acc-mod-num',
      loadCredentials: () => CREDS,
      loadFingerprint: () => FP,
      riskStatePath: join(tempDir, 'risk-wave3-mod-num.json'),
    })
    stubUploadFlowWithPreHandle({
      code: 0,
      data: { uplink_entity: { review_state: 2 } },
    })

    await expect(
      uploadImages([{ bytes: Buffer.from([1, 2, 3, 4]), mime: 'image/png', name: 'x.png' }], {
        session,
        metadataJitterMs: 0,
      }),
    ).rejects.toMatchObject({ kindHint: 'content_blocked' })

    expect(session.isRiskCircuitOpen()).toBe(false)
  })

  it('rejects stringified review_state ("2") from agw-js-conv: str as content_blocked without opening RiskCircuit', async () => {
    const session = new AccountSession({
      accountId: 'acc-mod-str',
      loadCredentials: () => CREDS,
      loadFingerprint: () => FP,
      riskStatePath: join(tempDir, 'risk-wave3-mod-str.json'),
    })
    stubUploadFlowWithPreHandle({
      code: 0,
      data: { uplink_entity: { review_state: '2' } },
    })

    await expect(
      uploadImages([{ bytes: Buffer.from([1, 2, 3, 4]), mime: 'image/png', name: 'x.png' }], {
        session,
        metadataJitterMs: 0,
      }),
    ).rejects.toMatchObject({ kindHint: 'content_blocked' })

    expect(session.isRiskCircuitOpen()).toBe(false)
  })

  it('strictly validates DPAPI exit code === 0 and DSH_DPAPI_OK: prefix', () => {
    const validB64 = Buffer.from('secret').toString('base64')
    expect(parseDpapiStdout({ status: 0, stdout: `DSH_DPAPI_OK:${validB64}\n`, stderr: '' }).toString('utf8')).toBe('secret')

    // Non-zero exit code with base64 stdout must throw
    expect(() => parseDpapiStdout({ status: 1, stdout: `DSH_DPAPI_OK:${validB64}\n`, stderr: 'boom' })).toThrow()

    // Missing DSH_DPAPI_OK: prefix must throw even with exit code 0
    expect(() => parseDpapiStdout({ status: 0, stdout: `${validB64}\n`, stderr: '' })).toThrow()

    // DPAPI_CALL_FAILED throws DpapiBlobRejectedError
    expect(() => parseDpapiStdout({ status: 3, stdout: 'DPAPI_CALL_FAILED\n', stderr: '' })).toThrow(DpapiBlobRejectedError)
  })

  it('aborts waitForChatTarget immediately when browser child exits early, hides taskkill window via boundary seam, and resolves real CLI symlinks', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED') }))
    const started = Date.now()
    const ws = await waitForChatTarget(1, Date.now() + 20_000, () => true)
    expect(ws).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(2_000)

    // Behavioral verification of terminateBrowser via boundary double (Windows taskkill with windowsHide: true)
    const spawnSyncMock = vi.fn()
    const killMock = vi.fn()
    terminateBrowser(
      { pid: 43210, kill: killMock },
      { platform: 'win32', spawnSyncFn: spawnSyncMock as never },
    )
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)
    expect(spawnSyncMock).toHaveBeenCalledWith(
      expect.stringMatching(/\\System32\\taskkill\.exe$/i),
      ['/PID', '43210', '/T', '/F'],
      expect.objectContaining({ stdio: 'ignore', windowsHide: true, timeout: expect.any(Number) }),
    )
    expect(killMock).not.toHaveBeenCalled()

    // Non-Windows falls back directly to child.kill() without invoking taskkill
    spawnSyncMock.mockClear()
    terminateBrowser(
      { pid: 43210, kill: killMock },
      { platform: 'linux', spawnSyncFn: spawnSyncMock as never },
    )
    expect(spawnSyncMock).not.toHaveBeenCalled()
    expect(killMock).toHaveBeenCalledTimes(1)

    // Real filesystem symlink verification for isCliMainEntry
    const targetFile = join(tempDir, 'cli-doctor.js')
    const otherFile = join(tempDir, 'other.js')
    const symlinkPath = join(tempDir, 'dsh-doubao-connect-doctor')
    writeFileSync(targetFile, '// target\n')
    writeFileSync(otherFile, '// other\n')
    symlinkSync(targetFile, symlinkPath)

    expect(isCliMainEntry(pathToFileURL(targetFile).href, symlinkPath)).toBe(true)
    expect(isCliMainEntry(pathToFileURL(targetFile).href, targetFile)).toBe(true)
    expect(isCliMainEntry(pathToFileURL(targetFile).href, otherFile)).toBe(false)
    expect(isCliMainEntry(pathToFileURL(targetFile).href, undefined)).toBe(false)
  })
})
