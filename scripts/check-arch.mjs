#!/usr/bin/env node
/**
 * Architecture gate for dsh-doubao-connect (ADR-0003).
 *
 * Rules enforced:
 *   1. no-cycles        : 0 circular dependencies inside src/
 *   2. layer-direction  : strict unidirectional layers
 *                         shared <- domain <- infra <- app <- root (index.ts / bin.ts)
 *                         client -> shared only
 *   3. no-node-builtins : 0 Node built-in imports in shared/, domain/, and client/
 *   4. root-whitelist   : only index.ts and bin.ts allowed directly under src/
 *   5. max-lines        : every source file <= 450 raw lines
 *
 * Modes:
 *   - Default (progressive migration): enforces all rules strictly on the established
 *     four-layer directories (shared/domain/infra/app) and client layer boundaries,
 *     while reporting unmigrated root-level legacy files and unsplit legacy files as
 *     clear notices instead of blocking intermediate refactor tickets.
 *   - --strict: enforces all 5 rules across 100% of src/ files.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'])
const ROOT_WHITELIST = new Set(['src/index.ts', 'src/bin.ts'])
const FOUR_LAYERS = new Set(['shared', 'domain', 'infra', 'app'])
const NO_NODE_LAYERS = new Set(['shared', 'domain', 'client'])

const ALLOWED_TARGETS = {
  shared: new Set(['shared']),
  domain: new Set(['shared', 'domain']),
  infra: new Set(['shared', 'domain', 'infra']),
  app: new Set(['shared', 'domain', 'infra', 'app']),
  root: new Set(['shared', 'domain', 'infra', 'app', 'root']),
  client: new Set(['shared', 'client']),
}

const NODE_BUILTINS = new Set(
  builtinModules.flatMap((name) =>
    name.startsWith('node:') ? [name, name.slice(5)] : [name, `node:${name}`],
  ),
)

function toPosix(p) {
  return p.split('\\').join('/')
}

function walkSourceFiles(dir, rootDir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkSourceFiles(full, rootDir, out)
    } else if (entry.isFile() && SOURCE_EXTS.has(extname(entry.name)) && !entry.name.endsWith('.d.ts')) {
      out.push(toPosix(relative(rootDir, full)))
    }
  }
  return out
}

function classifyLayer(relPath) {
  if (ROOT_WHITELIST.has(relPath)) return 'root'
  const parts = relPath.split('/')
  if (parts.length === 2 && parts[0] === 'src') return 'legacy'
  if (parts.length >= 3 && parts[0] === 'src') {
    const top = parts[1]
    if (FOUR_LAYERS.has(top) || top === 'client') return top
  }
  return 'legacy'
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
}

function extractSpecifiers(source) {
  const clean = stripComments(source)
  const specs = new Set()
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const pattern of patterns) {
    let match
    while ((match = pattern.exec(clean)) !== null) {
      if (match[1]) specs.add(match[1])
    }
  }
  return [...specs]
}

function isNodeBuiltin(specifier) {
  if (specifier.startsWith('node:')) return true
  if (NODE_BUILTINS.has(specifier)) return true
  const base = specifier.split('/')[0]
  return NODE_BUILTINS.has(base)
}

function resolveRelativeImport(fromRel, specifier, rootDir, fileSet) {
  const base = resolve(rootDir, dirname(fromRel), specifier)
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.js`,
    `${base}.mjs`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
    join(base, 'index.js'),
  ]
  for (const candidate of candidates) {
    const rel = toPosix(relative(rootDir, candidate))
    if (fileSet.has(rel)) return rel
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return rel
    }
  }
  return null
}

function countRawLines(content) {
  if (content.length === 0) return 0
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length
}

function findCycles(nodes, edges) {
  const state = new Map() // 0=unvisited, 1=visiting, 2=done
  const stack = []
  const seenKeys = new Set()
  const cycles = []

  function dfs(node) {
    state.set(node, 1)
    stack.push(node)
    for (const next of edges.get(node) ?? []) {
      const nextState = state.get(next) ?? 0
      if (nextState === 1) {
        const idx = stack.indexOf(next)
        const cycle = [...stack.slice(idx), next]
        const canonical = [...cycle.slice(0, -1)].sort().join('->')
        if (!seenKeys.has(canonical)) {
          seenKeys.add(canonical)
          cycles.push(cycle)
        }
      } else if (nextState === 0) {
        dfs(next)
      }
    }
    stack.pop()
    state.set(node, 2)
  }

  for (const node of nodes) {
    if ((state.get(node) ?? 0) === 0) dfs(node)
  }
  return cycles
}

/**
 * Analyze the repository architecture under `rootDir`.
 *
 * @param {{ rootDir?: string, strict?: boolean, maxLines?: number }} [options]
 */
export function analyzeArchitecture(options = {}) {
  const rootDir = resolve(options.rootDir ?? process.cwd())
  const strict = options.strict === true
  const maxLines = options.maxLines ?? 450

  const srcDir = join(rootDir, 'src')
  const files = walkSourceFiles(srcDir, rootDir).sort()
  const fileSet = new Set(files)
  const edges = new Map()
  const layers = new Map()
  const violations = []
  const notices = []

  for (const file of files) {
    const layer = classifyLayer(file)
    layers.set(file, layer)
    edges.set(file, [])

    const content = readFileSync(join(rootDir, file), 'utf8')
    const lineCount = countRawLines(content)

    // Rule 4: src/ root whitelist
    if (layer === 'legacy') {
      const item = {
        rule: 'root-whitelist',
        file,
        message: `Unmigrated file at src/ root (allowed: index.ts, bin.ts): ${file}`,
      }
      if (strict) violations.push(item)
      else notices.push(item)
    }

    // Rule 5: single file <= 450 raw lines
    if (lineCount > maxLines) {
      const item = {
        rule: 'max-lines',
        file,
        lines: lineCount,
        message: `${file} has ${lineCount} raw lines (limit: ${maxLines})`,
      }
      if (strict || FOUR_LAYERS.has(layer)) violations.push(item)
      else notices.push(item)
    }

    // Parse imports
    const specifiers = extractSpecifiers(content)
    for (const spec of specifiers) {
      // Rule 3: zero Node builtins in shared/, domain/, client/
      if (NO_NODE_LAYERS.has(layer) && isNodeBuiltin(spec)) {
        violations.push({
          rule: 'no-node-builtins',
          file,
          target: spec,
          message: `${file} (${layer}) must not import Node built-in "${spec}"`,
        })
        continue
      }

      if (!spec.startsWith('.')) continue
      const target = resolveRelativeImport(file, spec, rootDir, fileSet)
      if (!target || !fileSet.has(target)) continue
      edges.get(file).push(target)

      // Rule 2: strict unidirectional layer dependencies
      const targetLayer = classifyLayer(target)
      if (layer === 'legacy') {
        if (strict) {
          violations.push({
            rule: 'layer-direction',
            file,
            target,
            message: `Legacy root file ${file} cannot depend on ${target} in strict mode`,
          })
        }
        continue
      }

      if (layer === 'root' && targetLayer === 'legacy' && !strict) {
        // Root entry points still wire legacy modules during progressive migration
        continue
      }

      const allowed = ALLOWED_TARGETS[layer]
      if (!allowed || !allowed.has(targetLayer)) {
        violations.push({
          rule: 'layer-direction',
          file,
          target,
          message: `Forbidden dependency ${layer} -> ${targetLayer}: ${file} imports ${target}`,
        })
      }
    }
  }

  // Rule 1: 0 circular dependencies
  const checkedCycleNodes = strict
    ? files
    : files.filter((file) => {
        const layer = layers.get(file)
        return FOUR_LAYERS.has(layer) || layer === 'client'
      })
  const checkedSet = new Set(checkedCycleNodes)
  const filteredEdges = new Map()
  for (const node of checkedCycleNodes) {
    filteredEdges.set(
      node,
      (edges.get(node) ?? []).filter((target) => checkedSet.has(target)),
    )
  }
  const cycles = findCycles(checkedCycleNodes, filteredEdges)
  for (const cycle of cycles) {
    violations.push({
      rule: 'no-cycles',
      file: cycle[0],
      cycle,
      message: `Circular dependency detected: ${cycle.join(' -> ')}`,
    })
  }

  return {
    ok: violations.length === 0,
    strict,
    maxLines,
    scannedFiles: files.length,
    violations,
    notices,
  }
}

function runCli() {
  const args = process.argv.slice(2)
  const strict = args.includes('--strict')
  const report = analyzeArchitecture({ rootDir: process.cwd(), strict })
  const modeLabel = strict ? 'strict' : 'progressive'

  if (report.notices.length > 0) {
    const legacyFiles = report.notices.filter((n) => n.rule === 'root-whitelist')
    const oversizedFiles = report.notices.filter((n) => n.rule === 'max-lines')
    console.log(
      `[check-arch] notices (${modeLabel} mode): ${legacyFiles.length} legacy root file(s) pending migration, ${oversizedFiles.length} legacy/client file(s) > ${report.maxLines} lines (run with --strict to enforce globally).`,
    )
  }

  if (!report.ok) {
    console.error(`[check-arch] FAILED (${report.violations.length} violation(s) in ${modeLabel} mode):`)
    for (const v of report.violations) {
      console.error(`  - [${v.rule}] ${v.message}`)
    }
    process.exit(1)
  }

  console.log(
    `[check-arch] OK (${modeLabel} mode, scanned ${report.scannedFiles} files, 0 violations).`,
  )
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  runCli()
}
