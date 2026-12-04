/**
 * Public barrel for `src/app/turn/`.
 *
 * @module dsh-doubao-connect/app/turn
 */
export {
  LOCAL_IMAGE_MAX_BYTES,
  LOCAL_IMAGE_TIMEOUT_MS,
  imageMarkdownLocal,
  type ImageLocalDeps,
} from './image-local.ts'

export {
  describeRequestedModel,
  requestOptions,
  type InboundChatMessage,
  type InboundChatRequest,
  type TurnEvent,
  type TurnExecuteInput,
  type TurnExecuteResult,
  type TurnExecutorDeps,
  type UploadImagesFn,
} from './turn-types.ts'

export { TurnExecutor } from './turn-executor.ts'
