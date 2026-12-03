/**
 * Compatibility facade re-exporting `src/domain/session/` (pending #19 cleanup).
 *
 * @module dsh-doubao-connect/session
 */
export {
  ConversationStore,
  PURPOSE_HEADER,
  SESSION_HEADER,
  SESSION_MAX_ENTRIES,
  SESSION_TTL_MS,
  TITLE_PURPOSE,
  continuationDelta,
  isContinuation,
  resolveSessionKey,
  sessionKeyOf,
  type InboundMessage,
  type SessionAffinity,
  type SessionState,
} from './domain/session/index.ts'
