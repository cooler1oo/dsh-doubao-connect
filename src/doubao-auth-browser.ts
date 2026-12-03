/**
 * Compatibility delegate to `src/infra/account/` (expand-contract; removed in #17/#19).
 *
 * @module dsh-doubao-connect/auth-browser
 */
export {
  browserCandidates,
  browserProfileDir,
  captureFingerprintFromPort,
  findBrowser,
  loginBrowserArgs,
  openSocket,
  type SocketLike,
} from './infra/account/cdp-client.ts'

export {
  browserFingerprintPath,
  fingerprintFromRequest,
  readBrowserFingerprint,
  sanitizeFingerprintQuery,
  writeBrowserFingerprint,
  type BrowserFingerprint,
  type WebFingerprint,
} from './infra/account/fingerprint.ts'

export {
  browserLogin,
  captureBrowserFingerprint,
  type BrowserCaptureOptions,
  type BrowserCaptureResult,
  type BrowserLoginOptions,
  type BrowserLoginResult,
} from './infra/account/browser-login.ts'
