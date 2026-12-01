/**
 * Which `@earendil-works/pi-ai` copy this plugin actually resolves at runtime.
 *
 * pi-ai 1.x folds the system prompt and tools into `messages[0]` (a normalized
 * transcript), while the legacy 0.85 shape keeps `systemPrompt`/`tools` on
 * the envelope. Which copy resolves is decided by the host, so the adapter
 * gates on what THIS plugin resolves — not on a version number imported from
 * the host.
 *
 * Resolution uses `import.meta.resolve` and reads the manifest beside the
 * resolved entry: it never imports pi-ai, so the doctor CLI also works in a
 * market install where the module is supplied only by the DSH host. A failed
 * resolution defaults to `modern`, because every host that normalizes
 * contexts ships the modern generation and a native legacy context is an
 * identity under both gate branches.
 *
 * @module dsh-connect-doubao/pi-ai-runtime
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The resolved pi-ai generation, by context-shape capability. */
export type PiAiGeneration = 'modern' | 'legacy'

/** What {@link piAiRuntimeInfo} reports about the resolved pi-ai copy. */
export interface PiAiRuntimeInfo {
  /** `modern` (0.87+, including 1.x) or `legacy` (0.85 shape). */
  generation: PiAiGeneration
  /** Version of the resolved copy, when the manifest could be read. */
  version: string | undefined
  /** File the bare specifier resolved to. */
  resolvedFrom: string | undefined
  /** Whether pi-ai resolves from the plugin's own path. */
  resolvedLocally: boolean
}

let cached: PiAiRuntimeInfo | undefined

/** Resolve (once) which pi-ai copy this plugin runs against. */
export function piAiRuntimeInfo(): PiAiRuntimeInfo {
  cached ??= piAiRuntimeFor(resolveModuleFile())
  return cached
}

/** Decide the generation from one resolution result. Exported for tests. */
export function piAiRuntimeFor(resolvedFrom: string | undefined): PiAiRuntimeInfo {
  if (resolvedFrom === undefined) {
    return { generation: 'modern', resolvedFrom: undefined, version: undefined, resolvedLocally: false }
  }
  const version = readVersion(resolvedFrom)
  return { generation: generationOf(version), resolvedFrom, version, resolvedLocally: true }
}

/** The generation a manifest version belongs to. 1.x is 0.87's successor. */
export function generationOf(version: string | undefined): PiAiGeneration {
  if (version === undefined) return 'modern'
  const match = /^(\d+)\./.exec(version)
  const major = match?.[1] === undefined ? 0 : Number(match[1])
  if (major >= 1) return 'modern'
  if (major === 0) {
    const minorMatch = /^0\.(\d+)/.exec(version)
    const minor = minorMatch?.[1] === undefined ? 0 : Number(minorMatch[1])
    return minor >= 87 ? 'modern' : 'legacy'
  }
  return 'modern'
}

function resolveModuleFile(): string | undefined {
  try {
    return fileURLToPath(import.meta.resolve('@earendil-works/pi-ai'))
  } catch {
    return undefined
  }
}

function readVersion(moduleFile: string | undefined): string | undefined {
  if (moduleFile === undefined) return undefined
  let directory = dirname(moduleFile)
  for (let depth = 0; depth < 4; depth++) {
    try {
      const parsed = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name?: unknown, version?: unknown }
      if (parsed.name === '@earendil-works/pi-ai' && typeof parsed.version === 'string') return parsed.version
    } catch {
      // No manifest here (or not JSON): keep walking up.
    }
    const parent = dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
  return undefined
}
