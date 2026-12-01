import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const HANDOFF = 'dsh-doubao-connect-HANDOFF'

const git = (...args: string[]) =>
  spawnSync('git', args, { cwd: root, encoding: 'utf8' })

// A shallow clone carries only the tip commit, so past commits are unreachable
// and the history assertion below cannot mean anything there.
const shallow = git('rev-parse', '--is-shallow-repository').stdout.trim() === 'true'

// D8: 交接文档是内部资产，已随公开仓库发布过。取消跟踪 + 忽略，但保留磁盘副本，
// 且不改写历史（旧提交里仍能查到这个目录）。
describe('internal handoff docs are untracked but kept on disk', () => {
  it('git does not track anything under the handoff directory', () => {
    const result = git('ls-files', '--', HANDOFF)
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('')
  })

  it('ignore rules match new files under the handoff directory', () => {
    const result = git('check-ignore', '-q', '--no-index', `${HANDOFF}/probe.md`)
    expect(result.status).toBe(0)
  })

  it.skipIf(shallow)('git history still reaches the handoff directory from before the removal', () => {
    const result = git('log', '--oneline', '--', `${HANDOFF}/risk-map/map.md`)
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).not.toBe('')
  })

  // A fresh clone has no local copy: the acceptance criterion is about the
  // machine that has the files, so only assert when the directory is present.
  it.skipIf(!existsSync(join(root, HANDOFF)))('local copies of the handoff files remain', () => {
    expect(readdirSync(join(root, HANDOFF)).length).toBeGreaterThan(0)
  })
})
