/**
 * The credential path must not leak the session into a child process, must
 * never fall back to bare `powershell.exe` resolution via PATH, and must
 * bound both DPAPI PowerShell invocations with a 10s timeout (#42).
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  DPAPI_TIMEOUT_MS,
  dpapiCall,
  parseDpapiStdout,
} from '../src/infra/account/index.ts'

const dpapiSource = readFileSync(new URL('../src/infra/account/dpapi.ts', import.meta.url), 'utf8')
const credsSource = readFileSync(new URL('../src/infra/account/credentials.ts', import.meta.url), 'utf8')
const profileSource = readFileSync(new URL('../src/infra/account/profile.ts', import.meta.url), 'utf8')

describe('DPAPI helper process', () => {
  it('never passes the payload through the environment', () => {
    expect(dpapiSource).not.toContain('DSH_DOUBAO_CONNECT_DPAPI_BLOB')
    expect(dpapiSource).not.toContain('DSH_DPAPI_MODE')
  })

  it('never inherits the whole host environment', () => {
    expect(dpapiSource).not.toContain('...process.env')
  })

  it('sends the base64 payload on stdin', () => {
    expect(dpapiSource).toContain("input: blob.toString('base64')")
    expect(dpapiSource).toContain('[Console]::In.ReadToEnd()')
  })

  it('resolves PowerShell strictly by System32 absolute path with zero bare powershell.exe fallback', () => {
    expect(dpapiSource).toContain('resolveSystemPowershellPath')
    expect(dpapiSource).not.toMatch(/spawnSync\(\s*'powershell\.exe'/)
    expect(dpapiSource).not.toMatch(/:\s*'powershell\.exe'/)
    expect(profileSource).not.toMatch(/spawnSync\(\s*'powershell\.exe'/)
  })

  it('removes dead DataBlob interface', () => {
    expect(dpapiSource).not.toContain('interface DataBlob')
    expect(credsSource).not.toContain('interface DataBlob')
  })

  it('bounds both primary and fallback PowerShell DPAPI calls with a 10s timeout (#42)', () => {
    expect(DPAPI_TIMEOUT_MS).toBe(10_000)

    const validB64 = Buffer.from('sealed-bytes').toString('base64')
    const primaryOk = vi.fn(() => ({
      status: 0,
      stdout: `DSH_DPAPI_OK:${validB64}\n`,
      stderr: '',
    }))
    const out = dpapiCall('protect', Buffer.from('plain'), {
      spawnSyncFn: primaryOk as never,
      resolvePowershell: () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    })
    expect(out.toString('utf8')).toBe('sealed-bytes')
    expect(primaryOk).toHaveBeenCalledTimes(1)
    expect(primaryOk).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      expect.arrayContaining(['-EncodedCommand']),
      expect.objectContaining({ timeout: 10_000, windowsHide: true }),
    )

    // When primary fails with non-timeout error, fallback native path also gets timeout: 10_000
    const fallbackSpy = vi
      .fn()
      .mockReturnValueOnce({ status: 1, stdout: '', stderr: 'GPO blocked EncodedCommand' })
      .mockReturnValueOnce({ status: 0, stdout: `DSH_DPAPI_OK:${validB64}\n`, stderr: '' })
    const outFallback = dpapiCall('unprotect', Buffer.from('cipher'), {
      spawnSyncFn: fallbackSpy as never,
      resolvePowershell: () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    })
    expect(outFallback.toString('utf8')).toBe('sealed-bytes')
    expect(fallbackSpy).toHaveBeenCalledTimes(2)
    expect(fallbackSpy.mock.calls[0]?.[2]).toMatchObject({ timeout: 10_000, windowsHide: true })
    expect(fallbackSpy.mock.calls[1]?.[2]).toMatchObject({ timeout: 10_000, windowsHide: true })
  })

  it('throws an explicit timeout error on ETIMEDOUT without hanging or retrying a second hang (#42)', () => {
    const etimedout = Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), {
      code: 'ETIMEDOUT',
    })
    expect(() =>
      parseDpapiStdout({ status: null, stdout: '', stderr: '', error: etimedout }),
    ).toThrow(/timed out/i)

    const timedOutSpy = vi.fn(() => ({
      status: null,
      stdout: '',
      stderr: '',
      error: etimedout,
    }))
    expect(() =>
      dpapiCall('unprotect', Buffer.from('cipher'), {
        spawnSyncFn: timedOutSpy as never,
        resolvePowershell: () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      }),
    ).toThrow(/timed out/i)
    expect(timedOutSpy).toHaveBeenCalledTimes(1)
  })
})

describe('the client-cookie path stays removed', () => {
  it('has no client-jar decryption left', () => {
    for (const src of [dpapiSource, credsSource]) {
      expect(src).not.toContain('decryptFromProfile')
      expect(src).not.toContain('decodeCookiePlaintext')
      expect(src).not.toContain('decryptCookieValue')
      expect(src).not.toContain('node:sqlite')
      expect(src).not.toContain("'Local State'")
    }
  })

  it('keeps no second sealed cache for a client-sourced session', () => {
    expect(credsSource).not.toContain("'dsh-doubao-connect-credentials.dpapi'")
    expect(credsSource).toContain("'dsh-doubao-connect-credentials-browser.dpapi'")
  })

  it('reads the one session it has from the browser sign-in', () => {
    expect(credsSource).toContain('loadBrowserCredentials')
    expect(credsSource).toContain('还没有浏览器登录态')
  })

  it('exports profile discovery from src/infra/account/index.ts', () => {
    const accountIndex = readFileSync(new URL('../src/infra/account/index.ts', import.meta.url), 'utf8')
    expect(accountIndex).toContain('findDoubaoUserDataDir')
  })
})
