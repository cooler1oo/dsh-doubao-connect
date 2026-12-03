import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AccountSession,
  SingleAccountSessionProvider,
  FingerprintMissingError,
  RiskCircuitBlockedError,
  TurnSlotReentrancyError,
  TosMetadataCache,
  buildApiHeaders,
  buildImageXHeaders,
  buildTosHeaders,
  buildApiQueryUrl,
  parseSidGuardExpiry,
  resolveSystemPowershellPath,
  browserLogin,
  openOfficialChat,
  type AccountSessionProvider,
  type DoubaoCredentials,
  type WebFingerprint,
} from '../src/infra/account/index.ts'
import { TEST_WEB_FINGERPRINT } from './setup-env.ts'

const SAMPLE_FP: WebFingerprint = {
  userAgent: TEST_WEB_FINGERPRINT.userAgent,
  referer: TEST_WEB_FINGERPRINT.referer,
  secChUa: TEST_WEB_FINGERPRINT.secChUa,
  secChUaMobile: TEST_WEB_FINGERPRINT.secChUaMobile,
  secChUaPlatform: TEST_WEB_FINGERPRINT.secChUaPlatform,
  query: { ...TEST_WEB_FINGERPRINT.query },
}

function makeCreds(cookie = 'sessionid=s1; sessionid_ss=s1; sid_tt=t1; uid_tt=u1'): DoubaoCredentials {
  const pairs = new Map<string, string>()
  for (const part of cookie.split(/;\s*/)) {
    const eq = part.indexOf('=')
    if (eq > 0) pairs.set(part.slice(0, eq), part.slice(eq + 1))
  }
  return { ok: true, header: cookie, pairs }
}

let tempDir = ''

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'dsh-doubao-account-session-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('DPAPI PowerShell path hardening & sid_guard parsing', () => {
  it('resolves System32 absolute PowerShell path and never falls back to bare powershell.exe', () => {
    const expected = join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    expect(
      resolveSystemPowershellPath({ SystemRoot: 'C:\\Windows' }, (p) => p === expected),
    ).toBe(expected)

    expect(() =>
      resolveSystemPowershellPath({ SystemRoot: 'C:\\Windows' }, () => false),
    ).toThrow(/System32.*powershell\.exe/i)
  })

  it('parses sid_guard expiry for both raw and percent-encoded separators', () => {
    const issued = 1_760_000_000
    const ttl = 2_592_000
    const raw = new Map([['sid_guard', `abc|${issued}|${ttl}|Mon, 07 Dec 2026 00:00:00 GMT`]])
    expect(parseSidGuardExpiry(raw)).toBe((issued + ttl) * 1000)

    const encoded = new Map([['sid_guard', `abc%7C${issued}%7C${ttl}%7CMon%2C 07 Dec 2026`]])
    expect(parseSidGuardExpiry(encoded)).toBe((issued + ttl) * 1000)

    expect(parseSidGuardExpiry(new Map())).toBeNull()
    expect(parseSidGuardExpiry(new Map([['sid_guard', 'malformed']]))).toBeNull()
  })
})

describe('Fail-Closed WebFingerprint & three outbound header builders', () => {
  it('throws FingerprintMissingError (code=fingerprint_missing) when fingerprint is absent or malformed', () => {
    expect(() => buildApiHeaders({ fingerprint: undefined, cookieHeader: 'sessionid=x' })).toThrow(FingerprintMissingError)
    try {
      buildApiHeaders({ fingerprint: undefined, cookieHeader: 'sessionid=x' })
    } catch (err) {
      expect(err).toBeInstanceOf(FingerprintMissingError)
      expect((err as FingerprintMissingError).code).toBe('fingerprint_missing')
    }

    expect(() =>
      buildImageXHeaders({
        fingerprint: { userAgent: '', referer: 'https://www.doubao.com/chat/', query: { aid: '497858' } },
        sigV4Headers: { Authorization: 'AWS4-HMAC-SHA256 ...' },
      }),
    ).toThrow(FingerprintMissingError)

    expect(() => buildApiQueryUrl('https://www.doubao.com/chat/completion', undefined)).toThrow(FingerprintMissingError)
  })

  it('buildApiHeaders carries full WebFingerprint, cookie and Doubao API headers', () => {
    const headers = buildApiHeaders({
      fingerprint: SAMPLE_FP,
      cookieHeader: 'sessionid=abc',
      extra: { 'content-type': 'application/json' },
    })
    expect(headers['User-Agent']).toBe(SAMPLE_FP.userAgent)
    expect(headers.Referer).toBe(SAMPLE_FP.referer)
    expect(headers['sec-ch-ua']).toBe(SAMPLE_FP.secChUa)
    expect(headers.cookie).toBe('sessionid=abc')
    expect(headers['agw-js-conv']).toBe('str')
    expect(headers['last-event-id']).toBe('undefined')
    expect(headers['content-type']).toBe('application/json')
  })

  it('buildImageXHeaders carries SigV4 + WebFingerprint UA/Referer/sec-ch-ua* without last-event-id, agw-js-conv or cookie', () => {
    const headers = buildImageXHeaders({
      fingerprint: SAMPLE_FP,
      sigV4Headers: {
        Authorization: 'AWS4-HMAC-SHA256 Credential=test',
        'x-amz-date': '20261203T000000Z',
        'x-amz-security-token': 'tok',
      },
    })
    expect(headers.Authorization).toContain('AWS4-HMAC-SHA256')
    expect(headers['User-Agent']).toBe(SAMPLE_FP.userAgent)
    expect(headers.Referer).toBe(SAMPLE_FP.referer)
    expect(headers['sec-ch-ua']).toBe(SAMPLE_FP.secChUa)
    expect(headers['last-event-id']).toBeUndefined()
    expect(headers['agw-js-conv']).toBeUndefined()
    expect(headers.cookie).toBeUndefined()
    expect(headers.Cookie).toBeUndefined()
  })

  it('buildTosHeaders never includes cookie even if uploadHeader attempts to inject one', () => {
    const headers = buildTosHeaders({
      auth: 'tos-auth-token',
      contentCrc32: '0123abcd',
      contentType: 'image/png',
      uploadHeader: {
        'X-Custom-Tos': '1',
        cookie: 'sessionid=LEAK',
        Cookie: 'sessionid=LEAK2',
      },
    })
    expect(headers.Authorization).toBe('tos-auth-token')
    expect(headers['Content-CRC32']).toBe('0123abcd')
    expect(headers['Content-Type']).toBe('image/png')
    expect(headers['X-Custom-Tos']).toBe('1')
    for (const key of Object.keys(headers)) {
      expect(key.toLowerCase()).not.toBe('cookie')
    }
  })
})

describe('AccountSession three-lane concurrency, epoch guards, STS/TOS cache & risk circuit', () => {
  function createSession(overrides: ConstructorParameters<typeof AccountSession>[0] = {}): AccountSession {
    return new AccountSession({
      accountId: 'primary',
      riskStatePath: join(tempDir, 'risk.json'),
      riskCooldownMs: 60 * 60 * 1000,
      minIntervalMs: 0,
      jitterMaxMs: 0,
      loadCredentials: () => makeCreds(),
      loadFingerprint: () => SAMPLE_FP,
      ...overrides,
    })
  }

  it('Lane A serializes concurrent turns with throttle + jitter, while Lane C control plane does not block Lane A', async () => {
    let fakeNow = 10_000
    const sleeps: number[] = []
    const session = createSession({
      minIntervalMs: 2000,
      jitterMaxMs: 400,
      now: () => fakeNow,
      random: () => 0.5, // deterministic 200ms jitter -> 2200ms total gap
      sleep: async (ms) => {
        sleeps.push(ms)
        fakeNow += ms
      },
    })

    let releaseFirst!: () => void
    const firstEntered = new Promise<void>((resolve) => {
      void session.withTurnSlot(undefined, async (lease) => {
        expect(lease.accountId).toBe('primary')
        expect(lease.epoch).toBe(session.getEpoch())
        resolve()
        await new Promise<void>((done) => { releaseFirst = done })
      })
    })
    await firstEntered

    // Lane C control-plane reads succeed immediately while Lane A is held.
    expect(session.getAccountId()).toBe('primary')
    expect(session.riskCircuitRemainingMs()).toBe(0)
    expect(session.getFingerprint()?.query.aid).toBe('497858')

    // Second Lane A turn queues behind the first and waits 2000 + 200ms.
    let secondStarted = false
    const secondPromise = session.withTurnSlot(undefined, async () => {
      secondStarted = true
      return 'second-ok'
    })
    await Promise.resolve()
    expect(secondStarted).toBe(false)

    releaseFirst()
    await expect(secondPromise).resolves.toBe('second-ok')
    expect(sleeps).toEqual([2200])
  })

  it('rejects reentrant Lane A withTurnSlot calls instead of deadlocking', async () => {
    const session = createSession()
    await expect(
      session.withTurnSlot(undefined, async () => {
        return await session.withTurnSlot(undefined, async () => 'nested')
      }),
    ).rejects.toBeInstanceOf(TurnSlotReentrancyError)
  })

  it('Lane B createTurnAbortSignal aborts immediately when epoch++ or turnSignal aborts', () => {
    const session = createSession()
    const turnAc = new AbortController()
    const laneBSignal = session.createTurnAbortSignal(turnAc.signal)
    expect(laneBSignal.aborted).toBe(false)

    const captured = session.getEpoch()
    session.invalidateEpoch(captured)
    expect(session.getEpoch()).toBe(captured + 1)
    expect(laneBSignal.aborted).toBe(true)

    const turnAc2 = new AbortController()
    const laneBSignal2 = session.createTurnAbortSignal(turnAc2.signal)
    turnAc2.abort(new Error('turn cancelled'))
    expect(laneBSignal2.aborted).toBe(true)
  })

  it('epoch write guards silently ignore stale writes across all mutators', () => {
    const session = createSession()
    const staleEpoch = session.getEpoch()
    session.invalidateEpoch(staleEpoch)
    const currentEpoch = session.getEpoch()

    // Stale writes are ignored
    expect(session.absorbSetCookies(staleEpoch, new Headers({ 'x-ms-token': 'STALE_MS' }))).toBe(false)
    expect(session.openRiskCircuit(staleEpoch, 'stale 710022004')).toBe(false)
    expect(session.putTosCache(staleEpoch, 'md5-1', { uri: 'u1', width: 10, height: 10, format: 'png', size: 100 })).toBe(false)
    expect(session.rememberConversation(staleEpoch, 'k1', 'conv-stale')).toBe(false)

    expect(session.isRiskCircuitOpen()).toBe(false)
    expect(session.getTosCache('md5-1')).toBeUndefined()
    expect(session.getConversation('k1')).toBeUndefined()
    expect(session.buildApiHeaders().cookie).not.toContain('STALE_MS')

    // Current epoch writes succeed
    expect(session.absorbSetCookies(currentEpoch, new Headers({ 'x-ms-token': 'FRESH_MS' }))).toBe(true)
    expect(session.buildApiHeaders().cookie).toContain('msToken=FRESH_MS')
    expect(session.putTosCache(currentEpoch, 'md5-1', { uri: 'u2', width: 20, height: 20, format: 'png', size: 200 })).toBe(true)
    expect(session.getTosCache('md5-1')?.uri).toBe('u2')
    expect(session.rememberConversation(currentEpoch, 'k1', 'conv-fresh')).toBe(true)
    expect(session.getConversation('k1')).toBe('conv-fresh')

    // openRiskCircuit + clearRiskCircuit guard
    expect(session.openRiskCircuit(currentEpoch, '710022004')).toBe(true)
    expect(session.isRiskCircuitOpen()).toBe(true)
    expect(() => session.assertNotInRiskCircuit()).toThrow(RiskCircuitBlockedError)
    expect(session.clearRiskCircuit(staleEpoch)).toBe(false)
    expect(session.isRiskCircuitOpen()).toBe(true)
    expect(session.clearRiskCircuit(currentEpoch)).toBe(true)
    expect(session.isRiskCircuitOpen()).toBe(false)
  })

  it('hot-reloads WebFingerprint and invokes profile reload hook on relogin / invalidateEpoch', () => {
    let fpVersion = 1
    let profileReloads = 0
    const session = createSession({
      loadFingerprint: () => ({
        ...SAMPLE_FP,
        query: { ...SAMPLE_FP.query, device_id: `dev-${fpVersion}` },
      }),
      onReloadProfile: () => { profileReloads += 1 },
    })

    expect(session.getFingerprint()?.query.device_id).toBe('dev-1')
    fpVersion = 2
    const nextEpoch = session.onRelogin(makeCreds('sessionid=s2; sessionid_ss=s2; sid_tt=t2; uid_tt=u2').pairs)
    expect(nextEpoch).toBe(2)
    expect(profileReloads).toBe(1)
    expect(session.getFingerprint()?.query.device_id).toBe('dev-2')
  })

  it('caches STS upload ticket until expiredTimeMs - 60s', () => {
    let now = 1_000_000
    const session = createSession({ now: () => now })
    const epoch = session.getEpoch()
    session.setStsTicket(epoch, {
      serviceId: 'svc',
      accessKey: 'ak',
      secretKey: 'sk',
      sessionToken: 'st',
      expiredTimeMs: now + 120_000,
    })
    expect(session.getStsTicket()?.serviceId).toBe('svc')

    // At expiredTimeMs - 60_000, ticket is expired
    now += 60_000
    expect(session.getStsTicket()).toBeUndefined()
  })

  it('bounds TosMetadataCache to 64 entries (LRU) and 30 minutes TTL', () => {
    let now = 100_000
    const cache = new TosMetadataCache({ now: () => now })
    for (let i = 0; i < 65; i += 1) {
      cache.set(1, `md5-${i}`, { uri: `uri-${i}`, width: 100, height: 100, format: 'png', size: i + 1 })
    }
    expect(cache.size).toBe(64)
    expect(cache.get(1, 'md5-0')).toBeUndefined()
    expect(cache.get(1, 'md5-1')?.uri).toBe('uri-1')

    // Adding one more evicts md5-2 because md5-1 was just touched
    cache.set(1, 'md5-65', { uri: 'uri-65', width: 100, height: 100, format: 'png', size: 66 })
    expect(cache.get(1, 'md5-1')?.uri).toBe('uri-1')
    expect(cache.get(1, 'md5-2')).toBeUndefined()

    // 30 minutes TTL expiry
    now += 30 * 60 * 1000
    expect(cache.get(1, 'md5-65')).toBeUndefined()
  })

  it('loads deterministic WebFingerprint from tests/setup-env.ts by default and fails closed when file is missing', () => {
    const defaultSession = new AccountSession({
      accountId: 'default-fixture',
      riskStatePath: join(tempDir, 'risk-default.json'),
      loadCredentials: () => makeCreds(),
    })
    expect(defaultSession.getFingerprint()?.query.aid).toBe('497858')

    const missingFpSession = new AccountSession({
      accountId: 'missing-fp',
      riskStatePath: join(tempDir, 'risk-missing.json'),
      fingerprintPath: join(tempDir, 'does-not-exist.json'),
      loadCredentials: () => makeCreds(),
    })
    expect(() => missingFpSession.buildApiHeaders()).toThrow(FingerprintMissingError)
  })
})

describe('browserLogin mandatory fingerprint phase, openOfficialChat & SingleAccountSessionProvider', () => {
  it('browserLogin requires WebFingerprint capture (15s timeout + 1 retry) and returns fingerprintMissing on failure', async () => {
    const captureAttempts: number[] = []
    const cookies = [
      { name: 'sessionid', value: 's1', domain: '.doubao.com' },
      { name: 'sessionid_ss', value: 's1', domain: '.doubao.com' },
      { name: 'sid_tt', value: 't1', domain: '.doubao.com' },
      { name: 'uid_tt', value: 'u1', domain: '.doubao.com' },
      { name: 'sid_guard', value: 'g1', domain: '.doubao.com' },
      { name: 'ttwid', value: 'tw1', domain: '.doubao.com' },
      { name: 'odin_tt', value: 'od1', domain: '.doubao.com' },
      { name: 'passport_csrf_token', value: 'cs1', domain: '.doubao.com' },
      { name: 's_v_web_id', value: 'sv1', domain: '.doubao.com' },
    ]
    const result = await browserLogin({
      timeoutMs: 60_000,
      deps: {
        findBrowser: () => '/fake/chrome',
        allocateDebugPort: async () => 19333,
        spawnBrowser: () => ({ pid: 1234, once: () => undefined, kill: () => true } as never),
        terminateBrowser: () => {},
        waitForDevtools: async () => ({ wsUrl: 'ws://127.0.0.1:19333/browser', port: 19333, attachedExisting: false }),
        readCdpCookies: async () => cookies,
        verifySessionOnline: async () => 'valid',
        captureFingerprintFromPort: async (_port, timeoutMs) => {
          captureAttempts.push(timeoutMs)
          return undefined
        },
        writeBrowserFingerprint: () => '',
        sleep: async () => {},
      },
    })
    expect(result.ok).toBe(false)
    expect(result.fingerprintMissing).toBe(true)
    expect(captureAttempts).toEqual([15_000, 15_000])
  })

  it('openOfficialChat launches persistent LoginProfile with --disable-extensions and zero CDP debug port', async () => {
    const spawned: Array<{ exe: string; args: string[] }> = []
    const res = await openOfficialChat({
      profileDir: join(tempDir, 'login-profile'),
      findBrowser: () => 'C:\\Chrome\\chrome.exe',
      spawnBrowser: (exe, args) => {
        spawned.push({ exe, args })
        return { unref: () => {} } as never
      },
    })
    expect(res.ok).toBe(true)
    expect(res.url).toBe('https://www.doubao.com/chat/')
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.args).toContain('--disable-extensions')
    expect(spawned[0]!.args).toContain(`--user-data-dir=${join(tempDir, 'login-profile')}`)
    expect(spawned[0]!.args.some((a) => a.startsWith('--remote-debugging-port'))).toBe(false)
  })

  it('SingleAccountSessionProvider implements the 3-method AccountSessionProvider seam', () => {
    const session = new AccountSession({
      accountId: 'acc-1',
      riskStatePath: join(tempDir, 'risk-p.json'),
      loadCredentials: () => makeCreds(),
      loadFingerprint: () => SAMPLE_FP,
    })
    const provider: AccountSessionProvider = new SingleAccountSessionProvider(session)
    expect(provider.getPrimary()).toBe(session)
    expect(provider.list()).toEqual([session])
    expect(provider.acquireForTurn('sess-1')).toBe(session)
    expect(() => provider.acquireForTurn('sess-1', new Set(['acc-1']))).toThrow()
  })
})
