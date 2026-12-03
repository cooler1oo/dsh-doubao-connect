/**
 * Prompt-level tool calling contract, fence parsing, schema validation, and
 * call deduplication. Pure domain logic — zero Node I/O.
 *
 * @module dsh-doubao-connect/domain/tools/tool-emulation
 */

/** One inbound OpenAI tool definition, as pi-ai sends it. */
export interface InboundTool {
  type?: string
  function?: {
    name?: string
    description?: string
    parameters?: Record<string, unknown>
  }
}

/** A tool call the model asked for. */
export interface EmulatedToolCall {
  id: string
  name: string
  /** JSON string, because that is the OpenAI wire shape. */
  arguments: string
}

/** The fence the model is told to use, and that we parse back. */
export const TOOL_FENCE_LANGUAGE = 'doubao-tool'

const FENCE_RE = new RegExp(
  `^\\s*\`\`\`\\s*${TOOL_FENCE_LANGUAGE}\\s*\\r?\\n([\\s\\S]*?)\\r?\\n\\s*\`\`\`\\s*`,
  'm',
)

const JSON_FENCE_RE = /(?:^|\r?\n)\s*```\s*json\s*\r?\n([\s\S]*?)\r?\n\s*```\s*/gi

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Render the tool contract appended to the prompt. */
export function buildToolContract(tools: readonly InboundTool[]): string {
  const usable = tools
    .filter((tool) => tool.type === 'function')
    .map((tool) => tool.function?.name)
    .filter((name): name is string => typeof name === 'string' && name !== '')
  if (usable.length === 0) return ''
  const lines = tools
    .filter((tool) => tool.type === 'function' && typeof tool.function?.name === 'string')
    .map((tool) => {
      const fn = tool.function
      const schema = fn?.parameters === undefined ? '' : ` — 参数: ${JSON.stringify(fn.parameters)}`
      const desc = fn?.description === undefined ? '' : ` — ${fn.description}`
      return `- ${fn?.name}${desc}${schema}`
    })
  return [
    '',
    '',
    '你是执行型助手，只能通过本次 DSH 请求明确列出的工具操作当前工作区。可用工具：',
    ...lines,
    '',
    '需要调用工具时，可先用一句话告诉用户当前要做的步骤，然后输出一个代码围栏，语言标记为 ' + TOOL_FENCE_LANGUAGE + '，' +
      '围栏内放恰好一个 JSON 对象：{"name":"<工具名>","arguments":{...}}。',
    '只调用上面的工具名，不要伪造工具或绕过 DSH 权限。执行结果会以 [tool result] 开头的消息回给你，然后你继续推进。',
    '向用户显示简短进度与操作结果，不输出隐藏的逐步思维链。',
    '',
    '硬性规则：',
    '- 需要文件操作时，先用一句简短进度说明，再调用工具；不要长篇计划或贴代码让用户手工执行。',
    '- 严禁在回复里声称「已完成」「已修改」——除非你真的执行了工具调用并收到 [tool result]。没有结果就等于没做。',
    '- 不要把修改后的代码贴给用户让他自己粘贴；直接调用工具去改。',
    '- 一次只调用一个工具；JSON 必须严格合法（双引号、无注释、无尾逗号）。',
    '- 不要重复刚刚已经做过的调用。',
    '- 每次修改文件之后，先重新读取该文件，再决定下一步；不要凭记忆连续拼接多次改动。',
    '- 全部完成后，用下列格式说明你做了什么（不要只说「已修改」）：',
    '  **改了哪个文件** → 具体改了什么（哪个函数/哪一行），为什么这么改。',
    '  报告新增/删除行数时，必须引用工具结果中的 diff 或统计；没有数据就明确写「工具未提供」，不能估算。',
    '  如果有多处改动，逐条列出。',
  ].join('\n')
}

/** Split a model reply into tool calls and the text the user should see. */
export function parseToolCalls(
  text: string,
  declaredTools: readonly InboundTool[],
  makeId: (index: number) => string = (i) => 'call_' + Date.now() + '_' + i,
): { calls: EmulatedToolCall[]; text: string; rejectedCalls: boolean } {
  const calls: EmulatedToolCall[] = []
  let rejectedCalls = false
  let rest = text
  for (;;) {
    const match = FENCE_RE.exec(rest)
    if (match === null) break
    const raw = (match[1] ?? '').trim()
    rest = (rest.slice(0, match.index) + rest.slice(match.index + match[0].length)).trim()
    const parsed = parseCallJsonList(raw, false, declaredTools)
    rejectedCalls ||= parsed.rejected
    for (const call of parsed.calls) calls.push({ id: makeId(calls.length), ...call })
  }
  if (calls.length === 0 && rest.includes('```')) {
    rest = rest.replace(JSON_FENCE_RE, (fullMatch, body: string) => {
      const parsed = parseCallJsonList((body ?? '').trim(), true, declaredTools)
      if (parsed.calls.length === 0 && !parsed.rejected) return fullMatch
      rejectedCalls ||= parsed.rejected
      for (const call of parsed.calls) calls.push({ id: makeId(calls.length), ...call })
      return ''
    }).trim()
  }
  const cleanText = rejectedCalls
    ? [rest, '工具调用未执行：调用未在本次 DSH 工具列表中，或参数不符合声明。'].filter(Boolean).join('\n\n')
    : rest
  return { calls: dedupeCalls(calls), text: cleanText, rejectedCalls }
}

function parseCallJsonList(
  raw: string,
  strictKeys: boolean,
  declaredTools: readonly InboundTool[],
): { calls: Array<{ name: string; arguments: string }>; rejected: boolean } {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return { calls: [], rejected: !strictKeys }
  }
  const items = Array.isArray(value) ? value : [value]
  const calls: Array<{ name: string; arguments: string }> = []
  let rejected = false
  for (const item of items) {
    const single = parseSingleCallObject(item, strictKeys)
    if (single === undefined) {
      rejected ||= !strictKeys
      continue
    }
    const declared = declaredTools.find((tool) => tool.type === 'function' && tool.function?.name === single.name)
    if (declared === undefined) {
      rejected = true
      continue
    }
    let args: unknown
    try {
      args = JSON.parse(single.arguments)
    } catch {
      rejected = true
      continue
    }
    if (!isJsonObject(args) || !matchesDeclaredSchema(declared.function?.parameters, args)) {
      rejected = true
      continue
    }
    calls.push({ name: single.name, arguments: JSON.stringify(args) })
  }
  return { calls, rejected }
}

function parseSingleCallObject(
  value: unknown,
  strictKeys = false,
): { name: string; arguments: string } | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const outer = value as Record<string, unknown>
  const record =
    outer.function !== null && typeof outer.function === 'object' && !Array.isArray(outer.function)
      ? (outer.function as Record<string, unknown>)
      : outer
  if (strictKeys && !('name' in record && ('arguments' in record || 'params' in record))) {
    return undefined
  }
  const name = record.name ?? record.tool ?? record.function
  if (typeof name !== 'string' || name === '') return undefined
  const args = record.arguments ?? record.params ?? record.input ?? {}
  let parsedArgs: unknown = args
  if (typeof args === 'string') {
    try {
      parsedArgs = JSON.parse(args)
    } catch {
      return undefined
    }
  }
  if (!isJsonObject(parsedArgs)) return undefined
  return { name, arguments: JSON.stringify(parsedArgs) }
}

function matchesDeclaredSchema(schema: Record<string, unknown> | undefined, value: unknown, depth = 0): boolean {
  if (schema === undefined) return isJsonObject(value)
  if (depth > 24) return false

  const typeMatches = (type: unknown): boolean => {
    if (typeof type !== 'string') return true
    switch (type) {
      case 'object': return isJsonObject(value)
      case 'array': return Array.isArray(value)
      case 'string': return typeof value === 'string'
      case 'number': return typeof value === 'number' && Number.isFinite(value)
      case 'integer': return typeof value === 'number' && Number.isInteger(value)
      case 'boolean': return typeof value === 'boolean'
      case 'null': return value === null
      default: return false
    }
  }

  const type = schema.type
  if (Array.isArray(type) ? !type.some(typeMatches) : !typeMatches(type)) return false
  if ('const' in schema && !jsonDeepEqual(value, schema.const)) return false
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => jsonDeepEqual(value, candidate))) return false

  if (isJsonObject(value)) {
    const properties = isJsonObject(schema.properties) ? schema.properties : {}
    const required = Array.isArray(schema.required) ? schema.required : []
    if (required.some((key) => typeof key !== 'string' || !(key in value))) return false
    if (typeof schema.minProperties === 'number' && Object.keys(value).length < schema.minProperties) return false
    if (typeof schema.maxProperties === 'number' && Object.keys(value).length > schema.maxProperties) return false
    for (const [key, child] of Object.entries(value)) {
      if (key in properties) {
        const childSchema = properties[key]
        if (isJsonObject(childSchema) && !matchesDeclaredSchema(childSchema, child, depth + 1)) return false
      } else if (schema.additionalProperties === false) {
        return false
      } else if (isJsonObject(schema.additionalProperties) && !matchesDeclaredSchema(schema.additionalProperties, child, depth + 1)) {
        return false
      }
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return false
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return false
    if (isJsonObject(schema.items) && value.some((item) => !matchesDeclaredSchema(schema.items as Record<string, unknown>, item, depth + 1))) return false
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) return false
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) return false
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) return false
    if (typeof schema.maximum === 'number' && value > schema.maximum) return false
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) return false
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) return false
  }
  if (Array.isArray(schema.allOf) && !schema.allOf.every((part) => !isJsonObject(part) || matchesDeclaredSchema(part, value, depth + 1))) return false
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((part) => isJsonObject(part) && matchesDeclaredSchema(part, value, depth + 1))) return false
  if (Array.isArray(schema.oneOf) && schema.oneOf.filter((part) => isJsonObject(part) && matchesDeclaredSchema(part, value, depth + 1)).length !== 1) return false
  return true
}

function jsonDeepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => jsonDeepEqual(value, right[index]))
  }
  if (isJsonObject(left) && isJsonObject(right)) {
    const leftKeys = Object.keys(left).sort()
    const rightKeys = Object.keys(right).sort()
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key, index) => key === rightKeys[index] && jsonDeepEqual(left[key], right[key]))
  }
  return false
}

/** Drop calls repeated within the same reply. */
export function dedupeCalls(calls: readonly EmulatedToolCall[]): EmulatedToolCall[] {
  const seen = new Set<string>()
  const out: EmulatedToolCall[] = []
  for (const call of calls) {
    const key = `${call.name}\u0000${call.arguments}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(call)
  }
  return out
}

/** Fold a tool result into the flattened prompt. */
export function toolResultAsText(name: string | undefined, content: unknown): string {
  const body = typeof content === 'string' ? content : JSON.stringify(content ?? '')
  return `[tool result] ${name === undefined ? '' : `${name}: `}${body}`
}
