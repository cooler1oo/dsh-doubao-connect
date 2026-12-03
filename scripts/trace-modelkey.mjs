/**
 * Static trace of `modelKey` from the CLI flag to the wire.
 *
 * No network, no credentials, no Doubao. It parses each source file across the
 * four-layer architecture, extracts the real function bodies, and checks that
 * `modelKey` / `model.id` reaches `option.conversation_init_ext.model_item_key`,
 * `option.model_config.model_item_key`, and
 * `option.aggregate_params.model_item_key` without being dropped, renamed or
 * coerced on the way.
 *
 * Usage: node scripts/trace-modelkey.mjs   (run from the project root)
 */
import { readFileSync } from 'node:fs'

const FILES = {
  'cli-probe.ts': 'src/app/cli/cli-probe.ts',
  'default-client.ts': 'src/infra/upstream/default-client.ts',
  'upstream-transport.ts': 'src/infra/upstream/upstream-transport.ts',
  'request-body.ts': 'src/domain/wire/request-body.ts',
  'static-catalog.ts': 'src/domain/catalog/static-catalog.ts',
  'model-registry.ts': 'src/domain/catalog/model-registry.ts',
  'reasoning.ts': 'src/domain/catalog/reasoning.ts',
  'turn-types.ts': 'src/app/turn/turn-types.ts',
  'turn-executor.ts': 'src/app/turn/turn-executor.ts',
  'loopback-shim.ts': 'src/app/shim/loopback-shim.ts',
  'doubao-adapter.ts': 'src/app/adapter/doubao-adapter.ts',
}

const src = Object.fromEntries(
  Object.entries(FILES).map(([name, path]) => [name, readFileSync(path, 'utf8')]),
)

let failures = 0
const ok = (cond, label, detail) => {
  if (!cond) failures++
  console.log(`${cond ? '  PASS' : '  FAIL'}  ${label}${detail ? '\n          ' + detail : ''}`)
}

/**
 * Extract the source of `function name(...) ... { ... }`.
 */
function bodyOf(text, name) {
  const start = text.search(new RegExp(`function\\s+${name}\\b`))
  if (start < 0) return null
  const paren = text.indexOf('(', start)
  if (paren < 0) return null
  let depth = 0
  let i = paren
  for (; i < text.length; i++) {
    const c = text[i]
    if (c === '"' || c === "'" || c === '`') { i = skipString(text, i); continue }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') { if (--depth === 0) break }
  }
  if (depth !== 0) return null
  let j = i + 1
  while (j < text.length) {
    const c = text[j]
    if (c === '"' || c === "'" || c === '`') { j = skipString(text, j) + 1; continue }
    if (c === '{') break
    if (c === ';') return null
    j++
  }
  let open = j
  while (open < text.length) {
    let d = 0
    let k = open
    for (; k < text.length; k++) {
      const ch = text[k]
      if (ch === '"' || ch === "'" || ch === '`') { k = skipString(text, k); continue }
      if (ch === '{') d++
      else if (ch === '}') { d--; if (d === 0) break }
      else if (ch === ';' && d === 0) return null
    }
    let after = k + 1
    while (after < text.length && /\s/.test(text[after])) after++
    if (text[after] === '{') {
      open = after
      continue
    }
    return text.slice(open, k + 1)
  }
  return null
}

/** Index of the closing quote for the literal starting at `i`. */
function skipString(text, i) {
  const quote = text[i]
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === '\\') { j++; continue }
    if (text[j] === quote) return j
    if (quote !== '`' && text[j] === '\n') return j
  }
  return text.length - 1
}

console.log('\n=== 1. cli-probe: flag -> streamChat argument ===')
{
  const text = src['cli-probe.ts']
  ok(/arg === '--model'/.test(text), 'CLI accepts --model')
  ok(/options\.modelKey\s*=\s*argv\[\+\+i\]/.test(text), 'flag value is stored on options.modelKey')
  const call = text.slice(text.indexOf('await streamChat('))
  ok(/modelKey: options\.modelKey/.test(call), 'passes modelKey into streamChat()')
  ok(!/modelKey: requestedModel\.id/.test(call),
    'passes the RAW flag value, not a catalog-normalised id')
  ok(/\.\.\.options\.modelKey === undefined \? \{\} : \{ modelKey: options\.modelKey \}/.test(call),
    'key is omitted (not set to undefined) when absent')
}

console.log('\n=== 2. streamChat & UpstreamTransport: option -> buildChatBody ===')
{
  const body = bodyOf(src['default-client.ts'], 'streamChat')
  ok(body !== null, 'streamChat body located in default-client.ts')
  if (body) {
    ok(/defaultTransport\.sendTurn\(lease, defaultSession, prompt, options\)/.test(body),
      'forwards the whole options object unchanged into UpstreamTransport.sendTurn')
    ok(!/modelKey\s*[:=]\s*['"]/.test(body), 'does not hardcode a modelKey inside streamChat')
  }
  const transport = src['upstream-transport.ts']
  ok(/buildChatBody\(\s*prompt,\s*(?:options|\{\s*\.\.\.options),/.test(transport),
    'UpstreamTransport.sendOnce forwards options unchanged into buildChatBody')
}

console.log('\n=== 3. buildChatBody: option -> all model_item_key mirrors ===')
{
  const body = bodyOf(src['request-body.ts'], 'buildChatBody')
  ok(body !== null, 'buildChatBody body located in request-body.ts')
  if (body) {
    ok(/findDoubaoModel\(options\.modelKey\)/.test(body),
      'resolves the key through findDoubaoModel(options.modelKey)')
    ok(!/Number\(options\.modelKey\)|parseInt\(.*modelKey/.test(body),
      'never coerces modelKey to a number (slugs would be lost)')
    const matches = body.match(/model_item_key: model\.id/g) || []
    ok(matches.length === 3,
      'writes model_item_key in all 3 mirrors (conversation_init_ext, model_config, aggregate_params)',
      matches.join('\n          '))
    ok(/conversation_init_ext: \{[^}]*model_item_key: model\.id/.test(body),
      'mirror 1 lives in option.conversation_init_ext')
    ok(/model_config: \{[^}]*model_item_key: model\.id/.test(body),
      'mirror 2 lives in option.model_config')
    ok(/aggregate_params: \{[\s\S]*?model_item_key: model\.id/.test(body),
      'mirror 3 lives in option.aggregate_params')
    ok(/reasoning_effort: level\.level/.test(body), 'reasoning_effort written as a number')
    ok(/reasoning_effort: String\(level\.level\)/.test(body), 'reasoning_effort written as a string too')
    ok(/need_deep_think: needDeepThink/.test(body) && /use_deep_think: String\(needDeepThink\)/.test(body),
      'need_deep_think mirrors ext.use_deep_think')
  }
}

console.log('\n=== 4. catalog & reasoning: key round-trip is lossless ===')
{
  const staticText = src['static-catalog.ts']
  const block = bodyOf(staticText, 'buildStaticModels') ?? ''
  const entries = [...block.matchAll(/\{\s*id:\s*(?:'([^']+)'|(DOUBAO_IMAGE_MODEL_ID)),\s*name:\s*(?:'([^']+)'|(imageModelName))([^}]*)\}/g)]
    .map((m) => ({
      id: m[1] ?? m[2],
      name: m[3] ?? m[4],
      badge: (m[5].match(/badge: '([^']+)'/) || [])[1],
    }))
  ok(entries.length === 6, 'static catalog has the six published entries', entries.map((e) => `${e.id}=${e.name}`).join(', '))
  for (const key of ['0', '3', 'seed-lite-7b', '5', '9', 'DOUBAO_IMAGE_MODEL_ID']) {
    ok(entries.some((e) => e.id === key), `catalog carries id "${key}" verbatim`)
  }
  ok(entries[0]?.id === '0' && entries[0]?.name === '豆包 快速',
    '「豆包 快速」 leads the list (it is the chat-mode default)',
    `first entry is ${entries[0]?.id}=${entries[0]?.name}`)
  ok(/DOUBAO_DEFAULT_MODEL_ID = '0'/.test(staticText), 'the default model is the chat-mode default "0"')

  const regText = src['model-registry.ts']
  const fn = bodyOf(regText, 'findDoubaoModel')
  ok(fn !== null && /models\.find\(\(model\) => model\.id === id\)/.test(fn),
    'findDoubaoModel matches on exact id')
  ok(fn !== null && !/Number\(|parseInt/.test(fn), 'findDoubaoModel does not numericise the id')

  const reasoningText = src['reasoning.ts']
  const levels = [...reasoningText.matchAll(/id: '(low|mid|high)',\s*name: '[^']+',\s*level: (\d+),\s*verified: (\w+)/g)]
    .map((m) => ({ id: m[1], level: Number(m[2]), verified: m[3] === 'true' }))
  ok(levels.length === 3, 'three verified base reasoning levels', JSON.stringify(levels))
  ok(levels.every((l) => l.verified), 'all three base levels are verified')
  ok(JSON.stringify(levels.map((l) => l.level)) === '[3,4,5]', 'base levels are 3 / 4 / 5', JSON.stringify(levels.map((l) => l.level)))

  const resolveFn = bodyOf(reasoningText, 'resolveReasoningLevel')
  ok(resolveFn !== null, 'resolveReasoningLevel() located in domain/catalog/reasoning.ts')
  if (resolveFn) {
    ok(/norm === 'medium' \|\| norm === 'mid'/.test(resolveFn),
      'resolveReasoningLevel maps OpenAI "medium" onto Doubao 中 (mid)')
  }
  const ndt = bodyOf(reasoningText, 'needDeepThinkValue')
  ok(ndt !== null && /DEEP_THINK_ON/.test(ndt) && /DEEP_THINK_OFF/.test(ndt),
    'needDeepThinkValue switches between DEEP_THINK_ON and DEEP_THINK_OFF')
}

console.log('\n=== 5. TurnExecutor & turn-types: inbound request -> upstream call ===')
{
  const typesText = src['turn-types.ts']
  ok(/model\?: string/.test(typesText), 'InboundChatRequest parses an inbound `model` field')
  const resolver = bodyOf(typesText, 'requestOptions')
  ok(resolver !== null, 'requestOptions() resolver located in turn-types.ts')
  if (resolver) {
    ok(/resolveModelRequest\(/.test(resolver), 'requestOptions delegates to domain resolveModelRequest()')
    ok(!/Number\(|parseInt/.test(resolver), 'resolver does not numericise the model id')
  }

  const execText = src['turn-executor.ts']
  ok(/export class TurnExecutor\b/.test(execText), 'TurnExecutor class located in turn-executor.ts')
  ok(/const selectedOptions = requestOptions\(parsed, live\)/.test(execText),
    'TurnExecutor resolves inbound options through requestOptions(parsed, live)')
  ok(/\.\.\.selectedOptions/.test(execText),
    'TurnExecutor forwards selectedOptions into baseUpstreamOptions')
  const sendSites = [...execText.matchAll(/this\.transport\.sendTurn\(/g)].length
  ok(sendSites === 2, 'TurnExecutor has 2 transport.sendTurn() call sites (primary + 710020202 retry)', String(sendSites))
  ok(/await lease\.waitRetryDelay\(\)/.test(execText),
    'TurnExecutor throttles before its 710020202 retry via lease.waitRetryDelay()')
}

console.log('\n=== 6. adapter & reasoning: picker level names vs Doubao ids ===')
{
  const adapterText = src['doubao-adapter.ts']
  ok(/thinkingLevelMap/.test(adapterText), 'doubao-adapter imports and uses domain thinkingLevelMap')
  const fn = bodyOf(src['reasoning.ts'], 'thinkingLevelMap')
  ok(fn !== null, 'thinkingLevelMap body located in domain/catalog/reasoning.ts')
  if (fn) {
    ok(/low: pick\(0\)/.test(fn) && /medium: pick\(1\)/.test(fn) && /high: pick\(2\)/.test(fn),
      'thinkingLevelMap maps low/medium/high onto declared ladder rungs')
  }
}

console.log('\n=== 7. no false model echo (regression guard) ===')
{
  const shimText = src['loopback-shim.ts']
  ok(!/^\s*model:\s*parsed\.model/m.test(shimText),
    '`parsed.model` is never assigned to the OpenAI `model` field',
    'REGRESSION: the false echo is back')
  ok(!/model:\s*parsed\.model\s*\?\?\s*'doubao'/.test(shimText),
    "the old `?? 'doubao'` placeholder fallback is gone")
  ok(/requested_model:\s*turn\.requestedModel/.test(shimText),
    'loopback-shim carries requested_model from TurnExecutor')

  const desc = bodyOf(src['turn-types.ts'], 'describeRequestedModel')
  ok(desc !== null, 'describeRequestedModel() exists in turn-types.ts')
  if (desc) {
    ok(/findDoubaoModel\(key\)\.name/.test(desc), 'it returns the human-readable NAME, not the raw key')
    ok(/unknown: true/.test(desc), 'an unrecognised key is flagged rather than silently renamed')
  }
  ok(/requestedModel:\s*describeRequestedModel\(parsed\.model, live\)/.test(src['turn-executor.ts']),
    'TurnExecutor populates requestedModel via describeRequestedModel(parsed.model, live)')
}

console.log('\n=== 8. mode_id vs model_item_key do not share a variable ===')
{
  const up = src['request-body.ts']
  ok(/CHAT_AGENT_MODE/.test(up), 'the chat/office switch is named CHAT_AGENT_MODE, not mode_id')
  ok(!/modelKey\s*=\s*String\(/.test(up), 'a model key is never derived from the agent mode')
  ok(!/mode_id/.test(src['loopback-shim.ts']), 'the shim does not invent a mode_id either')
  ok(!/mode_id/.test(src['turn-executor.ts']), 'TurnExecutor does not invent a mode_id either')
}

console.log(failures === 0 ? '\nALL CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`)
process.exit(failures === 0 ? 0 : 1)
