/**
 * Pure reasoning-effort level resolution and thinking-level ladder rules.
 *
 * Single source of truth for translating between:
 *   - DSH / pi-ai OpenAI spellings (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`)
 *   - Doubao catalog ids (`low`, `mid`, `high`, `xhigh`, `max`)
 *   - Bare decimal ordinals from per-model menus (e.g. `'8'` for 自动「中」)
 *
 * Zero Node I/O.
 *
 * @module dsh-doubao-connect/domain/catalog/reasoning
 */
import type { DoubaoModelInfo } from './static-catalog.ts'

/** Canonical Doubao reasoning level id (named rung or bare decimal ordinal). */
export type DoubaoReasoningLevelId = 'low' | 'mid' | 'high' | 'xhigh' | 'max' | (string & {})

/** A reasoning-effort level on Doubao's wire scale (`reasoning_effort`). */
export interface DoubaoReasoningLevel {
  id: DoubaoReasoningLevelId
  name: string
  /** The ordinal sent as `reasoning_effort`. */
  level: number
  /** True when `level` was observed on a real request. */
  verified: boolean
}

/** Result of resolving any inbound reasoning-effort spelling. */
export interface ResolvedReasoningLevel {
  id: DoubaoReasoningLevelId
  name: string
  /** Wire ordinal, or `undefined` when thinking is explicitly `'off'`. */
  level?: number
  verified: boolean
  /** Explicit `deepThink` override (`false` for `'off'`, otherwise `undefined`). */
  deepThink?: boolean
}

export const DOUBAO_REASONING_LEVELS: readonly DoubaoReasoningLevel[] = [
  { id: 'low', name: '低', level: 3, verified: true },
  { id: 'mid', name: '中', level: 4, verified: true },
  { id: 'high', name: '高', level: 5, verified: true },
  { id: 'xhigh', name: '极高', level: 6, verified: false },
  { id: 'max', name: '最高', level: 7, verified: false },
]

/** Default reasoning level when a request names none. Verified on the wire. */
export const DEFAULT_REASONING_LEVEL_ID = 'high'

/** `need_deep_think` / `ext.use_deep_think` wire values (0 = off, 3 = on). */
export const DEEP_THINK_OFF = 0
export const DEEP_THINK_ON = 3

/** `need_deep_think` value for the 深度思考 switch state. */
export function needDeepThinkValue(deepThink: boolean): number {
  return deepThink ? DEEP_THINK_ON : DEEP_THINK_OFF
}

/**
 * Unified reasoning-level resolver.
 *
 * Accepts:
 *   - `'off'` -> `{ id: 'off', name: '关', verified: true, deepThink: false }`
 *   - Doubao catalog ids (`low`, `mid`, `high`, `xhigh`, `max`)
 *   - OpenAI / pi-ai aliases (`minimal` -> `low`, `medium` -> `mid`)
 *   - Bare decimal ordinals (`'3'`..`'999'`, notably `'8'` for 自动「中」)
 *
 * Returns `undefined` when absent, empty, or unrecognised so callers can fall
 * back to the default without silently collapsing known levels like `'mid'` or `'8'`.
 */
export function resolveReasoningLevel(
  spelling: string | null | undefined,
): ResolvedReasoningLevel | undefined {
  if (typeof spelling !== 'string') return undefined
  const norm = spelling.trim().toLowerCase()
  if (norm === '') return undefined

  if (norm === 'off') {
    return { id: 'off', name: '关', verified: true, deepThink: false }
  }
  if (norm === 'minimal' || norm === 'low') {
    return DOUBAO_REASONING_LEVELS[0]!
  }
  if (norm === 'medium' || norm === 'mid') {
    return DOUBAO_REASONING_LEVELS[1]!
  }
  const byId = DOUBAO_REASONING_LEVELS.find((entry) => entry.id === norm)
  if (byId !== undefined) return byId

  if (/^\d{1,3}$/.test(norm)) {
    const ordinal = Number(norm)
    const byOrdinal = DOUBAO_REASONING_LEVELS.find((entry) => entry.level === ordinal)
    if (byOrdinal !== undefined) return byOrdinal
    return { id: norm, name: String(ordinal), level: ordinal, verified: false }
  }

  return undefined
}

/** Reasoning level for any id/alias/ordinal, falling back to `DEFAULT_REASONING_LEVEL_ID`. */
export function findReasoningLevel(id: string | undefined): DoubaoReasoningLevel {
  const resolved = resolveReasoningLevel(id)
  if (resolved !== undefined && resolved.level !== undefined) {
    return {
      id: resolved.id,
      name: resolved.name,
      level: resolved.level,
      verified: resolved.verified,
    }
  }
  return DOUBAO_REASONING_LEVELS.find((entry) => entry.id === DEFAULT_REASONING_LEVEL_ID)!
}

/** The catalog entry for a wire ordinal, or `undefined` when unknown. */
export function reasoningLevelOf(ordinal: number | undefined): DoubaoReasoningLevel | undefined {
  if (ordinal === undefined) return undefined
  return DOUBAO_REASONING_LEVELS.find((entry) => entry.level === ordinal)
}

/** Wire spelling for an ordinal: known catalog id or decimal string fallback. */
export function levelIdOf(ordinal: number): string {
  return reasoningLevelOf(ordinal)?.id ?? String(ordinal)
}

/**
 * The wire ordinals a model offers, in menu order (deduplicated).
 *
 * Falls back to verified catalog rungs when the model carries no per-model menu.
 */
export function ladderOf(info: DoubaoModelInfo): number[] {
  const declared = (info.reasoningOptions ?? [])
    .map((option) => option.level)
    .filter((level) => Number.isFinite(level))
  const rungs = declared.length > 0
    ? declared
    : DOUBAO_REASONING_LEVELS.filter((entry) => entry.verified).map((entry) => entry.level)
  return [...new Set(rungs)]
}

/**
 * Build the pi-ai `thinkingLevelMap` for one model.
 *
 * Only declared rungs are exposed; undeclared rungs are explicit `null` so
 * pi-ai hides them instead of clamping out-of-range slots to the highest rung.
 */
export function thinkingLevelMap(info: DoubaoModelInfo): Record<string, string | null> {
  const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
  if (!info.reasoning) {
    return Object.fromEntries(levels.map((level) => [level, null]))
  }
  const rungs = ladderOf(info)
  const pick = (index: number): string | null => {
    const rung = rungs[index]
    return rung === undefined ? null : levelIdOf(rung)
  }
  return {
    off: null,
    minimal: null,
    low: pick(0),
    medium: pick(1),
    high: pick(2),
    xhigh: pick(3),
    max: pick(4),
  }
}
