/**
 * Pure block collector for Doubao SSE frames: separates answer text,
 * deep-thinking reasoning (`block_type: 10040` + children), and generated
 * creation images (`block_type: 2074`). Zero Node I/O.
 *
 * @module dsh-doubao-connect/domain/wire/block-collector
 */
import { CREATION_BLOCK_TYPE } from '../catalog/index.ts'
import type { DoubaoImage } from './types.ts'

export const THINKING_BLOCK_TYPE = 10040

const PLACEHOLDER_THINKING_TITLE_RE =
  /^(?:正在思考(?:中)?|思考中|已(?:完成)?(?:深度)?思考(?:\s*[（(].*[)）])?|深度思考(?:中)?|思考完成|正在(?:生成图片|生图)|已完成(?:图片生成|生图)|thinking|thought)(?:[.。…]+)?$/i

function nonPlaceholderTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '' || PLACEHOLDER_THINKING_TITLE_RE.test(trimmed)) return undefined
  return trimmed
}

function trailingNewlineCount(text: string, fallback = 0): number {
  if (text === '') return fallback
  if (/(?:\r?\n){2}$/.test(text)) return 2
  if (/\r?\n$/.test(text)) return 1
  return 0
}

export interface BlockCollectState {
  thinkingIds: Set<string>
  activeTarget?: 'thinking' | 'answer'
  lastTitles?: Map<string, string>
  seenTitles?: Set<string>
  lastSummaries?: Map<string, string>
  hasFullThinkingText?: boolean
  sawThinkingBlock?: boolean
  hasEmittedThinking?: boolean
  trailingNewlines?: number
}

export function createBlockCollectState(): BlockCollectState {
  return {
    thinkingIds: new Set<string>(),
    lastTitles: new Map<string, string>(),
    seenTitles: new Set<string>(),
    lastSummaries: new Map<string, string>(),
    hasFullThinkingText: false,
    sawThinkingBlock: false,
    hasEmittedThinking: false,
    trailingNewlines: 2,
  }
}

function pushThinkingPiece(
  state: BlockCollectState,
  into: { thinking: string[] },
  piece: string,
  discrete: boolean,
): void {
  if (piece === '') return
  if (!discrete) {
    into.thinking.push(piece)
    state.hasEmittedThinking = true
    state.trailingNewlines = trailingNewlineCount(piece, state.trailingNewlines ?? 0)
    return
  }
  const nl = state.trailingNewlines ?? 0
  const prefix = !state.hasEmittedThinking ? '' : nl >= 2 ? '' : nl === 1 ? '\n' : '\n\n'
  const out = `${prefix}${piece}`
  into.thinking.push(out)
  state.hasEmittedThinking = true
  state.trailingNewlines = trailingNewlineCount(out, nl)
}

function toDoubaoImage(raw: unknown): DoubaoImage | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const creation = raw as Record<string, unknown>
  const image = creation.image as Record<string, unknown> | undefined
  if (image === undefined) return undefined
  const pick = (key: string): { url: string; width?: unknown; height?: unknown } | undefined => {
    const value = image[key]
    if (typeof value !== 'object' || value === null) return undefined
    const url = (value as { url?: unknown }).url
    if (typeof url !== 'string' || url === '') return undefined
    return value as { url: string; width?: unknown; height?: unknown }
  }
  const best = pick('image_ori_raw') ?? pick('image_ori') ?? pick('image_preview') ?? pick('image_thumb')
  if (best === undefined) return undefined
  const taskId = typeof creation.id === 'string'
    ? creation.id
    : typeof creation.id === 'number'
      ? String(creation.id)
      : undefined
  const out: DoubaoImage = { url: best.url }
  if (taskId !== undefined) out.taskId = taskId
  if (typeof image.key === 'string') out.key = image.key
  if (typeof best.width === 'number') out.width = best.width
  if (typeof best.height === 'number') out.height = best.height
  return out
}

/** Collect answer text, thinking text, and creation images separated by block ownership. */
export function collectBlocks(
  node: unknown,
  into: { answer: string[]; thinking: string[]; images?: DoubaoImage[] },
  thinkingIdsOrState: Set<string> | BlockCollectState,
  depth = 0,
): void {
  const state: BlockCollectState = thinkingIdsOrState instanceof Set
    ? { thinkingIds: thinkingIdsOrState }
    : thinkingIdsOrState
  const thinkingIds = state.thinkingIds

  if (Array.isArray(node)) {
    for (const item of node) collectBlocks(item, into, state, depth)
    return
  }
  if (node === null || typeof node !== 'object') return
  const record = node as Record<string, unknown>

  const blockType = record.block_type
  if (typeof blockType === 'number') {
    const blockId = typeof record.block_id === 'string' && record.block_id !== ''
      ? record.block_id
      : undefined
    const parentId = typeof record.parent_id === 'string' ? record.parent_id : ''
    const isThinking = blockType === THINKING_BLOCK_TYPE
      || (parentId !== '' && thinkingIds.has(parentId))

    if (blockType === THINKING_BLOCK_TYPE && blockId !== undefined) {
      thinkingIds.add(blockId)
    }

    if (blockType === CREATION_BLOCK_TYPE) {
      state.activeTarget = 'answer'
      if (into.images !== undefined) {
        const content = record.content as { creation_block?: { creations?: unknown } } | undefined
        const creations = content?.creation_block?.creations
        if (Array.isArray(creations)) {
          for (const raw of creations) {
            const image = toDoubaoImage(raw)
            if (image !== undefined) into.images.push(image)
          }
        }
      }
    }

    const content = record.content as {
      text_block?: { text?: unknown; summary?: unknown }
      thinking_block?: {
        streaming_title?: unknown
        finish_title?: unknown
        unfold_streaming_title?: unknown
        cot_ui_style?: unknown
        empty_disable_click?: unknown
      }
    } | undefined

    const thinkingBlock = content?.thinking_block
    const text = content?.text_block?.text
    const summary = content?.text_block?.summary

    if (isThinking) {
      if (
        thinkingBlock !== undefined
        && typeof thinkingBlock === 'object'
        && thinkingBlock !== null
        && thinkingBlock.empty_disable_click !== true
      ) {
        const isSummaryStyle = thinkingBlock.cot_ui_style === 'summary'
        if (!state.hasFullThinkingText || isSummaryStyle) {
          const title = nonPlaceholderTitle(thinkingBlock.finish_title)
            ?? nonPlaceholderTitle(thinkingBlock.unfold_streaming_title)
            ?? nonPlaceholderTitle(thinkingBlock.streaming_title)
          if (title !== undefined) {
            state.sawThinkingBlock = true
            state.seenTitles ??= new Set<string>()
            state.lastTitles ??= new Map<string, string>()
            const titleKey = blockId ?? '__thinking_title__'
            if (!state.seenTitles.has(title) && state.lastTitles.get(titleKey) !== title) {
              state.seenTitles.add(title)
              state.lastTitles.set(titleKey, title)
              pushThinkingPiece(state, into, `${title}\n\n`, true)
            }
          }
        }
      }

      if (typeof text === 'string' && text !== '') {
        state.hasFullThinkingText = true
        state.sawThinkingBlock = true
        pushThinkingPiece(state, into, text, false)
      } else if (typeof summary === 'string' && summary.trim() !== '') {
        const trimmedSummary = summary.trim()
        if (!PLACEHOLDER_THINKING_TITLE_RE.test(trimmedSummary)) {
          state.sawThinkingBlock = true
          state.seenTitles ??= new Set<string>()
          state.lastSummaries ??= new Map<string, string>()
          const summaryKey = blockId ?? (parentId !== '' ? `${parentId}:summary` : '__thinking_summary__')
          const prev = state.lastSummaries.get(summaryKey) ?? ''
          if (prev === '' && state.seenTitles.has(trimmedSummary)) {
            state.lastSummaries.set(summaryKey, summary)
          } else if (summary !== prev) {
            state.lastSummaries.set(summaryKey, summary)
            if (prev !== '' && summary.startsWith(prev)) {
              pushThinkingPiece(state, into, summary.slice(prev.length), false)
            } else {
              state.seenTitles.add(trimmedSummary)
              pushThinkingPiece(state, into, summary, true)
            }
          }
        }
      }

      if (typeof text === 'string' && text !== '' && record.is_finish !== true) {
        state.activeTarget = 'thinking'
      } else if (blockType !== THINKING_BLOCK_TYPE && record.is_finish !== true) {
        state.activeTarget = 'thinking'
      } else if (blockType === THINKING_BLOCK_TYPE && state.activeTarget === undefined && record.is_finish !== true) {
        state.activeTarget = 'thinking'
      }
    } else {
      if (typeof text === 'string' && text !== '') into.answer.push(text)
      if (content?.text_block !== undefined) state.activeTarget = 'answer'
    }
  } else if (
    typeof record.text === 'string'
    && record.text !== ''
    && !('content_block' in record)
    && !('message' in record)
    && (typeof record.id === 'string' || (depth === 0 && !('block_type' in record) && !('icon_url' in record)))
  ) {
    const isThinkingDelta = typeof record.id === 'string'
      ? thinkingIds.has(record.id)
      : state.activeTarget === 'thinking'
    if (isThinkingDelta) {
      state.sawThinkingBlock = true
      pushThinkingPiece(state, into, record.text, false)
    } else {
      into.answer.push(record.text)
    }
    return
  }

  for (const value of Object.values(record)) collectBlocks(value, into, state, depth + 1)
}

/** Read the model identifier the server actually used for a reply. */
export function extractModel(payload: unknown): string | undefined {
  const seen = new Set<string>()
  const walk = (node: unknown): string | undefined => {
    if (node === null || typeof node !== 'object') return undefined
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = walk(item)
        if (found) return found
      }
      return undefined
    }
    const record = node as Record<string, unknown>
    for (const key of ['model', 'model_name', 'model_id', 'llm_model_type', 'model_type']) {
      const value = record[key]
      if (typeof value === 'string' && value && !seen.has(value)) {
        seen.add(value)
        return value
      }
      if (typeof value === 'number' && value) {
        const text = String(value)
        if (!seen.has(text)) { seen.add(text); return text }
      }
    }
    for (const value of Object.values(record)) {
      const found = walk(value)
      if (found) return found
    }
    return undefined
  }
  return walk(payload)
}

export function extractThinking(payload: unknown): boolean {
  const record = payload as { message?: { ext?: unknown }; ext?: unknown } | null
  const ext = record?.message?.ext ?? record?.ext
  if (ext && typeof ext === 'object') {
    const useDeepThink = (ext as Record<string, unknown>).use_deep_think
    if (useDeepThink === '1' || useDeepThink === 1) return true
    if (typeof useDeepThink === 'string' && useDeepThink !== '' && useDeepThink !== '0') return true
  }
  return false
}

/** Join the opening STREAM_MSG_NOTIFY text and subsequent STREAM_CHUNK deltas. */
export function assembleReplyText(notifyText: string, chunkText: string): string {
  if (notifyText === '') return chunkText
  if (chunkText === '') return notifyText
  return chunkText.startsWith(notifyText) ? chunkText : notifyText + chunkText
}
