/**
 * Compatibility delegate to `src/infra/account/` (expand-contract; removed in #17/#19).
 *
 * Sealed credentials live under `~/.dsh/dsh-doubao-connect-credentials-browser.dpapi`.
 *
 * @module dsh-doubao-connect/auth
 */
export {
  BROWSER_CACHE_FILENAME,
  CORE_AUTH_COOKIE_NAMES,
  CREDENTIAL_TTL_MS,
  REQUIRED_COOKIE_NAMES,
  browserCachePath,
  clearBrowserCredentials,
  clearCredentialCache,
  hasBrowserCredentials,
  invalidateCredentialCache,
  loadBrowserCredentials,
  loadDoubaoCredentials,
  parseSidGuardExpiry,
  saveBrowserCredentials,
  type DoubaoCredentials,
} from './infra/account/credentials.ts'

export {
  PROFILE_ENV,
  describeProfileLocation,
  extractUserDataDir,
  findDoubaoUserDataDir,
  listDoubaoProfiles,
  looksLikeProfile,
  resolveUserProvided,
  setProfileOverride,
  type DoubaoProfileLocation,
  type ProfileSource,
} from './infra/account/profile.ts'
