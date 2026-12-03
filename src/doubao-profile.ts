/**
 * Compatibility delegate to `src/infra/account/profile.ts` (expand-contract; removed in #17/#19).
 *
 * Profile detection checks for `'Default', 'Network', 'Cookies'` under the Doubao User Data dir.
 *
 * @module dsh-doubao-connect/profile
 */
export {
  PROFILE_ENV,
  currentProfileOverride,
  describeProfileLocation,
  extractUserDataDir,
  findDoubaoUserDataDir,
  listDoubaoProfiles,
  looksLikeProfile,
  resolveUserProvided,
  setProfileOverride,
  type DoubaoProfileLocation,
  type ProfileProbeDeps,
  type ProfileSource,
} from './infra/account/profile.ts'
