/**
 * Compatibility facade re-exporting `src/domain/stats/` (pending #19 cleanup).
 *
 * @module dsh-doubao-connect/stats
 */
export {
  DOUBAO_STATS_MAX_SESSIONS,
  DoubaoStatsTracker,
  type DoubaoLastTurnStatsView,
  type DoubaoModelStatsView,
  type DoubaoSessionStatsEntryView,
  type DoubaoStatsView,
  type RecordFailureInput,
  type RecordSuccessInput,
} from './domain/stats/index.ts'
