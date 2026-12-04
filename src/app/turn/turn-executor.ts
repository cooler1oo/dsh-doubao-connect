/**
 * Unified turn orchestrator for both streaming (`stream: true`) and
 * non-streaming (`stream: false`) Doubao chat completions
 * (ADR-0001, ADR-0004, ADR-0005, Spec §2.2, §3 & §4.1).
 *
 * @module dsh-doubao-connect/app/turn/turn-executor
 */
import {
  DOUBAO_MODELS,
  findDoubaoModel,
  isImageModelId,
  type DoubaoModelInfo,
} from '../../domain/catalog/index.ts'
import {
  ConversationStore,
  countNonSystemMessages,
  messagesPrefixHash,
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
  DoubaoUpstreamError,
  classifyDoubaoFailure,
  isInvalidParamFailure,
  overflowIfOversized,
  type DoubaoAttachment,
  type DoubaoChatResult,
  type DoubaoImage,
} from '../../domain/wire/index.ts'
import {
  FingerprintMissingError,
  RiskCircuitBlockedError,
  type AccountSession,
  type AccountSessionProvider,
  type DoubaoCredentials,
} from '../../infra/account/index.ts'
import { fetchQuota, type DoubaoQuota, type FetchQuotaOptions } from '../../infra/quota/index.ts'
import { uploadImages } from '../../infra/upload/index.ts'
import { UpstreamTransport, type SendTurnOptions } from '../../infra/upstream/index.ts'
import { imageMarkdownLocal } from './image-local.ts'
import { planTurnInLease, preparePromptAndVision, toLocalCooldownError } from './turn-prepare.ts'
import {
  describeRequestedModel,
  requestOptions,
  type TurnExecuteInput,
  type TurnExecuteResult,
  type TurnExecutorDeps,
  type UploadImagesFn,
} from './turn-types.ts'

export class TurnExecutor {
  private readonly sessionProvider: AccountSessionProvider
  private readonly sessions: ConversationStore
  private readonly stats: DoubaoStatsTracker
  private readonly transport: UpstreamTransport
  private readonly toolEmulationFn: () => boolean
  private readonly getLiveModelsFn: () => readonly DoubaoModelInfo[]
  private readonly fetchQuotaFn: (options?: FetchQuotaOptions) => Promise<DoubaoQuota>
  private readonly uploadImagesFn: UploadImagesFn | undefined
  private readonly imageMarkdownLocalFn: (images: readonly DoubaoImage[]) => Promise<string>

  constructor(deps: TurnExecutorDeps) {
    this.sessionProvider = deps.sessionProvider
    this.sessions = deps.sessions
    this.stats = deps.stats
    this.transport = deps.transport
    this.toolEmulationFn = deps.toolEmulation ?? (() => true)
    this.getLiveModelsFn = deps.getLiveModels ?? (() => DOUBAO_MODELS)
    this.fetchQuotaFn = deps.fetchQuota ?? fetchQuota
    this.uploadImagesFn = deps.uploadImages
    this.imageMarkdownLocalFn = deps.imageMarkdownLocal ?? imageMarkdownLocal
  }

  private async uploadVisionImages(
    images: readonly import('../../domain/wire/index.ts').InlineImage[],
    session: AccountSession,
    capturedEpoch: number,
    credentials: DoubaoCredentials,
    signal: AbortSignal | undefined,
  ): Promise<DoubaoAttachment[]> {
    if (images.length === 0) return []
    if (this.uploadImagesFn !== undefined) {
      return await this.uploadImagesFn(images, {
        session,
        capturedEpoch,
        credentials,
        ...(signal === undefined ? {} : { signal }),
      })
    }
    return await uploadImages(images, {
      session,
      capturedEpoch,
      credentials,
      ...(signal === undefined ? {} : { signal }),
    })
  }

  async execute(input: TurnExecuteInput): Promise<TurnExecuteResult> {
    const parsed = input.request
    const allMessages = parsed.messages ?? []
    const sessionKey = resolveSessionKey(allMessages, input.hostSessionId, input.purpose)

    const session: AccountSession = this.sessionProvider.acquireForTurn(sessionKey)
    const initialEpoch = session.getEpoch()

    // STEP 1 (MANDATORY per ADR-0001): Check RiskCircuit BEFORE fetchQuota() & image upload
    try {
      session.assertNotInRiskCircuit()
    } catch (error) {
      if (error instanceof RiskCircuitBlockedError) throw toLocalCooldownError(error)
      throw error
    }

    const credentials = session.getCredentials()
    if (!credentials.ok) {
      throw new DoubaoUpstreamError(
        credentials.reason ?? 'Doubao is not signed in',
        undefined,
        false,
        credentials.failureKind === 'dpapi'
          ? { kind: 'upstream', local: true }
          : { kind: 'session_dead', local: true },
      )
    }

    // STEP 2: Lane C quota check (only after RiskCircuit passed)
    const quota = await this.fetchQuotaFn({ session, ...(input.signal ? { signal: input.signal } : {}) })
    if (quota.exhausted) {
      throw new DoubaoUpstreamError(
        '豆包额度已用尽。请等待额度窗口重置，或在豆包客户端中查看额度状态。',
        undefined,
        false,
        { kind: 'quota_exhausted' },
      )
    }

    const live = this.getLiveModelsFn()
    const imageModel = isImageModelId(parsed.model)
    const selectedOptions = requestOptions(parsed, live)
    const sent = findDoubaoModel(parsed.model)
    const isStream = parsed.stream !== false
    const emulate = !imageModel && this.toolEmulationFn() && (parsed.tools?.length ?? 0) > 0
    const emulatedContractText = emulate ? buildToolContract(parsed.tools ?? []) : ''

    const chatStartedAt = Date.now()
    let firstTokenAt: number | null = null
    let emittedAnyDelta = false
    const markFirstToken = (): void => {
      if (firstTokenAt === null) firstTokenAt = Date.now()
    }

    const emit = (event: import('./turn-types.ts').TurnEvent): void => {
      input.onEvent?.(event)
    }
    const callbacks: NonNullable<SendTurnOptions['callbacks']> = {
      onEvent: () => {
        emit({ type: 'activity' })
      },
      onThinking: (d) => {
        if (d !== '') {
          emittedAnyDelta = true
          markFirstToken()
          emit({ type: 'activity' })
          emit({ type: 'thinking', delta: d })
        }
      },
      onText: (d) => {
        if (d !== '') emit({ type: 'activity' })
        if (emulate) return
        if (d !== '') {
          emittedAnyDelta = true
          markFirstToken()
          emit({ type: 'text', delta: d })
        }
      },
    }

    let activeEpoch = initialEpoch
    let activeAffinity: SessionAffinity = { accountId: session.accountId, epoch: initialEpoch }
    let isContinuationTurn = false
    let cachedPrefixMessages = 0
    let result: DoubaoChatResult
    try {
      // STEP 3: Outer Lane A lease — continuation planning, image upload & UpstreamTransport
      // all share the same lease and active epoch (preventing silent context loss on relogin).
      result = await session.withTurnSlot(input.signal, async (lease) => {
        activeEpoch = lease.epoch
        activeAffinity = { accountId: session.accountId, epoch: lease.epoch }
        const activeCredentials = session.getCredentials()
        if (!activeCredentials.ok) {
          throw new DoubaoUpstreamError(
            activeCredentials.reason ?? 'Doubao is not signed in',
            undefined,
            false,
            activeCredentials.failureKind === 'dpapi'
              ? { kind: 'upstream', local: true }
              : { kind: 'session_dead', local: true },
          )
        }
        const plan = planTurnInLease({
          sessions: this.sessions,
          sessionKey,
          affinity: activeAffinity,
          allMessages,
          imageModel,
          emulate,
          emulatedContractText,
          modelName: parsed.model,
          toolsCount: parsed.tools?.length ?? 0,
        })
        isContinuationTurn = plan.isContinuationTurn
        cachedPrefixMessages = plan.cachedPrefixMessages

        const attachments = await this.uploadVisionImages(
          plan.prepared.images,
          session,
          lease.epoch,
          activeCredentials,
          lease.signal,
        )
        const baseUpstreamOptions: SendTurnOptions = {
          ...selectedOptions,
          ...(parsed.tools === undefined ? {} : { declaredTools: parsed.tools }),
          ...(attachments.length === 0 ? {} : { attachments }),
          ...(plan.isContinuationTurn && plan.known !== undefined
            ? { conversationId: plan.known.conversationId, continueConversation: true }
            : {}),
          callbacks,
        }
        try {
          return await this.transport.sendTurn(lease, session, plan.prepared.prompt, baseUpstreamOptions)
        } catch (error) {
          if (!isInvalidParamFailure(error)) throw error
          if (!plan.isContinuationTurn || emittedAnyDelta) {
            throw overflowIfOversized(error, plan.prepared.prompt)
          }
          this.sessions.forget(sessionKey, activeAffinity)
          isContinuationTurn = false
          cachedPrefixMessages = 0
          const rebuilt = preparePromptAndVision(
            allMessages,
            allMessages,
            imageModel,
            emulate,
            emulatedContractText,
          )
          const rebuiltAttachments = await this.uploadVisionImages(
            rebuilt.images,
            session,
            lease.epoch,
            activeCredentials,
            lease.signal,
          )
          const freshOptions: SendTurnOptions = {
            ...baseUpstreamOptions,
            ...(rebuiltAttachments.length === 0 ? {} : { attachments: rebuiltAttachments }),
          }
          delete freshOptions.conversationId
          delete freshOptions.continueConversation
          if (rebuiltAttachments.length === 0) delete freshOptions.attachments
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
        : error instanceof FingerprintMissingError
          ? new DoubaoUpstreamError(error.message, undefined, false, { kind: 'fingerprint_missing', httpStatus: 412 })
          : error
      this.stats.recordFailure({
        model: sent.id,
        durationMs: Math.max(0, Date.now() - chatStartedAt),
      })
      const kind = normalized instanceof DoubaoUpstreamError
        ? classifyDoubaoFailure(normalized)
        : 'network'
      if (kind === 'session_dead') {
        this.sessions.forget(sessionKey, activeAffinity)
        const isLocalAuthFailure = normalized instanceof DoubaoUpstreamError && normalized.local
        if (!isLocalAuthFailure) {
          session.invalidateEpoch(activeEpoch, { clearDiskCredentials: true })
        }
      }
      throw normalized
    }

    if (!imageModel && result.conversationId !== undefined) {
      const nonSystemCount = countNonSystemMessages(allMessages)
      this.sessions.remember(
        sessionKey,
        result.conversationId,
        nonSystemCount + 1,
        Date.now(),
        activeAffinity,
        {
          prefixHash: messagesPrefixHash(allMessages, nonSystemCount),
          prefixHashCount: nonSystemCount,
        },
      )
    }

    let visibleAnswerText = result.text
    let calls: EmulatedToolCall[] = [...(result.toolCalls ?? [])]
    if (emulate) {
      const parsedCalls = parseToolCalls(result.text, parsed.tools ?? [])
      calls = [...parsedCalls.calls, ...(result.toolCalls ?? [])]
      visibleAnswerText = parsedCalls.text
      if (visibleAnswerText !== '') {
        markFirstToken()
        emit({ type: 'text', delta: visibleAnswerText })
      } else if (calls.length > 0) {
        markFirstToken()
      }
    } else if (calls.length > 0) {
      markFirstToken()
    }

    const md = result.images.length > 0 ? await this.imageMarkdownLocalFn(result.images) : ''
    if (md !== '') {
      markFirstToken()
      emit({ type: 'text', delta: visibleAnswerText !== '' ? `\n\n${md}` : md })
    }
    if (calls.length > 0) {
      emit({ type: 'tool_calls', calls })
    }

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

    const finishReason = calls.length > 0 ? 'tool_calls' : 'stop'
    emit({ type: 'finish', finishReason, usage, modelId: sent.id })

    return {
      modelId: sent.id,
      requestedModel: describeRequestedModel(parsed.model, live),
      content,
      visibleAnswerText,
      imageMarkdown: md,
      ...(result.reasoningText !== undefined ? { reasoningText: result.reasoningText } : {}),
      toolCalls: calls,
      finishReason,
      emulate,
      usage,
      completedAt,
      raw: result,
    }
  }
}
