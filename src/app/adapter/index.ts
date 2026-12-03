/**
 * Public barrel for `src/app/adapter/`.
 *
 * @module dsh-doubao-connect/app/adapter
 */
export {
  DOUBAO_STREAM_IDLE_TIMEOUT_MS,
  REQUEST_IMAGE_BUDGETS,
  adaptLegacyPiAiContext,
  createDoubaoAdapter,
  foldModernContext,
  toPiModel,
  transcript,
  withLegacyContext,
  type DoubaoAdapter,
  type DoubaoAdapterOptions,
} from './doubao-adapter.ts'

export {
  generationOf,
  piAiRuntimeFor,
  piAiRuntimeInfo,
  type PiAiGeneration,
  type PiAiRuntimeInfo,
} from './pi-ai-runtime.ts'
