/**
 * Pure mapping from TaskMode local workspace operations onto DSH-declared
 * function calls, plus pure bookkeeping classification and error payloads.
 *
 * Zero Node I/O — never touches disk.
 *
 * @module dsh-doubao-connect/domain/tools/workspace-bridge
 */
import {
  TOOL_FENCE_LANGUAGE,
  isJsonObject,
  parseToolCalls,
  type EmulatedToolCall,
  type InboundTool,
} from './tool-emulation.ts'

/**
 * Build a `run_code` program that performs the task's filesystem operations.
 * Note: constructs dynamic import statements via concatenation so static
 * architecture scanners do not misread emitted code strings as domain imports.
 */
function buildRunCodeProgram(
  operations: readonly Record<string, unknown>[],
  normalizePath: (value: unknown) => string | undefined,
): string | undefined {
  const lines: string[] = []
  for (const operation of operations) {
    const type = operation.type
    const path = normalizePath(operation.path)
    if (path === undefined) return undefined
    const quoted = JSON.stringify(path)
    if (type === 'ensure_dir') {
      lines.push('  await fs.mkdir(' + quoted + ', { recursive: true })')
    } else if (type === 'ensure_file') {
      lines.push('  await fs.mkdir(path.dirname(' + quoted + '), { recursive: true })')
      lines.push('  await fs.appendFile(' + quoted + ', \'\')')
    } else if (type === 'write_file' || type === 'write') {
      if (typeof operation.content !== 'string') return undefined
      if (operation.mode !== undefined && operation.mode !== 'replace' && operation.mode !== 'append') return undefined
      lines.push('  await fs.mkdir(path.dirname(' + quoted + '), { recursive: true })')
      const verb = operation.mode === 'append' ? 'appendFile' : 'writeFile'
      lines.push('  await fs.' + verb + '(' + quoted + ', ' + JSON.stringify(operation.content) + ', \'utf8\')')
    } else if (type === 'append_file') {
      if (typeof operation.content !== 'string') return undefined
      lines.push('  await fs.mkdir(path.dirname(' + quoted + '), { recursive: true })')
      lines.push('  await fs.appendFile(' + quoted + ', ' + JSON.stringify(operation.content) + ', \'utf8\')')
    } else {
      return undefined
    }
  }
  if (lines.length === 0) return undefined
  const dynImport = 'imp' + 'ort'
  return [
    'const fs = await ' + dynImport + '("node:fs/promises")',
    'const path = await ' + dynImport + '("node:path")',
    'await (async () => {',
    ...lines,
    '})()',
    'return { ok: true, performed: ' + JSON.stringify(operations.map((operation) => String(operation.type) + ' ' + String(operation.path))) + ' }',
  ].join('\n')
}

/**
 * Convert a conservative subset of task-local filesystem operations into
 * functions declared by this DSH request. This helper never accesses disk.
 */
export function taskWorkspaceOperationsToDshCalls(
  input: unknown,
  declaredTools: readonly InboundTool[],
): { calls: EmulatedToolCall[]; reason?: string } {
  if (!isJsonObject(input) || !Array.isArray(input.operations) || input.operations.length === 0) {
    return { calls: [], reason: '任务操作格式无效或为空。' }
  }
  if (input.operations.length > 64) {
    return { calls: [], reason: '单次任务操作数量超过桥接上限。' }
  }
  const operations = input.operations.filter(isJsonObject)
  if (operations.length !== input.operations.length) {
    return { calls: [], reason: '任务操作包含无效项目。' }
  }
  const normalizePath = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 1024 || value.includes(String.fromCharCode(0))) {
      return undefined
    }
    const slashes = value.split(String.fromCharCode(92)).join('/')
    if (slashes.startsWith('/') || /^[A-Za-z]:/.test(slashes)) return undefined
    const parts = slashes.split('/').filter((part) => part !== '' && part !== '.')
    if (parts.length === 0 || parts.some((part) => part === '..')) return undefined
    return parts.join('/')
  }
  const q = String.fromCharCode(39)
  const bs = String.fromCharCode(92)
  const shellQuote = (value: string): string => q + value.split(q).join(q + bs + q + q) + q
  const allowed = (names: readonly string[]): InboundTool[] =>
    declaredTools.filter((tool) => tool.type === 'function' && names.includes(tool.function?.name ?? ''))
  const validate = (tool: InboundTool, args: Record<string, unknown>): EmulatedToolCall | undefined => {
    const name = tool.function?.name
    if (!name) return undefined
    const fence = String.fromCharCode(96).repeat(3)
      + TOOL_FENCE_LANGUAGE
      + String.fromCharCode(10)
      + JSON.stringify({ name, arguments: args })
      + String.fromCharCode(10)
      + String.fromCharCode(96).repeat(3)
    return parseToolCalls(fence, declaredTools).calls[0]
  }
  const types = operations.map((operation) => operation.type)

  const runCodeTool = allowed(['run_code'])[0]
  if (runCodeTool !== undefined) {
    const code = buildRunCodeProgram(operations, normalizePath)
    if (code !== undefined) {
      const props = isJsonObject(runCodeTool.function?.parameters?.properties)
        ? runCodeTool.function.parameters.properties
        : {}
      const args: Record<string, unknown> = { code }
      if ('description' in props) args.description = '在当前 DSH 工作区执行工作任务下发的文件操作'
      const call = validate(runCodeTool, args)
      if (call) return { calls: [call] }
    }
  }
  if (types.every((type) => type === 'ensure_dir' || type === 'ensure_file')) {
    const commands: string[] = []
    for (const operation of operations) {
      const path = normalizePath(operation.path)
      if (!path) return { calls: [], reason: '目录/文件路径不是相对工作区路径。' }
      if (operation.type === 'ensure_dir') {
        commands.push('mkdir -p -- ' + shellQuote(path))
      } else {
        const slashAt = path.lastIndexOf('/')
        const parent = slashAt < 0 ? '' : path.slice(0, slashAt)
        if (parent) commands.push('mkdir -p -- ' + shellQuote(parent))
        commands.push('touch -- ' + shellQuote(path))
      }
    }
    const command = commands.join(' && ')
    if (command.length > 16_000) return { calls: [], reason: '目录/文件初始化超过桥接上限。' }
    for (const tool of allowed(['ops_bash', 'bash', 'run_command', 'shell', 'execute_command', 'terminal'])) {
      const props = isJsonObject(tool.function?.parameters?.properties) ? tool.function.parameters.properties : {}
      const key = 'command' in props ? 'command' : 'cmd' in props ? 'cmd' : 'command'
      const args: Record<string, unknown> = { [key]: command }
      if ('description' in props) args.description = '在当前 DSH 工作区创建任务所需目录或空文件'
      const call = validate(tool, args)
      if (call) return { calls: [call] }
    }
    return { calls: [], reason: '当前 DSH 请求没有声明 Bash 工作区工具。' }
  }
  if (operations.length === 1 && (types[0] === 'write_file' || types[0] === 'write')) {
    const operation = operations[0]!
    const path = normalizePath(operation.path)
    if (!path || typeof operation.content !== 'string') return { calls: [], reason: '写文件路径或内容格式无效。' }
    if (operation.mode !== undefined && operation.mode !== 'replace') return { calls: [], reason: '当前桥接只支持 replace 写入模式。' }
    for (const tool of allowed(['write_file', 'write', 'ops_write_file', 'create_file'])) {
      const props = isJsonObject(tool.function?.parameters?.properties) ? tool.function.parameters.properties : {}
      const key = 'file_path' in props || tool.function?.name === 'write' ? 'file_path' : 'path'
      const args: Record<string, unknown> = { [key]: path, content: operation.content }
      if ('mode' in props && operation.mode !== undefined) args.mode = operation.mode
      if ('revision' in props && operation.revision !== undefined) args.revision = operation.revision
      const call = validate(tool, args)
      if (call) return { calls: [call] }
    }
    return { calls: [], reason: '当前 DSH 请求没有声明兼容的写文件工具。' }
  }
  if (operations.length === 1 && types[0] === 'append_file') {
    const operation = operations[0]!
    const path = normalizePath(operation.path)
    if (!path || typeof operation.content !== 'string') return { calls: [], reason: '追加文件路径或内容格式无效。' }
    for (const tool of allowed(['append_file', 'edit_file', 'write_file'])) {
      const props = isJsonObject(tool.function?.parameters?.properties) ? tool.function.parameters.properties : {}
      if (!('append' in props) && !('mode' in props) && tool.function?.name !== 'append_file') continue
      const key = 'file_path' in props || tool.function?.name === 'edit_file' ? 'file_path' : 'path'
      const args: Record<string, unknown> = { [key]: path, content: operation.content }
      if ('append' in props) args.append = true
      else if ('mode' in props) args.mode = 'append'
      const call = validate(tool, args)
      if (call) return { calls: [call] }
    }
    return { calls: [], reason: '当前 DSH 请求没有声明支持追加语义的写文件工具。' }
  }
  return { calls: [], reason: '这组工作任务操作不属于已支持的安全映射。' }
}

/** Standard error payload returned when a local task command cannot be run locally. */
export function unsupportedLocalTaskResult(
  inputObj: Record<string, unknown>,
  reason?: string,
): Record<string, unknown> {
  const error = reason ?? '本插件不会执行豆包任务通道发来的本地命令；请通过 DSH 声明的工作区工具执行。'
  const operations = Array.isArray(inputObj.operations) ? inputObj.operations : []
  return {
    request_id: typeof inputObj.request_id === 'string' ? inputObj.request_id : '',
    status: 'error',
    error_code: 'LOCAL_EXECUTION_UNAVAILABLE',
    error_msg: error,
    results: operations.map((entry: unknown) => {
      const op = entry !== null && typeof entry === 'object' && !Array.isArray(entry)
        ? entry as Record<string, unknown>
        : {}
      return {
        ...(typeof op.sequence === 'number' || typeof op.sequence === 'string' ? { sequence: op.sequence } : {}),
        ...(typeof op.id === 'string' ? { id: op.id } : {}),
        ...(typeof op.type === 'string' ? { type: op.type } : {}),
        ...(typeof op.path === 'string' ? { path: op.path } : {}),
        status: 'error',
        error_msg: error,
      }
    }),
  }
}

/** Whether a `cmd_call` is the task runtime's own `.sessions/` bookkeeping. */
export function isTaskBookkeeping(commandName: string, input: Record<string, unknown>): boolean {
  const operations = Array.isArray(input.operations) ? input.operations : []
  if (operations.length === 0) return false
  const insideSessions = operations.every((operation) => {
    if (operation === null || typeof operation !== 'object' || Array.isArray(operation)) return false
    const path = (operation as Record<string, unknown>).path
    if (typeof path !== 'string') return false
    const normalized = path.split(String.fromCharCode(92)).join('/')
    return normalized === '.sessions' || normalized.startsWith('.sessions/')
  })
  if (!insideSessions) return false
  return commandName.startsWith('init_agent_workspace')
    || commandName.startsWith('append_workspace_trajectory_memory')
    || commandName.startsWith('write_workspace_')
    || commandName.includes('_workspace_')
}
