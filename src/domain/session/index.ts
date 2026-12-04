/**
 * Public barrel for `src/domain/session/`.
 *
 * @module dsh-doubao-connect/domain/session
 */
export { sha256Hex } from './sha256.ts'
export {
  ConversationStore,
  PURPOSE_HEADER,
  SESSION_HEADER,
  SESSION_MAX_ENTRIES,
  SESSION_TTL_MS,
  TITLE_PURPOSE,
  continuationDelta,
  countNonSystemMessages,
  isContinuation,
  messagesPrefixHash,
  resolveSessionKey,
  sessionKeyOf,
  type InboundMessage,
  type SessionAffinity,
  type SessionState,
} from './conversation-store.ts'
