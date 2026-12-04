/**
 * Public barrel for `src/app/cli/`.
 *
 * @module dsh-doubao-connect/app/cli
 */
export { isCliMainEntry } from './cli-entry.ts'
export { main as runProbeCli } from './cli-probe.ts'
export {
  DoubaoUpstreamError,
  classifyDoubaoFailure,
  runDoctor,
  runDoctorCli,
  type CheckStatus,
  type DoctorCheck,
  type DoctorCliDeps,
  type DoctorReport,
} from './cli-doctor.ts'
