/**
 * Public barrel for `src/app/turn/`.
 *
 * @module dsh-doubao-connect/app/turn
 */
export {
  collectImages,
  imageMarkdownLocal,
  parseDataUrl,
  type PendingImage,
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
  type TurnStreamCallbacks,
  type UploadImageFn,
  type UploadImagesFn,
} from './turn-types.ts'

export { TurnExecutor } from './turn-executor.ts'
