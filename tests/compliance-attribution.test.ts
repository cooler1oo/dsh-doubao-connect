/**
 * MIT attribution & compliance boundary (issue #3 / risk-map issues/07).
 *
 * This hard fork reuses three MIT projects. MIT requires the copyright and
 * permission notices to travel with every copy or substantial portion, so
 * these tests pin the attribution text at the file seam: LICENSE, NOTICE.md,
 * README, and the build step that ships the notice inside lib/.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
function text(relative: string): string {
  return readFileSync(join(root, relative), 'utf8')
}

describe('MIT attribution and compliance boundary', () => {
  it('LICENSE keeps all three copyright lines plus the full MIT grant', () => {
    const license = text('LICENSE')
    for (const line of [
      'Copyright (c) 2026 Wahwayhale',
      'Copyright (c) 2026 LaoDing',
      'Copyright (c) 2026 dsh-connect-doubao-pool contributors',
    ]) {
      expect(license).toContain(line)
    }
    expect(license).toContain('Permission is hereby granted, free of charge')
    expect(license).toContain('THE SOFTWARE IS PROVIDED "AS IS"')
    expect(license).toContain('FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT')
    expect(license).toContain('This project vendors code from dsh-connect-doubao (MIT)')
    expect(license).toContain('See lib/NOTICE.md')
  })

  it('ships a NOTICE with third-party provenance at the repo root', () => {
    expect(existsSync(join(root, 'NOTICE.md'))).toBe(true)
    const notice = text('NOTICE.md')
    expect(notice).toContain('第三方来源说明')
    expect(notice).toContain('dsh-connect-doubao@0.8.3')
    expect(notice).toContain('lib/doubao-quota-DLh2lZvL.js')
    expect(notice).toContain('MIT')
  })

  it('wires the NOTICE into lib/ so npm pack ships it with the build', () => {
    const pkg = JSON.parse(text('package.json'))
    expect(pkg.scripts.build).toContain('copy-notice')
    expect(existsSync(join(root, 'scripts/copy-notice.mjs'))).toBe(true)
    // After a build the notice must be inside lib/, which is the published
    // directory. Skip this half only when no build artifact exists at all;
    // the wiring assertions above still hold in a source-only checkout.
    if (existsSync(join(root, 'lib/client.js'))) {
      expect(text('lib/NOTICE.md')).toBe(text('NOTICE.md'))
    }
  })

  it('README keeps the acknowledgement, dependency table, and personal-use boundary', () => {
    const readme = text('README.md')
    expect(readme).toContain('## 致谢')
    expect(readme).toContain('dsh-connect-workbuddy')
    expect(readme).toContain('## 第三方开源依赖')
    expect(readme).toContain('@earendil-works/pi-ai')
    expect(readme).toContain('## 免责声明')
    expect(readme).toContain('个人学习与研究')
    expect(readme).toContain('无任何关联或背书')
    expect(readme).toContain('请勿用于商业用途')
  })
})
