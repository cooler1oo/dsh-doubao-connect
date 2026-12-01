/**
 * Third-party extensions are injected into the sign-in page (an extension
 * matching all http/https documents loads on the Doubao login page). The
 * sign-in browser must start with extensions off. The profile is deliberately
 * kept: it carries the device identity across runs.
 */
import { describe, expect, it } from 'vitest'
import { loginBrowserArgs } from '../src/doubao-auth-browser.ts'

const PROFILE = 'C:/Users/x/.dsh/dsh-doubao-connect-browser-profile'

describe('sign-in browser launch flags', () => {
  const args = loginBrowserArgs({ port: 9401, profile: PROFILE })

  it('disables extensions', () => {
    expect(args).toContain('--disable-extensions')
  })

  it('never loads an extension', () => {
    const loading = args.filter((arg) =>
      arg.startsWith('--load-extension') || arg.startsWith('--disable-extensions-except'))
    expect(loading).toEqual([])
  })

  it('keeps the persistent profile and the debug port', () => {
    expect(args).toContain(`--user-data-dir=${PROFILE}`)
    expect(args).toContain('--remote-debugging-port=9401')
  })
})
