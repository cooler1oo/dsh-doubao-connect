/**
 * The Doubao pi-ai provider, registered into the Harness LLM seam.
 *
 * Assembly follows the public `dsh-llm-pi-ai` extension points, as used by
 * `dsh-connect-workbuddy`:
 *
 *   createProvider(...)  ->  a pi-ai Provider whose models all point at the
 *                           loopback shim's OpenAI-shaped surface
 *   PiAiAdapter          ->  the Harness-facing adapter built from a resolved
 *                           provider profile
 *
 * The shim (not this file) owns the Doubao dialect and all inbound hardening;
 * this module only decides what the picker shows and how failures are labelled.
 *
 * 参考：corrinehu/dsh-workbuddy-connect（MIT，Copyright (c) 2026 Corrine Hu）
 *   — pi-ai provider 的装配方式（createProvider + openAICompletionsApi +
 *     inert auth plane + 用 shim 的进程内 secret 作为 apiKey）由该项目实现。
 *
 * @module dsh-doubao-connect/adapter
 */
import { createProvider } from '@earendil-works/pi-ai'
import type { Api, AuthContext, Context, CredentialStore, Message, Model, Provider, ProviderStreams } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { piAiRuntimeInfo } from './pi-ai-runtime.ts'
import type { PiAiGeneration } from './pi-ai-runtime.ts'
import type { DoubaoShim } from './doubao-shim.ts'
import { PURPOSE_HEADER, SESSION_HEADER } from './doubao-session.ts'
import {
  DOUBAO_CONTEXT_WINDOW,
  DOUBAO_MAX_TOKENS,
  DOUBAO_MODELS,
  DOUBAO_PROVIDER,
  DOUBAO_PROVIDER_DISPLAY_NAME,
  DOUBAO_REASONING_LEVELS,
  enabledModelsOf,
  inputModalitiesOf,
  levelIdOf,
  type DoubaoModelInfo,
} from './doubao-catalog.ts'

/** Provider idle ceiling while one stream read is outstanding. */
export const DOUBAO_STREAM_IDLE_TIMEOUT_MS = 300_000

/**
 * Fold a raw context into the normalized transcript shape pi-ai 1.x consumes.
 *
 * pi-ai 1.x folds the system prompt and tool declarations into `messages[0]`
 * and removes the top-level fields. Doing the same here before calling the
 * provider API prevents the prompt/tools from being silently dropped. The
 * operation is idempotent: an already-normalized context has no top-level
 * prompt/tools and is returned unchanged.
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
 *
 * Legacy pi-ai reads `systemPrompt`/`tools` from the envelope and does not
 * understand a `system` message inside `messages` (its token estimator
 * reads `block.name.length` on the string content and throws). The reverse
 * conversion is also idempotent: a flat context is returned unchanged.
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

/**
 * Present an adapted context as the type the provider API currently expects.
 *
 * pi-ai 1.x brands its provider-facing `TranscriptContext` with a unique
 * symbol, so a plain `Context` fails typecheck with TS2345. This single
 * helper asserts exactly what the brand protects: the call site has already
 * performed the normalization the brand stands for. Do not import
 * `normalizeContext` — it does not exist in 0.85 and would be undefined at
 * runtime on legacy hosts.
 */
export function transcript<T>(context: Context): T {
  return context as unknown as T
}

/**
 * Wrap a provider API so both stream entry points receive a context the
 * resolved pi-ai generation can consume. Both branches are idempotent.
 */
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


/**
 * Inert pi-ai auth plane.
 *
 * The Doubao route authenticates only through the shim's per-process shared
 * secret (resolved as the OpenAI apiKey) plus the cookie jar the shim reads
 * from the local profile. pi-ai's own credential lifecycle and ambient
 * discovery must never manufacture a credential here.
 */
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

/** No per-token pricing is knowable for a subscription quota; report zero. */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const

/** Image-request budgets: this route is text-only, so the caps are inert.
 * 0.2.2's resolved profile additionally requires the two count-style fields;
 * values are deliberately far above the host's 50 so they never constrain a
 * text-only route. */
const REQUEST_IMAGE_BUDGETS = {
  maxRequestImages: 1_000_000,
  imageOffloadCountQuantum: 1_000_000,
  maxRequestImageBytes: 20_971_520,
  requestImagePixelBudget: 4_194_304,
  requestImageMaxBytes: 1_048_576,
  maxImageBytes: 1_048_576,
  requestImageBudgetCount: 14,
} as const

/**
 * Thinking level map for an entry.
 *
 * The map is a TRANSLATION, not a passthrough: pi-ai spells levels OpenAI's way
 * (`low`, `medium`, `high`) while Doubao publishes 低 / 中 / 高 / 极高 / 最高.
 * Doubao's own ids are sent as the values so the shim can hand them straight to
 * `streamChat` without a second lookup — see `toDoubaoLevel` in the shim.
 *
 * Declared rungs only: the picker must offer exactly what the model's menu
 * offers. Clamping an out-of-range index onto the last rung is what made a
 * 3-rung model show six options, three of them pointing at the same upstream
 * value. A rung the model does not declare is `null` (pi-ai's "not offered"),
 * never a neighbour's ordinal. `minimal` and `off` are not mapped either —
 * Doubao has no such rungs and pinning them to the weakest one advertised a
 * setting the model does not have.
 */
function thinkingLevelMap(info: DoubaoModelInfo): Record<string, string | null> {
  const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
  if (!info.reasoning) {
    return Object.fromEntries(levels.map((level) => [level, null]))
  }
  // The rungs are the MODEL's own, from the client menu: GLM publishes 低/高/最高
  // (3/5/7) and would answer 中 with whatever it likes. The nth declared rung
  // carries the nth pi-ai level, in the menu's order — positional, so the
  // ordinal sent upstream stays exactly the one the catalog gave.
  const rungs = ladderOf(info)
  const pick = (index: number): string | null => {
    const rung = rungs[index]
    return rung === undefined ? null : levelIdOf(rung)
  }
  return {
    // Explicit null, not an omitted key: pi-ai reads a MISSING key as "supported"
    // for every level except xhigh/max, so only null hides an undeclared rung.
    off: null,
    minimal: null,
    low: pick(0),
    medium: pick(1),
    high: pick(2),
    xhigh: pick(3),
    max: pick(4),
  }
}

/**
 * The wire ordinals a model offers, weakest first.
 *
 * Falls back to the catalog-wide ladder for models whose source does not state
 * one (the IndexedDB cache, and the static catalog itself).
 */
function ladderOf(info: DoubaoModelInfo): number[] {
  const declared = (info.reasoningOptions ?? [])
    .map((option) => option.level)
    .filter((level) => Number.isFinite(level))
  // The fallback is the VERIFIED rungs, not the whole catalog: a model whose source
  // states no ladder (static catalog, IndexedDB cache) must not be offered 极高/最高
  // on the strength of another model's menu entry.
  const rungs = declared.length > 0
    ? declared
    : DOUBAO_REASONING_LEVELS.filter((level) => level.verified).map((level) => level.level)
  // MENU ORDER, not numeric order: 自动 declares 低(3) / 中(8) / 高(5), so sorting
  // would advertise 高 as the middle rung and 8 as the strongest — exactly
  // backwards. De-duplicating keeps a repeated ordinal from drawing twice.
  return [...new Set(rungs)]
}

/**
 * Build one pi-ai model descriptor pointing at the loopback shim.
 *
 * Exported for the capability test: `input` is the single switch that decides
 * whether pi-ai sends an attached picture at all, so it is asserted directly
 * rather than through DSH's own model list (which does not carry it).
 */
export function toPiModel(info: DoubaoModelInfo, baseUrl: string, providerId: string): Model<Api> {
  const levels = thinkingLevelMap(info)
  return {
    id: info.id,
    name: info.name,
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    // pi-ai only emits image blocks for a model whose input lists 'image', so this
    // value IS the switch that makes an attached picture travel at all — and it is
    // the same expression the picker's discovery row uses.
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
  /** Rebuild the adapter's provider snapshot; call after a catalog change. */
  invalidate: () => void
  /**
   * Replace the ticked catalog ids and rebuild the snapshot.
   *
   * This is the ONLY effect the card's checklist has: it decides which entries
   * exist in DSH's model picker. Which one is actually used is the session's
   * choice, sent per request as `model_item_key`.
   *
   * `undefined` means "never configured" and serves the whole catalog; `[]`
   * serves nothing, which is a legitimate user choice.
   */
  setEnabledModelIds(ids: string[] | undefined): void
}

export interface DoubaoAdapterOptions {
  shim: DoubaoShim
  /** Initial ticked ids, or undefined for "never configured". */
  enabledModelIds?: string[] | undefined
  /**
   * Where the current catalog comes from. Defaults to the static list; the
   * plugin passes the DISCOVERED list so a model Doubao ships reaches this
   * provider without waiting for a plugin release. Called on every rebuild, so
   * it must be cheap — `liveModels()` memoises it.
   */
  modelsProvider?: () => readonly DoubaoModelInfo[]
  /**
   * Fires once after an initially-unbound loopback shim settles on its port,
   * so callers can re-emit adapter availability (`adapterRelease.replace`).
   */
  onBaseUrlReady?: () => void
}

/**
 * Assemble the adapter.
 *
 * Every model's `baseUrl` is re-resolved per read so the shim's ephemeral port
 * applies from the first snapshot after startup.
 */
export function createDoubaoAdapter(options: DoubaoAdapterOptions): DoubaoAdapter {
  const { shim } = options
  const providerId = DOUBAO_PROVIDER
  const providerName = DOUBAO_PROVIDER_DISPLAY_NAME

  /**
   * Which catalog ids are currently in force, or undefined for "never
   * configured" (serve everything). Updated by {@link setEnabledModelIds} when
   * the user saves a different checklist selection.
   */
  let enabledIds: string[] | undefined = options.enabledModelIds

  // pi-ai's `getModels` is synchronous and the shim's port binds asynchronously,
  // so the adapter warms the port once up front and reads the settled value.
  // `invalidate()` re-reads it; a failed bind leaves the catalog empty rather
  // than publishing a model pointed at `undefined`.
  let syncBaseUrl: string | undefined = shim.baseUrlSync()
  if (syncBaseUrl === undefined) {
    void shim.baseUrl().then((resolved) => {
      syncBaseUrl = resolved
      profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])
      options.onBaseUrlReady?.()
    }).catch(() => {})
  }

  const buildModels = (): Model<Api>[] => {
    // The OpenAI SDK pi-ai drives appends `/chat/completions` to baseURL, so
    // the shim's routes line up with the `/v1` prefix in place. Until the port
    // is bound there is nothing to publish; an empty snapshot is legal and the
    // next read (once `invalidate()` runs) fills it in.
    const address = syncBaseUrl
    if (address === undefined) return []
    const baseUrl = `${address}/v1`
    // Filtered by the checklist selection, drawn from the CURRENT catalog (the
    // discovered one when the client cache yields it). A model Doubao adds shows
    // up here on the next rebuild rather than after a plugin release.
    return enabledModelsOf(enabledIds, (options.modelsProvider ?? (() => DOUBAO_MODELS))())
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
    // The OpenAI-completions shape is already the shim's contract; the shim
    // forwards the requested model to Doubao as `model_item_key`.
    api: withLegacyContext(openAICompletionsApi(), piAiRuntimeInfo().generation),
  })

  // `getModels` is delegated to a live read so stream dispatch still runs
  // through the constructed provider while the catalog answer can be rebuilt.
  const provider: Provider = { ...base, getModels: () => buildModels() }

  const profile: ResolvedPiAiProviderProfile = {
    provider: providerId,
    displayName: providerName,
    streamIdleTimeoutMs: DOUBAO_STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy(undefined, 'dsh-doubao-connect retryPolicy'),
    configuredMaxTokens: new Map(),
    // The catalog is static, so no model is known-bad up front. The route must
    // not pre-condemn a model that the shim would serve fine.
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    // TYPE ESCAPE, deliberately narrow and documented.
    //
    // `dsh-llm-pi-ai` declares `piProvider` with the pi-ai types from ITS OWN
    // dependency tree, while this module imports pi-ai directly. npm can
    // therefore install two different copies (the dev pin is `^0.85.1`, the host
    // runs 0.87.1) and TypeScript then refuses to relate the two `Provider`
    // types — even though at RUNTIME both are the same package and the host
    // supplies exactly one. The two copies even declare a private field of the
    // same name, so nothing but the package identity makes them distinct.
    //
    // The difference is confined to API surface this plugin never uses: the only
    // API it builds is `openAICompletionsApi()`. Casting through `unknown` at
    // this single boundary therefore discards a difference that cannot occur on
    // this code path, rather than papering over a real one.
    //
    // This is a DEVELOPMENT-TREE artifact only. The published bundle keeps pi-ai
    // external (see tsdown.config.ts `neverBundle`), so the host's single copy is
    // what actually loads.
    piProvider: provider as unknown as NonNullable<ResolvedPiAiProviderProfile['piProvider']>,
  }

  // Replacing (not mutating) the map forces the next profiles read to rebuild.
  let profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])

  const adapter = new PiAiAdapter({
    profiles: () => profiles,
    // The Harness stamps each call with the session it belongs to; forwarding it
    // lets the shim keep one Doubao conversation per session instead of guessing
    // from the transcript's opening. Loopback-only: the shim never forwards it.
    prepareHeaders: (request, headers) => {
      if (request.sessionId !== undefined) headers.set(SESSION_HEADER, String(request.sessionId))
      // The host also says WHY it is calling: the title provider reuses the
      // session id, so the shim must know not to continue that thread.
      if (request.purpose !== undefined) headers.set(PURPOSE_HEADER, String(request.purpose))
      return headers
    },
    auth: INERT_AUTH,
    // The shim's per-process shared secret becomes the OpenAI apiKey, which
    // pi-ai sends as `Authorization: Bearer`. The shim validates it and never
    // forwards it upstream.
    resolveApiKey: async () => shim.token(),
  })

  return {
    adapter,
    invalidate: () => {
      // Re-read the port in case the warm-up above has not settled yet.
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