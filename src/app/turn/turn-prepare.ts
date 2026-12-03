/**
 * Pure prompt preparation & vision extraction helper for `TurnExecutor`.
 *
 * @module dsh-doubao-connect/app/turn/turn-prepare
 */
import {
  CODE_RATE_LIMITED,
  DoubaoUpstreamError,
  IMAGE_ONLY_PLACEHOLDER_TEXT,
  buildImagePrompt,
  buildPrompt,
  extractVisionFromMessages,
  fitPromptToByteBudget,
} from '../../domain/wire/index.ts'
import type { RiskCircuitBlockedError } from '../../infra/account/index.ts'
import type { InboundChatMessage } from './turn-types.ts'

export function toLocalCooldownError(error: RiskCircuitBlockedError): DoubaoUpstreamError {
  return new DoubaoUpstreamError(error.message, CODE_RATE_LIMITED, true, {
    kind: 'rate_limited',
    local: true,
  })
}

export function preparePromptAndVision(
  allMessages: readonly InboundChatMessage[],
  outgoing: readonly InboundChatMessage[],
  imageModel: boolean,
  emulate: boolean,
  emulatedContractText: string,
): {
  prompt: string
  images: ReturnType<typeof extractVisionFromMessages>['images']
  outgoingCount: number
} {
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
    throw new DoubaoUpstreamError('no usable message content', undefined, false, { kind: 'upstream', local: true })
  }
  const prompt = emulate ? `${promptBody}${emulatedContractText}` : promptBody
  return { prompt, images: vision.images, outgoingCount: outgoing.length }
}
