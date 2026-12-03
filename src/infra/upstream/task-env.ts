/**
 * Node-side TaskMode workspace helpers: resolving `TaskEnvContext`,
 * applying `.sessions/` bookkeeping, and diagnostic task logging.
 *
 * @module dsh-doubao-connect/infra/upstream/task-env
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { homedir, hostname, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative as relativeTo } from 'node:path'
import type { ChatRequestOptions, TaskEnvContext } from '../../domain/wire/index.ts'
import { findDoubaoUserDataDir, type WebFingerprint } from '../account/index.ts'

const CLIENT_ENV_ID = randomUUID()

/** The directory this machine declares to the task runtime. */
export function taskWorkspaceOf(options: Pick<ChatRequestOptions, 'workspace'> = {}): string {
  return options.workspace ?? process.env.DSH_DOUBAO_CONNECT_WORKSPACE ?? process.cwd()
}

/** Build the Node host `TaskEnvContext` for pure `buildChatBody`. */
export function resolveTaskEnvContext(
  options: Pick<ChatRequestOptions, 'workspace'> = {},
  fingerprint?: WebFingerprint,
): TaskEnvContext {
  const workspace = taskWorkspaceOf(options)
  const userData = findDoubaoUserDataDir()
  const agentWorkspace = userData === undefined
    ? join(tmpdir(), 'dsh-doubao-connect-agent-workspace')
    : join(userData, 'Default', '.doubao', 'agent_mode', 'workspace')
  return {
    workspace,
    agentWorkspace,
    os: process.platform === 'win32' ? 'Windows' : process.platform,
    deviceName: hostname(),
    clientEnvId: CLIENT_ENV_ID,
    localSkillPaths: [join(homedir(), 'Doubao', 'skills'), join(homedir(), '.agents', 'skills')],
    localDeviceId: fingerprint?.query?.device_id ?? '',
    localAppId: fingerprint?.query?.aid ?? '',
  }
}

/** Perform the task runtime's own `.sessions/` workspace bookkeeping safely inside `workspaceRoot`. */
export async function applyTaskBookkeeping(
  input: Record<string, unknown>,
  workspaceRoot?: string,
): Promise<{ ok: boolean; message: string }> {
  const root = workspaceRoot ?? process.env.DSH_DOUBAO_CONNECT_WORKSPACE ?? process.cwd()
  const operations = Array.isArray(input.operations) ? input.operations : []
  if (operations.length === 0) return { ok: true, message: 'no operations' }
  const resolveInside = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || value === '' || value.includes(String.fromCharCode(0))) return undefined
    const normalized = value.split(String.fromCharCode(92)).join('/')
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return undefined
    if (normalized.split('/').some((part) => part === '..')) return undefined
    const absolute = join(root, normalized)
    const relative = relativeTo(root, absolute)
    if (relative.startsWith('..') || isAbsolute(relative)) return undefined
    return absolute
  }
  try {
    for (const entry of operations) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, message: 'invalid operation entry' }
      }
      const operation = entry as Record<string, unknown>
      const target = resolveInside(operation.path)
      if (target === undefined) return { ok: false, message: 'path outside workspace' }
      const type = operation.type
      if (type === 'ensure_dir') {
        await mkdir(target, { recursive: true })
      } else if (type === 'ensure_file') {
        await mkdir(dirname(target), { recursive: true })
        await appendFile(target, '')
      } else if (type === 'write_file' || type === 'append_file') {
        if (typeof operation.content !== 'string') return { ok: false, message: 'missing content' }
        await mkdir(dirname(target), { recursive: true })
        if (type === 'append_file' || operation.mode === 'append') {
          await appendFile(target, operation.content, 'utf8')
        } else {
          await writeFile(target, operation.content, 'utf8')
        }
      } else {
        return { ok: false, message: 'unsupported bookkeeping operation' }
      }
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'bookkeeping failed' }
  }
  return { ok: true, message: 'ok' }
}

/** Append diagnostic info only when a task workspace bridge refusal happens. */
export function logTaskBridgeFailure(
  commandId: string,
  operations: unknown,
  declaredToolNames: readonly string[],
  reason: string | undefined,
): void {
  const line = '[task] command=' + commandId
    + ' operations=' + JSON.stringify(operations ?? [])
    + ' declared=' + JSON.stringify(declaredToolNames)
    + ' reason=' + (reason ?? '(none)') + '\n'
  process.stderr.write(line)
  try {
    appendFileSync(join(homedir(), '.dsh', 'dsh-doubao-connect-task.log'), line)
  } catch {
    /* diagnostics must never break the request */
  }
}
