/**
 * The Doubao pi-ai provider, registered into the Harness LLM seam.
 *
 * @module dsh-doubao-connect/app/adapter/doubao-adapter
 */
import { createProvider } from '@earendil-works/pi-ai'
import type { Api, AuthContext, Context, CredentialStore, Message, Model, Provider, ProviderStreams } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { PiAiAdapterOptions, ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import {
  DOUBAO_CONTEXT_WINDOW,
  DOUBAO_MAX_TOKENS,
  DOUBAO_MODELS,
  DOUBAO_PROVIDER,
  DOUBAO_PROVIDER_DISPLAY_NAME,
  enabledModelsOf,
  inputModalitiesOf,
  thinkingLevelMap,
  type DoubaoModelInfo,
} from '../../domain/catalog/index.ts'
import { PURPOSE_HEADER, SESSION_HEADER } from '../../domain/session/index.ts'
import type { HostBridge } from '../host-bridge.ts'
import type { DoubaoShim } from '../shim/index.ts'
import { piAiRuntimeInfo, type PiAiGeneration } from './pi-ai-runtime.ts'

/** Provider idle ceiling while one stream read is outstanding. */
export const DOUBAO_STREAM_IDLE_TIMEOUT_MS = 300_000

/**
 * Fold a raw context into the normalized transcript shape pi-ai 1.x consumes.
 */
export function foldModernContext(context: Context): Context {
  const prompt = context.systemPrompt
  const tools = context.tools
  const hasPrompt = prompt !== undefined && prompt !== ''
  const hasTools = Array.isArray(tools) && tools.length > 0
  if (!hasPrompt && !hasTools) return context
  const system = {
    role: 'system',
    content: prompt ?? '',
    ...(hasTools ? { toolsAdded: tools } : {}),
    timestamp: 0,
  } as unknown as Message
  const { systemPrompt: _prompt, tools: _tools, ...rest } = context as Context & {
    systemPrompt?: string
    tools?: Context['tools']
  }
  return { ...rest, messages: [system, ...context.messages] } as Context
}

/**
 * Split a normalized transcript back into the flat 0.85 context shape.
 */
export function adaptLegacyPiAiContext(context: Context): Context {
  if (context === null || typeof context !== 'object') return context
  if (context.systemPrompt) return context
  const messages = Array.isArray(context.messages) ? context.messages : undefined
  if (messages === undefined) return context

  const systemTexts: string[] = []
  const rest: Message[] = []
  const toolState = new Map<string, NonNullable<Context['tools']>[number]>()
  let sawSystemMessage = false
  for (const message of messages) {
    const role = (message as { role?: unknown } | null)?.role
    if (role !== 'system') {
      rest.push(message)
      continue
    }
    sawSystemMessage = true
    const content = (message as { content?: unknown }).content
    if (typeof content === 'string' && content !== '') systemTexts.push(content)
    const removed = (message as { toolsRemoved?: unknown }).toolsRemoved
    if (Array.isArray(removed)) {
      for (const tool of removed) {
        const name = (tool as { name?: unknown } | null)?.name
        if (typeof name === 'string') toolState.delete(name)
      }
    }
    const added = (message as { toolsAdded?: unknown }).toolsAdded
    if (Array.isArray(added)) {
      for (const tool of added) {
        const name = (tool as { name?: unknown } | null)?.name
        if (typeof name === 'string') toolState.set(name, tool as NonNullable<Context['tools']>[number])
      }
    }
  }

  if (!sawSystemMessage) return context
  const systemPrompt = systemTexts.length > 0 ? systemTexts.join('\n\n') : undefined
  const tools = [...toolState.values()]
  return {
    ...context,
    ...systemPrompt === undefined ? {} : { systemPrompt },
    ...tools.length > 0 ? { tools } : {},
    messages: rest,
  }
}

export function transcript<T>(context: Context): T {
  return context as unknown as T
}

export function withLegacyContext(
  api: ProviderStreams,
  generation: PiAiGeneration,
): ProviderStreams {
  const prepare = (context: Context): Context =>
    generation === 'modern' ? foldModernContext(context) : adaptLegacyPiAiContext(context)
  return {
    ...api,
    stream: (model, context, options) =>
      api.stream(model, transcript<Parameters<typeof api.stream>[1]>(prepare(context)), options),
    streamSimple: (model, context, options) =>
      api.streamSimple(model, transcript<Parameters<typeof api.streamSimple>[1]>(prepare(context)), options),
  }
}

const INERT_AUTH: { credentials: CredentialStore; authContext: AuthContext } = {
  credentials: {
    async read() { return undefined },
    async list() { return [] },
    async modify() {
      throw new Error('dsh-doubao-connect: the doubao route has no pi-ai credential lifecycle')
    },
    async delete() {},
  },
  authContext: {
    async env() { return undefined },
    async fileExists() { return false },
  },
}

const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const

/**
 * Image-request budgets aligned across all 7 host fields (Spec §3, ADR-0005)
 * and paired with LoopbackShim's 64 MiB MAX_BODY_BYTES ceiling.
 */
export const REQUEST_IMAGE_BUDGETS = {
  maxRequestImages: 20,
  requestImageBudgetCount: 20,
  imageOffloadCountQuantum: 20,
  requestImageMaxBytes: 10 * 1024 * 1024,
  maxImageBytes: 10 * 1024 * 1024,
  maxRequestImageBytes: 42 * 1024 * 1024,
  requestImagePixelBudget: 16_777_216,
} as const

export function toPiModel(info: DoubaoModelInfo, baseUrl: string, providerId: string): Model<Api> {
  const levels = thinkingLevelMap(info)
  return {
    id: info.id,
    name: info.name,
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    input: inputModalitiesOf(info),
    cost: NO_COST,
    contextWindow: DOUBAO_CONTEXT_WINDOW,
    maxTokens: DOUBAO_MAX_TOKENS,
    reasoning: info.reasoning,
    thinkingLevelMap: levels,
    compat: { supportsReasoningEffort: info.reasoning },
  } as unknown as Model<Api>
}

export interface DoubaoAdapter {
  adapter: PiAiAdapter
  invalidate: () => void
  setEnabledModelIds(ids: string[] | undefined): void
}

export interface DoubaoAdapterOptions {
  shim: DoubaoShim
  hostBridge?: HostBridge
  enabledModelIds?: string[] | undefined
  modelsProvider?: () => readonly DoubaoModelInfo[]
  onBaseUrlReady?: () => void
  /** Resolve the host's durable attachment service for pi-ai image inputs. */
  resolveAttachments?: NonNullable<PiAiAdapterOptions['resolveAttachments']>
  /** Map a host attachment path into the active tool execution world. */
  resolveProcessPath?: (hostPath: string) => string | undefined
}

export function createDoubaoAdapter(options: DoubaoAdapterOptions): DoubaoAdapter {
  const { shim } = options
  const providerId = DOUBAO_PROVIDER
  const providerName = DOUBAO_PROVIDER_DISPLAY_NAME

  const bridge = options.hostBridge
  const modelsProvider = options.modelsProvider ?? (bridge ? () => bridge.getLiveModels() : () => DOUBAO_MODELS)
  const resolveAttachments = options.resolveAttachments ?? (bridge ? () => bridge.resolveAttachments() : undefined)
  const resolveProcessPath = options.resolveProcessPath ?? (bridge ? (hostPath: string) => bridge.resolveProcessPath(hostPath) : undefined)
  let enabledIds: string[] | undefined = options.enabledModelIds ?? bridge?.getEnabledModelIds()
  let syncBaseUrl: string | undefined = shim.baseUrlSync()
  if (syncBaseUrl === undefined) {
    void shim.baseUrl().then((resolved) => {
      syncBaseUrl = resolved
      profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])
      options.onBaseUrlReady?.()
    }).catch(() => {})
  }

  const buildModels = (): Model<Api>[] => {
    const address = syncBaseUrl
    if (address === undefined) return []
    const baseUrl = `${address}/v1`
    return enabledModelsOf(enabledIds, modelsProvider())
      .map(info => toPiModel(info, baseUrl, providerId))
  }

  const base = createProvider({
    id: providerId,
    name: providerName,
    auth: {
      apiKey: {
        name: 'Doubao loopback shim secret',
        async resolve({ credential }) {
          const apiKey = credential?.key
          return apiKey === undefined || apiKey.length === 0
            ? undefined
            : { auth: { apiKey }, source: 'Doubao' }
        },
      },
    },
    models: buildModels(),
    api: withLegacyContext(openAICompletionsApi(), piAiRuntimeInfo().generation),
  })

  const provider: Provider = { ...base, getModels: () => buildModels() }

  const profile: ResolvedPiAiProviderProfile = {
    provider: providerId,
    displayName: providerName,
    streamIdleTimeoutMs: DOUBAO_STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy(undefined, 'dsh-doubao-connect retryPolicy'),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider: provider as unknown as NonNullable<ResolvedPiAiProviderProfile['piProvider']>,
  }

  let profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])

  const adapter = new PiAiAdapter({
    profiles: () => profiles,
    prepareHeaders: (request, headers) => {
      if (request.sessionId !== undefined) headers.set(SESSION_HEADER, String(request.sessionId))
      if (request.purpose !== undefined) headers.set(PURPOSE_HEADER, String(request.purpose))
      return headers
    },
    auth: INERT_AUTH,
    resolveApiKey: async () => shim.token(),
    ...(resolveAttachments === undefined
      ? {}
      : {
          resolveAttachments,
          resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
            attachments,
            hostPath => resolveProcessPath?.(hostPath),
            ref,
          ),
        }),
  })

  return {
    adapter,
    invalidate: () => {
      syncBaseUrl ??= shim.baseUrlSync()
      profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])
    },
    setEnabledModelIds: (ids) => {
      enabledIds = ids
      syncBaseUrl ??= shim.baseUrlSync()
      profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])
    },
  }
}
