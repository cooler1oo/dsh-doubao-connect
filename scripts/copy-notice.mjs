/**
 * Ship the third-party notice with the published lib/ directory.
 *
 * lib/ is gitignored (build output), so a tracked NOTICE.md at the repo root
 * would never reach npm pack. Copy it verbatim after tsdown builds so the
 * package's "files": ["lib", ...] field includes it alongside the artifacts.
 */
import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const target = join(root, 'lib')
mkdirSync(target, { recursive: true })
copyFileSync(join(root, 'NOTICE.md'), join(target, 'NOTICE.md'))
console.log('copied NOTICE.md -> lib/NOTICE.md')
