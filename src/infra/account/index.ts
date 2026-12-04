/**
 * Public barrel for `src/infra/account/`.
 *
 * @module dsh-doubao-connect/infra/account
 */
export {
  DPAPI_TIMEOUT_MS,
  DpapiBlobRejectedError,
  DpapiTimeoutError,
  dpapiCall,
  dpapiChildEnv,
  parseDpapiStdout,
  resolveSystemPowershellPath,
  type DpapiCallDeps,
} from './dpapi.ts'

export {
  BROWSER_CACHE_FILENAME,
  CORE_AUTH_COOKIE_NAMES,
  CREDENTIAL_TTL_MS,
  REQUIRED_COOKIE_NAMES,
  browserCachePath,
  clearBrowserCredentials,
  formatCookieHeader,
  hasBrowserCredentials,
  loadBrowserCredentials,
  parseSidGuardExpiry,
  readBrowserCredentials,
  saveBrowserCredentials,
  type DoubaoCredentials,
  type ReadBrowserCredentialsResult,
} from './credentials.ts'

export {
  PROFILE_CACHE_TTL_MS,
  PROFILE_ENV,
  currentProfileOverride,
  describeProfileLocation,
  extractUserDataDir,
  findDoubaoUserDataDir,
  listDoubaoProfiles,
  looksLikeProfile,
  resetProfileProbeCache,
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
  TASKKILL_TIMEOUT_MS,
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
  resolveSystem32Binary,
  sleep,
  terminateBrowser,
  verifySessionViaCdp,
  waitForChatTarget,
  waitForDevtools,
  type CdpCookie,
  type FindBrowserDeps,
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
  type DoubaoApiRequestOptions,
  type DoubaoHttpResult,
  type DoubaoRawRequestOptions,
  type TurnLease,
} from './account-session.ts'

export {
  NoAvailableAccountError,
  SingleAccountSessionProvider,
  type AccountSessionProvider,
} from './session-provider.ts'
