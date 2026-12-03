import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { analyzeArchitecture } from '../scripts/check-arch.mjs'

const tempDirs: string[] = []

function makeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-arch-test-'))
  tempDirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('scripts/check-arch.mjs architecture gate', () => {
  it('passes a clean four-layer architecture in strict mode', () => {
    const root = makeFixture({
      'src/shared/routes.ts': 'export const ROUTE = "/a"\n',
      'src/domain/model.ts': 'import { ROUTE } from "../shared/routes.ts"\nexport const M = ROUTE\n',
      'src/infra/net.ts': 'import { readFileSync } from "node:fs"\nimport { M } from "../domain/model.ts"\nexport const run = () => Boolean(readFileSync && M)\n',
      'src/app/turn.ts': 'import { run } from "../infra/net.ts"\nexport const exec = () => run()\n',
      'src/client/card.tsx': 'import { ROUTE } from "../shared/routes.ts"\nexport const view = ROUTE\n',
      'src/index.ts': 'import { exec } from "./app/turn.ts"\nexport { exec }\n',
      'src/bin.ts': 'import { exec } from "./index.ts"\nexec()\n',
    })

    const report = analyzeArchitecture({ rootDir: root, strict: true })
    expect(report.violations).toEqual([])
    expect(report.ok).toBe(true)
  })

  it('detects circular dependencies', () => {
    const root = makeFixture({
      'src/domain/a.ts': 'import { b } from "./b.ts"\nexport const a = b\n',
      'src/domain/b.ts': 'import { a } from "./a.ts"\nexport const b = a\n',
    })

    const report = analyzeArchitecture({ rootDir: root, strict: false })
    expect(report.ok).toBe(false)
    expect(report.violations.some(v => v.rule === 'no-cycles')).toBe(true)
  })

  it('enforces strict unidirectional layers and client -> shared only', () => {
    const root = makeFixture({
      'src/shared/a.ts': 'import { d } from "../domain/d.ts"\nexport const a = d\n',
      'src/domain/d.ts': 'import { i } from "../infra/i.ts"\nexport const d = i\n',
      'src/infra/i.ts': 'import { p } from "../app/p.ts"\nexport const i = p\n',
      'src/app/p.ts': 'export const p = 1\n',
      'src/client/c.ts': 'import { i } from "../infra/i.ts"\nexport const c = i\n',
    })

    const report = analyzeArchitecture({ rootDir: root, strict: false })
    const layerViolations = report.violations.filter(v => v.rule === 'layer-direction')
    expect(layerViolations.length).toBeGreaterThanOrEqual(4)
  })

  it('forbids Node builtin imports in shared, domain, and client', () => {
    const root = makeFixture({
      'src/shared/a.ts': 'import fs from "node:fs"\nexport const x = fs\n',
      'src/domain/b.ts': 'import path from "path"\nexport const y = path\n',
      'src/client/c.ts': 'import os from "node:os"\nexport const z = os\n',
    })

    const report = analyzeArchitecture({ rootDir: root, strict: false })
    const nodeViolations = report.violations.filter(v => v.rule === 'no-node-builtins')
    expect(nodeViolations).toHaveLength(3)
  })

  it('enforces 450-line cap on four-layer files in default mode and all files in strict mode', () => {
    const longBody = `${'export const line = 1\n'.repeat(451)}`
    const root = makeFixture({
      'src/shared/big.ts': longBody,
      'src/legacy-big.ts': longBody,
    })

    const defaultReport = analyzeArchitecture({ rootDir: root, strict: false })
    expect(defaultReport.ok).toBe(false)
    expect(defaultReport.violations.some(v => v.rule === 'max-lines' && v.file === 'src/shared/big.ts')).toBe(true)
    expect(defaultReport.violations.some(v => v.file === 'src/legacy-big.ts')).toBe(false)
    expect(defaultReport.notices.some(n => n.rule === 'root-whitelist' && n.file === 'src/legacy-big.ts')).toBe(true)
    expect(defaultReport.notices.some(n => n.rule === 'max-lines' && n.file === 'src/legacy-big.ts')).toBe(true)

    const strictReport = analyzeArchitecture({ rootDir: root, strict: true })
    expect(strictReport.ok).toBe(false)
    expect(strictReport.violations.some(v => v.rule === 'root-whitelist' && v.file === 'src/legacy-big.ts')).toBe(true)
    expect(strictReport.violations.some(v => v.rule === 'max-lines' && v.file === 'src/legacy-big.ts')).toBe(true)
  })

  it('passes the current repository in default mode via CLI', () => {
    const output = execFileSync(process.execPath, ['scripts/check-arch.mjs'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    })
    expect(output).toContain('[check-arch] OK')
  })
})
