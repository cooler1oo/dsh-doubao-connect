/**
 * Public barrel for `src/infra/account/`.
 *
 * @module dsh-doubao-connect/infra/account
 */
export {
  DpapiBlobRejectedError,
  dpapiCall,
  dpapiChildEnv,
  resolveSystemPowershellPath,
} from './dpapi.ts'

export {
  BROWSER_CACHE_FILENAME,
  CORE_AUTH_COOKIE_NAMES,
  CREDENTIAL_TTL_MS,
  REQUIRED_COOKIE_NAMES,
  browserCachePath,
  clearBrowserCredentials,
  clearCredentialCache,
  formatCookieHeader,
  hasBrowserCredentials,
  invalidateCredentialCache,
  loadBrowserCredentials,
  loadDoubaoCredentials,
  parseSidGuardExpiry,
  readBrowserCredentials,
  saveBrowserCredentials,
  type DoubaoCredentials,
  type ReadBrowserCredentialsResult,
} from './credentials.ts'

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
} from './profile.ts'

export {
  FINGERPRINT_MISSING_CODE,
  FingerprintMissingError,
  browserFingerprintPath,
  clearBrowserFingerprint,
  fingerprintFromRequest,
  isValidWebFingerprint,
  readAccountFingerprint,
  readBrowserFingerprint,
  requireWebFingerprint,
  sanitizeFingerprintQuery,
  writeBrowserFingerprint,
  type BrowserFingerprint,
  type WebFingerprint,
} from './fingerprint.ts'

export {
  buildApiHeaders,
  buildApiQueryUrl,
  buildImageXHeaders,
  buildTosHeaders,
  type ApiHeadersInput,
  type ImageXHeadersInput,
  type TosHeadersInput,
} from './headers.ts'

export {
  DEFAULT_DEBUG_PORT,
  LOGIN_URL,
  allocateDebugPort,
  browserCandidates,
  browserProfileDir,
  captureFingerprintFromPort,
  cdpCommand,
  chatTarget,
  clearCdpCookiesAndReload,
  findBrowser,
  loginBrowserArgs,
  openSocket,
  probeDevtools,
  readCdpCookies,
  readFingerprintViaCdp,
  sleep,
  terminateBrowser,
  waitForChatTarget,
  waitForDevtools,
  type CdpCookie,
  type SocketLike,
} from './cdp-client.ts'

export {
  FINGERPRINT_CAPTURE_MAX_ATTEMPTS,
  FINGERPRINT_CAPTURE_TIMEOUT_MS,
  browserLogin,
  captureBrowserFingerprint,
  type BrowserCaptureOptions,
  type BrowserCaptureResult,
  type BrowserLoginDeps,
  type BrowserLoginOptions,
  type BrowserLoginResult,
} from './browser-login.ts'

export {
  officialChatLaunchArgs,
  openOfficialChat,
  type OpenOfficialChatOptions,
  type OpenOfficialChatResult,
} from './open-official-chat.ts'

export {
  CODE_RISK_RATE_LIMITED,
  DEFAULT_RISK_COOLDOWN_MS,
  RiskCircuitBlockedError,
  RiskCircuitStore,
  defaultRiskStatePath,
  type RiskCircuitState,
  type RiskCircuitStoreOptions,
} from './risk-circuit.ts'

export {
  MAX_TOS_CACHE_ENTRIES,
  STS_EXPIRY_SAFETY_MARGIN_MS,
  TOS_CACHE_TTL_MS,
  TosMetadataCache,
  isStsTicketUsable,
  type StsUploadTicket,
  type TosMetadataCacheOptions,
  type TosObjectMetadata,
} from './tos-cache.ts'

export {
  AccountSession,
  DEFAULT_TURN_INTERVAL_MS,
  DEFAULT_TURN_JITTER_MS,
  TurnSlotReentrancyError,
  abortableSleep,
  type AccountSessionOptions,
  type TurnLease,
} from './account-session.ts'

export {
  NoAvailableAccountError,
  SingleAccountSessionProvider,
  type AccountSessionProvider,
} from './session-provider.ts'
