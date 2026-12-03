/**
 * Binary V8 structured-clone parser and menu JSON parsers for Doubao's
 * desktop cache (`IndexedDB` / `Preferences`) and HTTP `brief_list` endpoint.
 *
 * @module dsh-doubao-connect/infra/discovery/v8-cache-parser
 */
import {
  TASK_MODE_PREFIX,
  type DiscoveredEntry,
  type DoubaoModelRate,
  type DoubaoReasoningOption,
} from '../../domain/catalog/index.ts'

/** Read a LEB128 varint. Returns `[value, nextOffset]` or `undefined`. */
function readVarint(buf: Buffer, at: number): [number, number] | undefined {
  let result = 0
  let pos = at
  let bytes = 0
  for (;;) {
    if (pos >= buf.length) return undefined
    const byte: number | undefined = buf[pos]
    if (byte === undefined) return undefined
    result |= (byte & 0x7f) << (7 * bytes)
    pos += 1
    bytes += 1
    if ((byte & 0x80) === 0) break
    if (bytes > 4) return undefined
  }
  return [result >>> 0, pos]
}

/** Read a V8 structured-clone string at `at`. Returns `[value, nextOffset]`. */
function readV8String(buf: Buffer, at: number): [string, number] | undefined {
  const tag = buf[at]
  const sized = readVarint(buf, at + 1)
  if (sized === undefined) return undefined
  const [length, dataAt] = sized
  const end = dataAt + length
  if (length <= 0 || end > buf.length) return undefined
  if (tag === 0x22) return [buf.subarray(dataAt, end).toString('latin1'), end]
  if (tag === 0x63) return [buf.subarray(dataAt, end).toString('utf16le'), end]
  return undefined
}

/** Find the `name` property following `from` and decode its value. */
function readNameAfter(buf: Buffer, from: number, to: number): string | undefined {
  for (let i = from; i < to - 6; i++) {
    if (buf[i] !== 0x22) continue
    const sized = readVarint(buf, i + 1)
    if (sized === undefined) continue
    const [length, dataAt] = sized
    if (length !== 4 || dataAt + 4 > buf.length) continue
    if (buf.subarray(dataAt, dataAt + 4).toString('latin1') !== 'name') continue
    const value = readV8String(buf, dataAt + 4)
    if (value === undefined) return undefined
    const [name, next] = value
    if (next > to) return undefined
    return name
  }
  return undefined
}

export function looksLikeModelKey(value: string): boolean {
  return /^[\w.-]{1,64}$/.test(value)
}

export function looksLikeModelName(value: string): boolean {
  if (value.length < 2 || value.length > 40) return false
  if (!/[\u4e00-\u9fa5A-Za-z]/.test(value)) return false
  return !/^[a-z_]+$/.test(value) && !value.includes('http')
}

/** Parse one LevelDB value buffer for `(key, name)` pairs. */
export function parseCacheBuffer(buf: Buffer): DiscoveredEntry[] {
  const out = new Map<string, DiscoveredEntry>()
  const KEY = Buffer.from('model_item_key')
  let at = -1
  while ((at = buf.indexOf(KEY, at + 1)) !== -1) {
    const keyRead = readV8String(buf, at + KEY.length)
    if (keyRead === undefined) continue
    const [key, afterKey] = keyRead
    if (!looksLikeModelKey(key)) continue
    const name = readNameAfter(buf, afterKey, Math.min(buf.length, afterKey + 220))
    if (name === undefined || !looksLikeModelName(name)) continue
    if (!out.has(key)) {
      out.set(key, { key, name, taskOnly: name.startsWith(TASK_MODE_PREFIX) })
    }
  }
  return [...out.values()]
}

function rateOf(tagList: unknown): DoubaoModelRate | undefined {
  if (!Array.isArray(tagList)) return undefined
  for (const tag of tagList as Array<{ text?: unknown }>) {
    const text = typeof tag?.text === 'string' ? tag.text.trim() : ''
    if (text === '') continue
    return { text, kind: /^[\d.]+x$/i.test(text) ? 'ratio' : 'promo' }
  }
  return undefined
}

function reasoningOptionsOf(config: unknown): DoubaoReasoningOption[] | undefined {
  const options = (config as { option_list?: unknown } | null | undefined)?.option_list
  if (!Array.isArray(options)) return undefined
  const out: DoubaoReasoningOption[] = []
  for (const option of options as Array<{ level?: unknown; name?: unknown }>) {
    const level = typeof option?.level === 'number' ? option.level : undefined
    const name = typeof option?.name === 'string' ? option.name : undefined
    if (level === undefined || name === undefined || name === '') continue
    if (out.some((known) => known.level === level)) continue
    out.push({ level, name })
  }
  return out.length === 0 ? undefined : out
}

/** Parse `item_list` entries shared by Desktop Preferences cache and HTTP `brief_list`. */
export function parseMenuItems(items: unknown): DiscoveredEntry[] {
  if (!Array.isArray(items)) return []
  const out: DiscoveredEntry[] = []
  for (const item of items as Array<{
    model_item_key?: unknown
    name?: unknown
    default_mode?: unknown
    tag_list?: unknown
    reasoning_effort_config?: unknown
  }>) {
    const key = typeof item?.model_item_key === 'string' ? item.model_item_key : undefined
    const name = typeof item?.name === 'string' ? item.name : undefined
    if (key === undefined || name === undefined) continue
    if (!looksLikeModelKey(key) || !looksLikeModelName(name)) continue
    if (out.some((known) => known.key === key)) continue
    const mode = typeof item.default_mode === 'string' ? item.default_mode : undefined
    const rate = rateOf(item.tag_list)
    const reasoningOptions = reasoningOptionsOf(item.reasoning_effort_config)
    out.push({
      key,
      name,
      taskOnly: name.startsWith(TASK_MODE_PREFIX) || mode === '3',
      ...(mode === undefined ? {} : { mode }),
      ...(rate === undefined ? {} : { rate }),
      ...(reasoningOptions === undefined ? {} : { reasoningOptions }),
    })
  }
  return out
}

/** Parse Doubao's `POST /alice/slot/action_bar_v3/brief_list` JSON response. */
export function parseBriefListResponse(payload: unknown): DiscoveredEntry[] {
  const entries = (payload as {
    data?: {
      entry_list?: Array<{
        action_bar_key?: unknown
        active_switch_conf?: {
          menu_conf_v2?: { model_list?: { item_list?: unknown } }
          menu_conf?: { item_list?: unknown }
        }
      }>
    }
  } | null | undefined)?.data?.entry_list
  if (!Array.isArray(entries)) return []
  const out: DiscoveredEntry[] = []
  const seen = new Set<string>()
  const ordered = [
    ...entries.filter((entry) => entry?.action_bar_key === 'coco_deep_thinking'),
    ...entries.filter((entry) => entry?.action_bar_key !== 'coco_deep_thinking'),
  ]
  for (const entry of ordered) {
    const items =
      entry?.active_switch_conf?.menu_conf_v2?.model_list?.item_list ??
      entry?.active_switch_conf?.menu_conf?.item_list
    for (const parsed of parseMenuItems(items)) {
      if (!seen.has(parsed.key)) {
        seen.add(parsed.key)
        out.push(parsed)
      }
    }
  }
  return out
}

/** Parse `Default/Preferences` JSON text for `BriefListRequestCache` entries. */
export function parsePreferencesJson(raw: string): DiscoveredEntry[] {
  let cache: unknown
  try {
    const prefs = JSON.parse(raw) as {
      saman?: { local_storage_for_web?: Record<string, unknown> }
    }
    const bucket = prefs.saman?.local_storage_for_web?.['frontend-request-cache']
    if (typeof bucket !== 'string') return []
    cache = JSON.parse(bucket)
  } catch {
    return []
  }
  const root = cache as Record<string, unknown> | null
  if (root === null || typeof root !== 'object') return []
  const out: DiscoveredEntry[] = []
  const seen = new Set<string>()
  for (const cacheKey of Object.keys(root).filter((key) => key.includes('BriefListRequestCache'))) {
    const entry = root[cacheKey] as
      | {
          data?: {
            modeSelectData?: {
              menuConfV2?: { model_list?: { item_list?: unknown } }
              menuConf?: { item_list?: unknown }
            }
          }
        }
      | undefined
    const items =
      entry?.data?.modeSelectData?.menuConfV2?.model_list?.item_list ??
      entry?.data?.modeSelectData?.menuConf?.item_list
    for (const parsed of parseMenuItems(items)) {
      if (!seen.has(parsed.key)) {
        seen.add(parsed.key)
        out.push(parsed)
      }
    }
  }
  return out
}
