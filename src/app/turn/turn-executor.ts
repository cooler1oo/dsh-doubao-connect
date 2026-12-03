/**
 * Unified turn orchestrator for both streaming (`stream: true`) and
 * non-streaming (`stream: false`) Doubao chat completions
 * (ADR-0001, ADR-0004, ADR-0005, Spec §2.2, §3 & §4.1).
 *
 * @module dsh-doubao-connect/app/turn/turn-executor
 */
import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  DOUBAO_MODELS,
  findDoubaoModel,
  type DoubaoModelInfo,
} from '../../domain/catalog/index.ts'
import {
  ConversationStore,
  continuationDelta,
  isContinuation,
  resolveSessionKey,
  type SessionAffinity,
} from '../../domain/session/index.ts'
import { DoubaoStatsTracker } from '../../domain/stats/index.ts'
import { resolveChatUsage } from '../../domain/tokens/index.ts'
import {
  buildToolContract,
  parseToolCalls,
  type EmulatedToolCall,
} from '../../domain/tools/index.ts'
import {
  CODE_RATE_LIMITED,
  DoubaoUpstreamError,
  IMAGE_ONLY_PLACEHOLDER_TEXT,
  buildImagePrompt,
  buildPrompt,
  classifyDoubaoFailure,
  extractVisionFromMessages,
  fitPromptToByteBudget,
  flattenContent,
  isImageModel,
  isInvalidParamFailure,
  overflowIfOversized,
  type DoubaoAttachment,
  type DoubaoChatResult,
  type DoubaoImage,
} from '../../domain/wire/index.ts'
import {
  RiskCircuitBlockedError,
  type AccountSession,
  type AccountSessionProvider,
  type DoubaoCredentials,
} from '../../infra/account/index.ts'
import { fetchQuota, type DoubaoQuota, type FetchQuotaOptions } from '../../infra/quota/index.ts'
import { uploadImages } from '../../infra/upload/index.ts'
import { UpstreamTransport, type SendTurnOptions } from '../../infra/upstream/index.ts'
import { imageMarkdownLocal } from './image-local.ts'
import {
  describeRequestedModel,
  requestOptions,
  type InboundChatMessage,
  type TurnExecuteInput,
  type TurnExecuteResult,
  type TurnExecutorDeps,
  type UploadImageFn,
  type UploadImagesFn,
} from './turn-types.ts'

function toLocalCooldownError(error: RiskCircuitBlockedError): DoubaoUpstreamError {
  return new DoubaoUpstreamError(error.message, CODE_RATE_LIMITED, true, {
    kind: 'rate_limited',
    local: true,
  })
}

export class TurnExecutor {
  private readonly sessionProvider: AccountSessionProvider
  private readonly sessions: ConversationStore
  private readonly stats: DoubaoStatsTracker
  private readonly transport: UpstreamTransport
  private readonly resolveCredentialsFn: (() => DoubaoCredentials) | undefined
  private readonly toolEmulationFn: () => boolean
  private readonly getLiveModelsFn: () => readonly DoubaoModelInfo[]
  private readonly fetchQuotaFn: (options?: FetchQuotaOptions) => Promise<DoubaoQuota>
  private readonly uploadImageFn: UploadImageFn | undefined
  private readonly uploadImagesFn: UploadImagesFn | undefined
  private readonly imageMarkdownLocalFn: (images: readonly DoubaoImage[]) => Promise<string>

  constructor(deps: TurnExecutorDeps) {
    this.sessionProvider = deps.sessionProvider
    this.sessions = deps.sessions
    this.stats = deps.stats
    this.transport = deps.transport
    this.resolveCredentialsFn = deps.resolveCredentials
    this.toolEmulationFn = deps.toolEmulation ?? (() => true)
    this.getLiveModelsFn = deps.getLiveModels ?? (() => DOUBAO_MODELS)
    this.fetchQuotaFn = deps.fetchQuota ?? fetchQuota
    this.uploadImageFn = deps.uploadImage
    this.uploadImagesFn = deps.uploadImages
    this.imageMarkdownLocalFn = deps.imageMarkdownLocal ?? imageMarkdownLocal
  }

  private async buildPromptAndAttachments(
    allMessages: readonly InboundChatMessage[],
    outgoing: readonly InboundChatMessage[],
    imageModel: boolean,
    emulate: boolean,
    emulatedContractText: string,
    session: AccountSession,
    credentials: DoubaoCredentials,
    signal: AbortSignal | undefined,
  ): Promise<{ prompt: string; attachments: DoubaoAttachment[]; outgoingCount: number }> {
    // STEP A (Spec §3): Extract & validate InlineImage + SvgInlineText BEFORE text budget trimming.
    const vision = extractVisionFromMessages(outgoing)

    // STEP B: Fit text-only messages to byte budget; never silently drop image-bearing messages.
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

    // STEP C: Build prompt text; inject minimal placeholder for image-only turns.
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

    // STEP D: Upload extracted InlineImages via AccountSession-backed batch uploader.
    let attachments: DoubaoAttachment[] = []
    if (vision.images.length > 0) {
      if (this.uploadImagesFn !== undefined) {
        attachments = await this.uploadImagesFn(vision.images, {
          session,
          credentials,
          ...(signal === undefined ? {} : { signal }),
        })
      } else if (this.uploadImageFn !== undefined) {
        for (const image of vision.images) {
          attachments.push(
            await this.uploadImageFn(
              {
                bytes: Buffer.from(image.bytes),
                mime: image.mime,
                ...(image.name === undefined ? {} : { name: image.name }),
              },
              { credentials, session, ...(signal === undefined ? {} : { signal }) },
            ),
          )
        }
      } else {
        attachments = await uploadImages(vision.images, {
          session,
          credentials,
          ...(signal === undefined ? {} : { signal }),
        })
      }
    }
    return { prompt, attachments, outgoingCount: outgoing.length }
  }

  async execute(input: TurnExecuteInput): Promise<TurnExecuteResult> {
    const parsed = input.request
    const allMessages = parsed.messages ?? []
    const sessionKey = resolveSessionKey(allMessages, input.hostSessionId, input.purpose)

    const session: AccountSession = this.sessionProvider.acquireForTurn(sessionKey)
    const capturedEpoch = session.getEpoch()
    const affinity: SessionAffinity = { accountId: session.accountId, epoch: capturedEpoch }

    // STEP 1 (MANDATORY per ADR-0001): Check RiskCircuit BEFORE fetchQuota() & image upload
    try {
      session.assertNotInRiskCircuit()
    } catch (error) {
      if (error instanceof RiskCircuitBlockedError) throw toLocalCooldownError(error)
      throw error
    }

    const credentials = this.resolveCredentialsFn !== undefined
      ? this.resolveCredentialsFn()
      : session.getCredentials()
    if (!credentials.ok) {
      throw new DoubaoUpstreamError(
        credentials.reason ?? 'Doubao is not signed in',
        undefined,
        false,
        { kind: 'session_dead' },
      )
    }

    // STEP 2: Lane C quota check (only after RiskCircuit passed)
    const quota = await this.fetchQuotaFn(
      this.resolveCredentialsFn !== undefined
        ? { credentials, session, ...(input.signal ? { signal: input.signal } : {}) }
        : { session, ...(input.signal ? { signal: input.signal } : {}) },
    )
    if (quota.exhausted) {
      throw new DoubaoUpstreamError(
        '豆包额度已用尽。请等待额度窗口重置，或在豆包客户端中查看额度状态。',
        undefined,
        false,
        { kind: 'quota_exhausted' },
      )
    }

    const live = this.getLiveModelsFn()
    const imageModel = isImageModel(parsed.model)
    const selectedOptions = requestOptions(parsed, live)
    const sent = findDoubaoModel(parsed.model)
    const isStream = parsed.stream !== false
    const known = this.sessions.get(sessionKey, Date.now(), affinity)
    const continuing = !imageModel && isContinuation(allMessages, known)
    const delta = continuing ? continuationDelta(allMessages, known) : []
    const useDelta = delta.length > 0
    const isContinuationTurn = continuing && useDelta
    const outgoing = useDelta ? delta : allMessages
    const cachedPrefixMessages = isContinuationTurn && known !== undefined ? known.messageCount : 0

    const emulate = !imageModel && this.toolEmulationFn() && (parsed.tools?.length ?? 0) > 0
    const emulatedContractText = emulate ? buildToolContract(parsed.tools ?? []) : ''

    const built = await this.buildPromptAndAttachments(
      allMessages,
      outgoing,
      imageModel,
      emulate,
      emulatedContractText,
      session,
      credentials,
      input.signal,
    )

    if (process.env.DSH_DOUBAO_CONNECT_DEBUG_PROMPT === '1') {
      const raw = JSON.stringify(allMessages.map((m) => ({ r: m.role, t: flattenContent(m.content).slice(0, 200) })))
      const line = `[prompt] model=${String(parsed.model)} chars=${built.prompt.length} `
        + `tools=${parsed.tools?.length ?? 0} emulate=${emulate} msgs=${allMessages.length}\n`
        + `RAW=${raw}\n${built.prompt.slice(0, 2000)}\n---\n`
      process.stderr.write(line)
      try { appendFileSync(join(homedir(), '.dsh', 'dsh-doubao-connect-prompt.log'), line) } catch { /* ignore */ }
    }
    if (process.env.DSH_DOUBAO_CONNECT_DEBUG_PLAN === '1') {
      process.stderr.write(
        `[plan] continuation=${isContinuationTurn} messages=${allMessages.length} `
          + `sending=${built.outgoingCount} chars=${built.prompt.length} `
          + `conversation=${isContinuationTurn && known !== undefined ? known.conversationId : '(new)'}\n`,
      )
    }

    const chatStartedAt = Date.now()
    let firstTokenAt: number | null = null
    let emittedAnyDelta = false
    const markFirstToken = (): void => {
      if (firstTokenAt === null) firstTokenAt = Date.now()
    }

    const baseUpstreamOptions: SendTurnOptions = {
      ...selectedOptions,
      ...(this.resolveCredentialsFn !== undefined ? { credentials } : {}),
      ...(parsed.tools === undefined ? {} : { declaredTools: parsed.tools }),
      ...(built.attachments.length === 0 ? {} : { attachments: built.attachments }),
      ...(isContinuationTurn && known !== undefined
        ? { conversationId: known.conversationId, continueConversation: true }
        : {}),
      callbacks: {
        onThinking: (d) => {
          if (d !== '') {
            emittedAnyDelta = true
            markFirstToken()
          }
          input.callbacks?.onThinking?.(d)
        },
        onText: (d) => {
          if (emulate) return
          if (d !== '') {
            emittedAnyDelta = true
            markFirstToken()
          }
          input.callbacks?.onText?.(d)
        },
      },
    }

    let result: DoubaoChatResult
    try {
      // STEP 3: Outer Lane A lease — UpstreamTransport reuses it without re-entering
      result = await session.withTurnSlot(input.signal, async (lease) => {
        try {
          return await this.transport.sendTurn(lease, session, built.prompt, baseUpstreamOptions)
        } catch (error) {
          if (!isInvalidParamFailure(error)) throw error
          if (!isContinuationTurn || emittedAnyDelta) {
            throw overflowIfOversized(error, built.prompt)
          }
          this.sessions.forget(sessionKey, affinity)
          const rebuilt = await this.buildPromptAndAttachments(
            allMessages,
            allMessages,
            imageModel,
            emulate,
            emulatedContractText,
            session,
            credentials,
            lease.signal,
          )
          const freshOptions: SendTurnOptions = {
            ...baseUpstreamOptions,
            ...(rebuilt.attachments.length === 0 ? {} : { attachments: rebuilt.attachments }),
          }
          delete freshOptions.conversationId
          delete freshOptions.continueConversation
          if (rebuilt.attachments.length === 0) delete freshOptions.attachments
          await lease.waitRetryDelay()
          try {
            return await this.transport.sendTurn(lease, session, rebuilt.prompt, freshOptions)
          } catch (retryError) {
            throw isInvalidParamFailure(retryError)
              ? overflowIfOversized(retryError, rebuilt.prompt)
              : retryError
          }
        }
      })
    } catch (error) {
      const normalized = error instanceof RiskCircuitBlockedError
        ? toLocalCooldownError(error)
        : error
      this.stats.recordFailure({
        model: sent.id,
        durationMs: Math.max(0, Date.now() - chatStartedAt),
      })
      const kind = normalized instanceof DoubaoUpstreamError
        ? classifyDoubaoFailure(normalized)
        : 'network'
      if (kind === 'session_dead') {
        this.sessions.forget(sessionKey, affinity)
        session.invalidateEpoch(capturedEpoch, { clearDiskCredentials: true })
      }
      throw normalized
    }

    if (!imageModel && result.conversationId !== undefined) {
      this.sessions.remember(sessionKey, result.conversationId, allMessages.length + 1, Date.now(), affinity)
    }

    let visibleAnswerText = result.text
    let calls: EmulatedToolCall[] = []
    if (emulate) {
      const parsedCalls = parseToolCalls(result.text, parsed.tools ?? [])
      calls = [...parsedCalls.calls, ...(result.toolCalls ?? [])]
      visibleAnswerText = parsedCalls.text
      if (parsedCalls.text.trim() !== '' || calls.length > 0) markFirstToken()
    }

    const md = result.images.length > 0 ? await this.imageMarkdownLocalFn(result.images) : ''
    if (md !== '') markFirstToken()

    const content = [visibleAnswerText, md].filter((part) => part !== '').join('\n\n')
    const completedAt = Date.now()
    const usage = resolveChatUsage({
      messages: allMessages,
      ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
      ...(emulatedContractText !== '' ? { emulatedContractText } : {}),
      cachedPrefixMessages,
      answerText: content,
      ...(result.reasoningText !== undefined ? { reasoningText: result.reasoningText } : {}),
      ...(calls.length > 0 ? { toolCalls: calls } : {}),
    })

    const ttftMs = isStream && firstTokenAt !== null ? Math.max(0, firstTokenAt - chatStartedAt) : null
    const decodeMs = isStream && firstTokenAt !== null ? Math.max(0, completedAt - firstTokenAt) : 0
    this.stats.recordSuccess({
      model: sent.id,
      ...(sessionKey !== undefined ? { sessionKey } : {}),
      stream: isStream,
      continuation: isContinuationTurn,
      usage,
      ttftMs,
      durationMs: Math.max(0, completedAt - chatStartedAt),
      decodeMs,
      ...(result.telemetry?.contextWindowUsage !== undefined
        ? { upstreamContextWindow: result.telemetry.contextWindowUsage }
        : {}),
      ...(result.telemetry?.firstPacketCostMs !== undefined
        ? { upstreamFirstPacketMs: result.telemetry.firstPacketCostMs }
        : {}),
      ...(result.telemetry?.ackCostMs !== undefined
        ? { upstreamAckMs: result.telemetry.ackCostMs }
        : {}),
      now: completedAt,
    })

    return {
      modelId: sent.id,
      requestedModel: describeRequestedModel(parsed.model, live),
      content,
      visibleAnswerText,
      imageMarkdown: md,
      ...(result.reasoningText !== undefined ? { reasoningText: result.reasoningText } : {}),
      toolCalls: calls,
      finishReason: calls.length > 0 ? 'tool_calls' : 'stop',
      emulate,
      usage,
      completedAt,
      raw: result,
    }
  }
}
