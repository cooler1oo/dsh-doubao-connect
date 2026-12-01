import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const submission = join(root, 'awesome-dsh-plugin-submission', 'Wahwayhale__dsh-doubao-connect.yml')
const validator = readFileSync(join(root, 'scripts', 'validate-submission.mjs'), 'utf8')

describe('plugin submission metadata stays consistent', () => {
  it('validator targets the renamed submission file and rejects old identity values', () => {
    expect(existsSync(submission)).toBe(true)
    const yml = readFileSync(submission, 'utf8')
    expect(yml).toContain('url: "https://github.com/Wahwayhale/dsh-doubao-connect"')
    expect(yml).toContain('name: "Wahwayhale/dsh-doubao-connect"')
    expect(yml).not.toContain('Wahwayhale/dsh-connect-doubao')
    expect(validator).toContain("'Wahwayhale__dsh-doubao-connect.yml'")
    expect(validator).toContain("const REPO = 'dsh-doubao-connect'")
    expect(validator).toContain("const oldRepo = 'dsh-connect-doubao'")
    expect(validator).toMatch(/has no old repo name/)
  })

  it('validator exits zero for the committed submission YAML', () => {
    // Spawn the actual script: re-reading the file alone would not catch a
    // validator that silently stops checking the submission.
    const result = spawnSync(process.execPath,
      [join(root, 'scripts', 'validate-submission.mjs')], { cwd: root, encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('OK: submission draft is structurally valid.')
  })
})
