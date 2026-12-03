/**
 * Which `@earendil-works/pi-ai` copy this plugin actually resolves at runtime.
 *
 * @module dsh-doubao-connect/app/adapter/pi-ai-runtime
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The resolved pi-ai generation, by context-shape capability. */
export type PiAiGeneration = 'modern' | 'legacy'

/** What {@link piAiRuntimeInfo} reports about the resolved pi-ai copy. */
export interface PiAiRuntimeInfo {
  generation: PiAiGeneration
  version: string | undefined
  resolvedFrom: string | undefined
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
