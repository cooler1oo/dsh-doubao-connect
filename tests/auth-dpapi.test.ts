/**
 * The credential path must not leak the session into a child process and must
 * never fall back to bare `powershell.exe` resolution via PATH.
 *
 * These are source-level assertions on purpose: the real call needs Windows,
 * a logged-in Doubao profile and a DPAPI master key, so a behavioural test
 * cannot run in CI.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const dpapiSource = readFileSync(new URL('../src/infra/account/dpapi.ts', import.meta.url), 'utf8')
const credsSource = readFileSync(new URL('../src/infra/account/credentials.ts', import.meta.url), 'utf8')
const profileSource = readFileSync(new URL('../src/infra/account/profile.ts', import.meta.url), 'utf8')
const legacyAuthSource = readFileSync(new URL('../src/doubao-auth.ts', import.meta.url), 'utf8')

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
    expect(dpapiSource).toContain('resolveSystemPowershellPath()')
    expect(dpapiSource).not.toMatch(/spawnSync\(\s*'powershell\.exe'/)
    expect(dpapiSource).not.toMatch(/:\s*'powershell\.exe'/)
    expect(profileSource).not.toMatch(/spawnSync\(\s*'powershell\.exe'/)
  })

  it('removes dead DataBlob interface', () => {
    expect(dpapiSource).not.toContain('interface DataBlob')
    expect(credsSource).not.toContain('interface DataBlob')
  })
})

describe('the client-cookie path stays removed', () => {
  it('has no client-jar decryption left', () => {
    for (const src of [dpapiSource, credsSource, legacyAuthSource]) {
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

  it('still re-exports profile discovery for legacy callers', () => {
    expect(legacyAuthSource).toContain('findDoubaoUserDataDir')
  })
})
