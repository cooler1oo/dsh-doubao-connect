/**
 * Settings persistence (`/save`) and browser sign-in (`/auth`) HTTP routes.
 *
 * @module dsh-doubao-connect/app/status/save-auth-routes
 */
import {
  DOUBAO_AUTH_PATH,
  DOUBAO_SAVE_PATH,
  type DoubaoAuthView,
} from '../../shared/index.ts'
import {
  browserLogin,
  invalidateCredentialCache,
  loadDoubaoCredentials,
  parseSidGuardExpiry,
  saveBrowserCredentials,
  type AccountSession,
  type AccountSessionProvider,
  type BrowserLoginResult,
} from '../../infra/account/index.ts'
import { invalidateDiscovery } from '../../infra/discovery/index.ts'
import { invalidateQuotaCache } from '../../infra/quota/index.ts'
import { SettingsStore } from '../../infra/settings/index.ts'
import { invalidateRenewals } from '../../infra/upstream/index.ts'
import { guardStatusRequest, readJsonBody, safeMessage, sendJson, type WebServerLike } from './http-helpers.ts'

export { DOUBAO_AUTH_PATH, DOUBAO_SAVE_PATH }
export type { DoubaoAuthView }

const WRITABLE_FIELDS = new Set(['enabledModelIds', 'toolEmulation'])

export function registerDoubaoSaveRoute(
  ctx: { webServer: WebServerLike },
  deps: {
    store?: SettingsStore
    write?: (field: string, value: unknown) => void
    read?: () => unknown
    onApplied?: (field: string, value: unknown) => void
    diagnostics?: () => unknown
  } = {},
): () => void {
  const store = deps.store ?? new SettingsStore()
  const readSettings = deps.read ?? (() => store.read())
  const writeSetting = deps.write ?? ((field: string, value: unknown) => { store.write(field, value) })
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_SAVE_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST' && req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guardStatusRequest(req, res, { write: req.method === 'POST' })) return
      if (req.method === 'GET') {
        try {
          sendJson(res, 200, { ok: true, value: readSettings() })
        } catch (error: unknown) {
          sendJson(res, 500, { ok: false, error: safeMessage(error) })
        }
        return
      }
      try {
        const body = await readJsonBody(req) as { field?: unknown; value?: unknown } | undefined
        const field = body?.field
        if (typeof field !== 'string' || !WRITABLE_FIELDS.has(field)) {
          sendJson(res, 400, { error: `field must be one of: ${[...WRITABLE_FIELDS].join(', ')}` })
          return
        }
        const value = body?.value
        const valid = field === 'enabledModelIds'
          ? Array.isArray(value) && value.every(entry => typeof entry === 'string')
          : typeof value === 'boolean'
        if (!valid) {
          sendJson(res, 400, { error: `invalid value for ${field}` })
          return
        }
        writeSetting(field, value)
        deps.onApplied?.(field, value)
        sendJson(res, 200, {
          ok: true,
          value: readSettings(),
          ...(deps.diagnostics === undefined ? {} : { diagnostics: deps.diagnostics() }),
        })
      } catch (error: unknown) {
        sendJson(res, 500, {
          ok: false,
          errorName: (error as Error)?.name ?? 'unknown',
          error: safeMessage(error),
        })
      }
    },
  })
}

function authView(session?: AccountSession): DoubaoAuthView {
  const credentials = session !== undefined ? session.getCredentials() : loadDoubaoCredentials()
  const expiresAt = credentials.ok ? parseSidGuardExpiry(credentials.pairs) : null
  return {
    ok: true,
    signedIn: credentials.ok,
    expiresAt,
    daysLeft: expiresAt === null ? null : Math.max(0, Math.round((expiresAt - Date.now()) / 86_400_000)),
    detail: credentials.ok ? null : (credentials.reason ?? null),
  }
}

export function registerDoubaoAuthRoute(
  ctx: { webServer: WebServerLike },
  deps: {
    sessionProvider?: AccountSessionProvider
    session?: AccountSession
    browserLogin?: () => Promise<BrowserLoginResult>
    saveCredentials?: (pairs: Map<string, string>) => void
    onSignedIn?: () => void
  } = {},
): () => void {
  const runLogin = deps.browserLogin ?? (() => browserLogin())
  const persistCredentials = deps.saveCredentials ?? ((pairs: Map<string, string>) => { saveBrowserCredentials(pairs) })
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_AUTH_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guardStatusRequest(req, res, { write: req.method === 'POST' })) return
      const session = deps.session ?? deps.sessionProvider?.getPrimary()

      if (req.method === 'GET') {
        try {
          sendJson(res, 200, authView(session))
        } catch (error: unknown) {
          sendJson(res, 200, {
            ok: false, signedIn: false, expiresAt: null,
            daysLeft: null, detail: safeMessage(error),
          } satisfies DoubaoAuthView)
        }
        return
      }

      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        sendJson(res, 400, { error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as { action?: unknown }
      if (payload.action !== 'login') {
        sendJson(res, 400, { error: 'action must be "login"' })
        return
      }

      let result: BrowserLoginResult
      try {
        result = await runLogin()
      } catch (error: unknown) {
        sendJson(res, 200, { ...authView(session), signedIn: false, detail: safeMessage(error) } satisfies DoubaoAuthView)
        return
      }
      if (result.ok !== true || result.pairs === undefined) {
        sendJson(res, 200, {
          ...authView(session), signedIn: false,
          detail: result.reason ?? '浏览器登录未完成',
        } satisfies DoubaoAuthView)
        return
      }
      try {
        persistCredentials(result.pairs)
        invalidateCredentialCache()
        invalidateRenewals()
        invalidateQuotaCache(session?.accountId)
        invalidateDiscovery()
        session?.onRelogin(result.pairs, result.capturedFingerprint)
        deps.onSignedIn?.()
        sendJson(res, 200, authView(session))
      } catch (error: unknown) {
        sendJson(res, 200, {
          ...authView(session), signedIn: false,
          detail: `登录成功但凭据保存失败：${safeMessage(error)}`,
        } satisfies DoubaoAuthView)
      }
    },
  })
}
