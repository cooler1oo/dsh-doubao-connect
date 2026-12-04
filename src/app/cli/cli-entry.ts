/**
 * Cross-platform CLI main-entry detection that survives npm bin symlinks and Windows paths.
 *
 * @module dsh-doubao-connect/app/cli/cli-entry
 */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function canonicalEntryPath(filePath: string): string {
  try {
    return realpathSync(filePath)
  } catch {
    return resolve(filePath)
  }
}

/**
 * Reliable CLI entrypoint check that survives npm bin symlinks and Windows paths.
 */
export function isCliMainEntry(metaUrl: string, argv1: string | undefined): boolean {
  if (argv1 === undefined || argv1 === '') return false
  try {
    const selfPath = canonicalEntryPath(fileURLToPath(metaUrl))
    const invokedPath = canonicalEntryPath(argv1)
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === invokedPath.toLowerCase()
      : selfPath === invokedPath
  } catch {
    return false
  }
}
