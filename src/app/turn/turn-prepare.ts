/**
 * Prompt preparation, continuation planning, and vision extraction helpers for `TurnExecutor`.
 *
 * @module dsh-doubao-connect/app/turn/turn-prepare
 */
import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  ConversationStore,
  continuationDelta,
  isContinuation,
  type SessionAffinity,
  type SessionState,
} from '../../domain/session/index.ts'
import {
  CODE_RATE_LIMITED,
  DoubaoUpstreamError,
  IMAGE_ONLY_PLACEHOLDER_TEXT,
  buildImagePrompt,
  buildPrompt,
  extractVisionFromMessages,
  fitPromptToByteBudget,
  flattenContent,
} from '../../domain/wire/index.ts'
import type { RiskCircuitBlockedError } from '../../infra/account/index.ts'
import type { InboundChatMessage } from './turn-types.ts'

export function toLocalCooldownError(error: RiskCircuitBlockedError): DoubaoUpstreamError {
  return new DoubaoUpstreamError(error.message, CODE_RATE_LIMITED, true, {
    kind: 'rate_limited',
    local: true,
  })
}

export interface PreparedPromptAndVision {
  prompt: string
  images: ReturnType<typeof extractVisionFromMessages>['images']
  outgoingCount: number
}

export function preparePromptAndVision(
  allMessages: readonly InboundChatMessage[],
  outgoing: readonly InboundChatMessage[],
  imageModel: boolean,
  emulate: boolean,
  emulatedContractText: string,
): PreparedPromptAndVision {
  const vision = extractVisionFromMessages(outgoing)
  const fitted = imageModel
    ? { messages: [...vision.messages], dropped: 0, truncated: false }
    : fitPromptToByteBudget(vision.messages, emulatedContractText, {
        imageMessageIndices: vision.imageMessageIndices,
      })
  if (fitted.dropped > 0 || fitted.truncated) {
    process.stderr.write(
      `[fit] dropped=${fitted.dropped} truncated=${fitted.truncated} `
        + `kept=${fitted.messages.length} contract=${Buffer.byteLength(emulatedContractText, 'utf8')}B\n`,
    )
  }
  let promptBody = imageModel
    ? buildImagePrompt(allMessages, fitted.messages)
    : buildPrompt(fitted.messages)
  if (!promptBody && vision.images.length > 0) {
    promptBody = IMAGE_ONLY_PLACEHOLDER_TEXT
  }
  if (!promptBody) {
    throw new DoubaoUpstreamError('no usable message content', undefined, false, {
      kind: 'invalid_request',
      httpStatus: 400,
      local: true,
    })
  }
  const prompt = emulate ? `${promptBody}${emulatedContractText}` : promptBody
  return { prompt, images: vision.images, outgoingCount: outgoing.length }
}

export interface TurnLeasePlan {
  known: SessionState | undefined
  isContinuationTurn: boolean
  cachedPrefixMessages: number
  prepared: PreparedPromptAndVision
}

/**
 * Resolve continuation state, delta slice, and prompt/vision payload inside a
 * Lane A turn lease using the lease's active `(accountId, epoch)` affinity.
 */
export function planTurnInLease(params: {
  sessions: ConversationStore
  sessionKey: string | undefined
  affinity: SessionAffinity
  allMessages: readonly InboundChatMessage[]
  imageModel: boolean
  emulate: boolean
  emulatedContractText: string
  modelName: string | undefined
  toolsCount: number
}): TurnLeasePlan {
  const {
    sessions,
    sessionKey,
    affinity,
    allMessages,
    imageModel,
    emulate,
    emulatedContractText,
  } = params
  const known = sessions.get(sessionKey, Date.now(), affinity)
  const continuing = !imageModel && isContinuation(allMessages, known)
  const delta = continuing ? continuationDelta(allMessages, known) : []
  const useDelta = delta.length > 0
  const isContinuationTurn = continuing && useDelta
  const outgoing = useDelta ? delta : allMessages
  const cachedPrefixMessages = isContinuationTurn && known !== undefined ? known.messageCount : 0
  const prepared = preparePromptAndVision(
    allMessages,
    outgoing,
    imageModel,
    emulate,
    emulatedContractText,
  )

  if (process.env.DSH_DOUBAO_CONNECT_DEBUG_PROMPT === '1') {
    const raw = JSON.stringify(allMessages.map((m) => ({ r: m.role, t: flattenContent(m.content).slice(0, 200) })))
    const line = `[prompt] model=${String(params.modelName)} chars=${prepared.prompt.length} `
      + `tools=${params.toolsCount} emulate=${emulate} msgs=${allMessages.length}\n`
      + `RAW=${raw}\n${prepared.prompt.slice(0, 2000)}\n---\n`
    process.stderr.write(line)
    try { appendFileSync(join(homedir(), '.dsh', 'dsh-doubao-connect-prompt.log'), line) } catch { /* ignore */ }
  }
  if (process.env.DSH_DOUBAO_CONNECT_DEBUG_PLAN === '1') {
    process.stderr.write(
      `[plan] continuation=${isContinuationTurn} messages=${allMessages.length} `
        + `sending=${prepared.outgoingCount} chars=${prepared.prompt.length} `
        + `conversation=${isContinuationTurn && known !== undefined ? known.conversationId : '(new)'}\n`,
    )
  }

  return { known, isContinuationTurn, cachedPrefixMessages, prepared }
}
