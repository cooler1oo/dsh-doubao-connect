/**
 * Issue #19 regression tests:
 *  - `webServer` route disposers bind to `webCtx.effect` (not outer `ctx.effect`)
 *  - `src/index.ts` has zero `export *` re-exports
 *  - `doctor --verify` calls `openOfficialChat` from `src/infra/account/` and `--relay` is removed
 *  - dead code (`tierLabel`, `doubao-browser-relay.ts`, `awesome-dsh-plugin-submission/`) is gone
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { apply, Config, inject, name, PLUGIN_ID } from '../src/index.ts'
import type { DoubaoPluginContext } from '../src/index.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

describe('Issue #19: composition root & webCtx.effect lifecycle', () => {
  it('src/index.ts has zero `export *` statements and keeps Cordis entry exports', () => {
    const src = readFileSync(join(root, 'src', 'index.ts'), 'utf8')
    expect(src).not.toMatch(/^\s*export\s+\*\s+from\b/m)
    expect(name).toBe(PLUGIN_ID)
    expect(inject).toEqual(['llm'])
    expect(typeof apply).toBe('function')
    expect(Config).toBeDefined()
  })

  it('binds webServer route disposers to webCtx.effect instead of outer ctx.effect', () => {
    const outerCleanups: Array<() => void> = []
    const webCleanups: Array<() => void> = []
    const routeDisposers: Array<ReturnType<typeof vi.fn>> = []
    const registeredPaths: string[] = []
    const adapterRelease = Object.assign(vi.fn(), { replace: vi.fn() })
    const directoryRelease = vi.fn()
    const discoveryRelease = vi.fn()

    let webServerCallback: ((webCtx: unknown) => void) | undefined

    const ctx: DoubaoPluginContext = {
      llm: {
        registerAdapter: () => adapterRelease,
        registerConfigurableProviders: () => directoryRelease,
        registerModelDiscovery: () => discoveryRelease,
      },
      inject: (names, cb) => {
        if (names.includes('webServer')) {
          webServerCallback = cb as (webCtx: unknown) => void
        }
      },
      on: () => {},
      effect: (fn) => {
        const cleanup = fn()
        if (typeof cleanup === 'function') outerCleanups.push(cleanup)
      },
      logger: {
        error: vi.fn(),
        warn: vi.fn(),
      },
    }

    apply(ctx, { enabledModelIds: [], toolEmulation: true, profileDir: '' })

    expect(webServerCallback).toBeTypeOf('function')
    const outerEffectsBeforeWeb = outerCleanups.length

    const webCtx = {
      webServer: {
        register: (route: { path: string }) => {
          registeredPaths.push(route.path)
          const dispose = vi.fn()
          routeDisposers.push(dispose)
          return dispose
        },
      },
      effect: (fn: () => (() => void) | void) => {
        const cleanup = fn()
        if (typeof cleanup === 'function') webCleanups.push(cleanup)
      },
    }

    webServerCallback!(webCtx)

    // All 5 web routes registered
    expect(registeredPaths).toHaveLength(5)
    // Route cleanup MUST be registered on webCtx.effect, NOT outer ctx.effect
    expect(webCleanups).toHaveLength(1)
    expect(outerCleanups).toHaveLength(outerEffectsBeforeWeb)

    // Disposing webCtx releases all 5 routes without tearing down the outer adapter
    webCleanups[0]!()
    for (const dispose of routeDisposers) {
      expect(dispose).toHaveBeenCalledTimes(1)
    }
    expect(adapterRelease).not.toHaveBeenCalled()

    // Clean up outer effect so the ephemeral shim server closes cleanly
    for (const cleanup of outerCleanups) cleanup()
    expect(adapterRelease).toHaveBeenCalledTimes(1)
  })
})

describe('Issue #19: doctor --verify without --relay & dead code cleanup', () => {
  it('cli-doctor lives under src/app/cli/ and --verify invokes openOfficialChat with no --relay', async () => {
    const doctorPath = join(root, 'src', 'app', 'cli', 'cli-doctor.ts')
    expect(existsSync(doctorPath)).toBe(true)
    const doctorSrc = readFileSync(doctorPath, 'utf8')
    expect(doctorSrc).not.toContain('--relay')
    expect(doctorSrc).not.toContain('doubao-browser-relay')
    expect(doctorSrc).toContain('openOfficialChat')

    const mod = await import('../src/app/cli/cli-doctor.ts')
    const openMock = vi.fn(async () => ({ ok: true, url: 'https://www.doubao.com/chat/' }))
    const out: string[] = []
    await mod.runDoctorCli(['--verify'], {
      openOfficialChat: openMock,
      writeStdout: (chunk: string) => { out.push(chunk) },
    })
    expect(openMock).toHaveBeenCalledTimes(1)
    expect(out.join('')).toContain('https://www.doubao.com/chat/')
    expect(out.join('')).toContain('--resume')
  })

  it('removes doubao-browser-relay.ts, awesome-dsh-plugin-submission/, and dead tierLabel', () => {
    expect(existsSync(join(root, 'src', 'doubao-browser-relay.ts'))).toBe(false)
    expect(existsSync(join(root, 'tests', 'browser-relay.test.ts'))).toBe(false)
    expect(existsSync(join(root, 'awesome-dsh-plugin-submission'))).toBe(false)
    const cardSrc = readFileSync(join(root, 'src', 'client', 'DoubaoQuotaCard.tsx'), 'utf8')
    expect(cardSrc).not.toContain('tierLabel')
  })
})
