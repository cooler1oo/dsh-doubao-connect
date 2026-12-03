/**
 * Issue #4 acceptance readiness: the automatic half of local-install and CLI
 * verification. These invariants must hold before the human half (scan-to-login
 * and the first real model turn) can be attempted.
 *
 * Nothing here logs in, calls Doubao, or spends quota. It checks what a user
 * would otherwise discover only after installing: that every path named by
 * package.json exists after a build, that all three CLI bins use the new
 * isolated namespace, and that the Cordis patch registers that same namespace.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
function text(relative: string): string {
  return readFileSync(join(root, relative), 'utf8')
}
function paths(): Record<string, unknown> {
  return JSON.parse(text('package.json')) as Record<string, unknown>
}
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return full.endsWith('.ts') ? [full] : []
  })
}

describe('local-install acceptance readiness', () => {
  it('publishes exactly the three isolated CLI bins with executable built targets', () => {
    const bin = paths().bin as Record<string, string>
    expect(Object.keys(bin).sort()).toEqual([
      'dsh-doubao-connect',
      'dsh-doubao-connect-doctor',
      'dsh-doubao-connect-probe',
    ])
    for (const [name, target] of Object.entries(bin)) {
      expect(name.startsWith('dsh-doubao-connect')).toBe(true)
      expect(target.startsWith('lib/')).toBe(true)
      // Build artifacts are generated, not committed; `npm run build` must
      // have run before this suite, which is exactly the install precondition.
      expect(existsSync(join(root, target))).toBe(true)
      expect(text(target).startsWith('#!/usr/bin/env node')).toBe(true)
    }
  })

  it('every package.json exports/main/types target exists after a build', () => {
    const pkg = paths()
    const targets: string[] = [pkg.main as string, pkg.types as string]
    const walk = (value: unknown): void => {
      if (typeof value === 'string') {
        if (value.startsWith('./')) targets.push(value.slice(2))
      } else if (Array.isArray(value)) {
        value.forEach(walk)
      } else if (value && typeof value === 'object') {
        Object.values(value).forEach(walk)
      }
    }
    walk(pkg.exports)
    expect(targets.length).toBeGreaterThan(0)
    for (const target of targets) {
      expect(existsSync(join(root, target))).toBe(true)
    }
  })

  it('points the Cordis patch path at a patch registered under the new id and name', () => {
    const dsh = paths().dsh as { bundle: { patch: string } }
    expect(dsh.bundle.patch).toBe('./cordis.patch.yml')
    const patchText = text(dsh.bundle.patch.replace(/^\.\//, ''))
    expect(patchText).toContain('- insert:')
    expect(patchText).toContain('id: dsh-doubao-connect')
    expect(patchText).toContain('name: dsh-doubao-connect')
    expect(patchText).not.toContain('dsh-connect-doubao')
  })

  it('names itself with the new namespace in both doctor report and CLI hints', () => {
    const doctor = text('src/app/cli/cli-doctor.ts')
    expect(doctor).toContain("plugin: 'dsh-doubao-connect'")
    expect(doctor).toContain('dsh-doubao-connect doctor')
    expect(doctor).toContain('dsh-doubao-connect-doctor --fingerprint')
    expect(doctor).toContain('dsh-doubao-connect-doctor --verify')
    expect(doctor).toContain('dsh-doubao-connect-doctor --resume')
    expect(text('src/bin.ts')).toContain('`dsh-doubao-connect` — thin alias')
  })

  it('leaves no old plugin-owned identifier in source', () => {
    for (const file of sourceFiles(join(root, 'src'))) {
      const src = readFileSync(file, 'utf8')
      expect(src, file).not.toContain('dsh-connect-doubao')
      expect(src, file).not.toMatch(/DSH_DOUBAO_(?!CONNECT_)/)
    }
  })
})
