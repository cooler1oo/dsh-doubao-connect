/**
 * Public barrel for `src/domain/wire/` (pure protocol codec, zero Node I/O).
 *
 * @module dsh-doubao-connect/domain/wire
 */
export {
  ACCOUNT_ENDPOINT,
  ACTION_BAR_BRIEF_LIST_ENDPOINT,
  CHAT_ENDPOINT,
  CHAT_STOP_ENDPOINT,
  DEFAULT_BOT_ID,
  QUOTA_ENDPOINT,
  TOOL_LOCAL_ACK_ENDPOINT,
  TOOL_LOCAL_COMPLETE_ENDPOINT,
  TOOL_LOCAL_UPLOAD_ENDPOINT,
  type ChatRequestOptions,
  type DoubaoAttachment,
  type DoubaoChatResult,
  type DoubaoContextWindowUsage,
  type DoubaoImage,
  type DoubaoMessage,
  type DoubaoUpstreamTelemetry,
  type DoubaoUsage,
  type StreamCallbacks,
  type StreamFrame,
  type TaskEnvContext,
} from './types.ts'

export {
  CODE_INVALID_PARAM,
  CODE_RATE_LIMITED,
  CODE_SESSION_DEAD,
  CODE_TASK_RUNTIME_UNAVAILABLE,
  DOUBAO_ERROR_HINTS,
  DOUBAO_MAX_BODY_BYTES,
  DoubaoUpstreamError,
  KIND_STATUS,
  classifyDoubaoFailure,
  describeDoubaoFailure,
  errorCodeFor,
  isContentModerationNotice,
  isInvalidParamFailure,
  isRetryableFailure,
  isRiskChallengeFailure,
  overflowIfOversized,
  utf8ByteLength,
  type DoubaoErrorKind,
  type DoubaoUpstreamErrorMeta,
} from './errors.ts'

export {
  buildChatBody,
  buildGeneralTaskParam,
  taskModeEnabled,
  withImagePrefix,
  type BuildChatBodyRuntimeHints,
} from './request-body.ts'

export {
  THINKING_BLOCK_TYPE,
  assembleReplyText,
  collectBlocks,
  createBlockCollectState,
  extractModel,
  type BlockCollectState,
} from './block-collector.ts'

export {
  StreamAssembler,
  isProgressFrame,
  parseFrames,
} from './sse-frames.ts'

export {
  buildImagePrompt,
  buildPrompt,
  fitPromptToByteBudget,
  flattenContent,
  imageMarkdown,
  markdownSafeUrl,
  type FitPromptOptions,
} from './prompt-builder.ts'

export {
  IMAGE_ONLY_PLACEHOLDER_TEXT,
  MAX_INLINE_IMAGES,
  MAX_INLINE_IMAGES_TOTAL_BYTES,
  MAX_INLINE_IMAGE_BYTES,
  SUPPORTED_INLINE_IMAGE_MIME_EXT,
  SVG_INLINE_MAX_BYTES,
  assertInlineImagesWithinLimits,
  contentHasImageUrl,
  extractVisionFromMessages,
  parseInlineDataUrl,
  type InlineImage,
  type SvgInlineText,
  type VisionExtractionResult,
} from './vision-input.ts'
