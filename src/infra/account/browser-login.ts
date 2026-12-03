/**
 * Browser sign-in state machine (ADR-0001 & ADR-0002).
 *
 * Uses the persistent `LoginProfile` with `--disable-extensions`, captures the
 * live cookie jar over CDP, and treats `WebFingerprint` capture as a MANDATORY
 * phase (15s timeout + 1 retry). If fingerprint capture fails after both
 * attempts, returns `{ ok: false, fingerprintMissing: true, reason }` so
 * direct requests never run with mismatched identity.
 *
 * @module dsh-doubao-connect/infra/account/browser-login
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import {
  CORE_AUTH_COOKIE_NAMES,
  REQUIRED_COOKIE_NAMES,
  formatCookieHeader,
} from './credentials.ts'
import {
  writeBrowserFingerprint,
  type WebFingerprint,
} from './fingerprint.ts'
import {
  allocateDebugPort,
  browserProfileDir,
  captureFingerprintFromPort,
  chatTarget,
  clearCdpCookiesAndReload,
  DEFAULT_DEBUG_PORT,
  findBrowser,
  LOGIN_URL,
  loginBrowserArgs,
  readCdpCookies,
  readFingerprintViaCdp,
  sleep,
  terminateBrowser,
  waitForChatTarget,
  waitForDevtools,
  type CdpCookie,
} from './cdp-client.ts'

const DOUBAO_DOMAIN = /(^|\.)(doubao|bytedance|zijieapi)\.com$/i
export const FINGERPRINT_CAPTURE_TIMEOUT_MS = 15_000
export const FINGERPRINT_CAPTURE_MAX_ATTEMPTS = 2

export interface BrowserLoginDeps {
  findBrowser?: () => string | undefined
  browserProfileDir?: () => string
  allocateDebugPort?: () => Promise<number>
  spawnBrowser?: (exe: string, args: string[]) => ChildProcess
  terminateBrowser?: (child: ChildProcess) => void
  waitForDevtools?: typeof waitForDevtools
  readCdpCookies?: typeof readCdpCookies
  clearCdpCookiesAndReload?: typeof clearCdpCookiesAndReload
  verifySessionOnline?: (header: string) => Promise<'valid' | 'rejected' | 'unknown'>
  captureFingerprintFromPort?: (port: number, timeoutMs: number) => Promise<WebFingerprint | undefined>
  writeBrowserFingerprint?: (fp: WebFingerprint) => string
  sleep?: (ms: number) => Promise<void>
}

export interface BrowserLoginOptions {
  /** Overall budget for the user to finish signing in. Default 5 minutes. */
  timeoutMs?: number
  /** Progress callback for CLI/UI status reporting. */
  onProgress?: (message: string) => void
  /** Injectable dependencies for deterministic testing. */
  deps?: BrowserLoginDeps
}

export interface BrowserLoginResult {
  ok: boolean
  /** Actionable failure text, or undefined on success. Never a secret. */
  reason?: string
  /** `name=value` pairs for a Cookie header. Absent on failure. */
  pairs?: Map<string, string>
  /** Ready-made `Cookie:` header value. Absent on failure. */
  header?: string
  /** Captured WebFingerprint when sign-in succeeded. */
  capturedFingerprint?: WebFingerprint
  /** Legacy marker: `'captured'` when sign-in succeeded with WebFingerprint. */
  fingerprint?: 'captured'
  /** Explicit flag when mandatory WebFingerprint capture failed after retry. */
  fingerprintMissing?: boolean
}

export interface BrowserCaptureOptions {
  port?: number
  timeoutMs?: number
  onProgress?: (message: string) => void
}

export interface BrowserCaptureResult {
  ok: boolean
  reason?: string
  fingerprint?: WebFingerprint
}

async function defaultVerifySessionOnline(header: string): Promise<'valid' | 'rejected' | 'unknown'> {
  try {
    const response = await fetch(
      'https://www.doubao.com/passport/account/info/v2/?aid=497858&device_platform=web',
      {
        method: 'GET',
        headers: {
          cookie: header,
          Referer: LOGIN_URL,
          accept: 'application/json, text/plain, */*',
        },
        signal: AbortSignal.timeout(5_000),
      },
    )
    if (response.status === 401 || response.status === 403) return 'rejected'
    if (!response.ok) return 'unknown'
    const payload = await response.json() as { data?: { name?: unknown } }
    if (typeof payload.data?.name === 'string' && payload.data.name !== '') return 'valid'
    return 'rejected'
  } catch {
    return 'unknown'
  }
}

function pickDoubaoPairs(cookies: readonly CdpCookie[]): Map<string, string> {
  const pairs = new Map<string, string>()
  for (const cookie of cookies) {
    const name = cookie.name
    const value = cookie.value
    const domain = cookie.domain
    if (typeof name !== 'string' || typeof value !== 'string' || value === '') continue
    if (typeof domain !== 'string' || !DOUBAO_DOMAIN.test(domain.replace(/^\./, ''))) continue
    if (!pairs.has(name)) pairs.set(name, value)
  }
  return pairs
}

async function captureMandatoryFingerprint(
  port: number,
  captureFn: (port: number, timeoutMs: number) => Promise<WebFingerprint | undefined>,
  say: (msg: string) => void,
): Promise<WebFingerprint | undefined> {
  for (let attempt = 1; attempt <= FINGERPRINT_CAPTURE_MAX_ATTEMPTS; attempt += 1) {
    const fp = await captureFn(port, FINGERPRINT_CAPTURE_TIMEOUT_MS)
    if (fp !== undefined) return fp
    if (attempt < FINGERPRINT_CAPTURE_MAX_ATTEMPTS) {
      say('首次抓取网页身份指纹超时，正在重试一次（15 秒）…')
    }
  }
  return undefined
}

/**
 * Run one interactive browser sign-in and return the harvested cookies + WebFingerprint.
 */
export async function browserLogin(options: BrowserLoginOptions = {}): Promise<BrowserLoginResult> {
  const say = options.onProgress ?? (() => {})
  const d = options.deps ?? {}
  const locateBrowser = d.findBrowser ?? findBrowser
  const resolveProfile = d.browserProfileDir ?? browserProfileDir
  const allocPort = d.allocateDebugPort ?? allocateDebugPort
  const launchBrowser = d.spawnBrowser
    ?? ((bin: string, argv: string[]) => spawn(bin, argv, { stdio: 'ignore', detached: false }))
  const killBrowser = d.terminateBrowser ?? terminateBrowser
  const waitDevtools = d.waitForDevtools ?? waitForDevtools
  const readCookiesFn = d.readCdpCookies ?? readCdpCookies
  const clearCookiesFn = d.clearCdpCookiesAndReload ?? clearCdpCookiesAndReload
  const verifyOnline = d.verifySessionOnline ?? defaultVerifySessionOnline
  const captureFp = d.captureFingerprintFromPort ?? captureFingerprintFromPort
  const saveFp = d.writeBrowserFingerprint ?? writeBrowserFingerprint
  const wait = d.sleep ?? sleep

  const exe = locateBrowser()
  if (exe === undefined) {
    return {
      ok: false,
      reason: '没找到 Chrome 或 Edge。浏览器扫码登录需要一个 Chromium 内核的浏览器。',
    }
  }

  const timeoutMs = options.timeoutMs ?? 300_000
  const deadline = Date.now() + timeoutMs
  const profile = resolveProfile()
  mkdirSync(profile, { recursive: true })

  const port = await allocPort()
  let childExited = false
  let spawnError: Error | undefined
  const child = launchBrowser(exe, loginBrowserArgs({ port, profile }))
  child.once('exit', () => { childExited = true })
  child.once('error', (error: Error) => { spawnError = error; childExited = true })

  let attachedExisting = false
  try {
    say('已打开浏览器，请在弹出的窗口里扫码或短信登录…')
    const attached = await waitDevtools(port, Math.min(deadline, Date.now() + 20_000), () => childExited)
    if (attached === undefined) {
      if (spawnError !== undefined) {
        return { ok: false, reason: `无法启动登录浏览器：${spawnError.message}` }
      }
      if (childExited) {
        return { ok: false, reason: '登录浏览器启动后立即退出（可能已有同配置窗口占用，请关闭后再试）。' }
      }
      return { ok: false, reason: `浏览器调试端口 ${String(port)} 没起来（可能被安全软件拦截或端口被占用）。` }
    }
    const wsUrl = attached.wsUrl
    const activePort = attached.port
    attachedExisting = attached.attachedExisting

    let lastNote = 0
    let checkedInitial = false
    let preferredWaitStartedAt: number | undefined
    while (Date.now() < deadline) {
      if (!attachedExisting && childExited) {
        return { ok: false, reason: '浏览器窗口已关闭，登录未完成。' }
      }
      let cookies: CdpCookie[] = []
      try {
        cookies = await readCookiesFn(wsUrl)
      } catch (error: unknown) {
        if (!attachedExisting && childExited) {
          return { ok: false, reason: '浏览器窗口已关闭，登录未完成。' }
        }
        say(`读取登录态失败，重试中：${(error as Error).message}`)
        await wait(1500)
        continue
      }
      let pairs = pickDoubaoPairs(cookies)

      if (!checkedInitial) {
        checkedInitial = true
        if (pairs.get('sessionid') !== undefined) {
          const missingCore = CORE_AUTH_COOKIE_NAMES.filter((name) => !pairs.get(name))
          const verdict = missingCore.length > 0 ? 'rejected' : await verifyOnline(formatCookieHeader(pairs))
          if (verdict === 'rejected') {
            say('检测到旧登录态已失效，已清理，请在窗口里重新扫码登录…')
            await clearCookiesFn(wsUrl, activePort)
            await wait(1200)
            continue
          }
        }
      }

      if (pairs.get('sessionid') !== undefined) {
        const missingCore = CORE_AUTH_COOKIE_NAMES.filter((name) => !pairs.get(name))
        if (missingCore.length > 0) {
          say(`登录已开始，等待核心 cookie 补齐（缺 ${missingCore.join(', ')}）…`)
          await wait(1000)
          continue
        }

        const missingPreferred = REQUIRED_COOKIE_NAMES.filter((name) => !pairs.get(name))
        if (missingPreferred.length > 0) {
          preferredWaitStartedAt ??= Date.now()
          if (Date.now() - preferredWaitStartedAt < Math.min(6_000, Math.max(0, deadline - Date.now() - 2_000))) {
            say(`登录已开始，等待辅助 cookie 补齐（缺 ${missingPreferred.join(', ')}）…`)
            await wait(500)
            continue
          }
        }

        say(`已取到登录态（${String(pairs.size)} 条 cookie），正在抓取网页身份指纹…`)
        const captured = await captureMandatoryFingerprint(activePort, captureFp, say)
        if (captured === undefined) {
          return {
            ok: false,
            fingerprintMissing: true,
            reason: '未能抓取到网页身份指纹（WebFingerprint，15 秒超时并已重试 1 次）。为防止触发 710022004 风控，请重新扫码登录或在页面加载完成后重试。',
          }
        }
        saveFp(captured)
        say('已记录网页身份（UA / Referer / aid / device_id）')

        try {
          const refreshed = pickDoubaoPairs(await readCookiesFn(wsUrl, 5_000))
          if (CORE_AUTH_COOKIE_NAMES.every((name) => refreshed.get(name))) {
            pairs = refreshed
          }
        } catch {
          /* keep the already-valid cookie map */
        }
        const header = formatCookieHeader(pairs)
        return {
          ok: true,
          pairs,
          header,
          capturedFingerprint: captured,
          fingerprint: 'captured',
        }
      }

      if (Date.now() - lastNote > 10_000) {
        lastNote = Date.now()
        say(`… 等待扫码（已看到 ${String(cookies.length)} 条浏览器 cookie）`)
      }
      await wait(2000)
    }
    return { ok: false, reason: '等待登录超时。扫码完成后请重试。' }
  } finally {
    if (!attachedExisting && !childExited) killBrowser(child)
  }
}

/**
 * Capture the official page's WebFingerprint standalone (e.g. `doctor --fingerprint`).
 */
export async function captureBrowserFingerprint(
  options: BrowserCaptureOptions = {},
): Promise<BrowserCaptureResult> {
  const say = options.onProgress ?? (() => {})
  const port = options.port ?? DEFAULT_DEBUG_PORT
  const budget = options.timeoutMs ?? 30_000
  const deadline = Date.now() + budget
  let spawned: ChildProcess | undefined
  let childExited = false

  let wsUrl = await chatTarget(port)
  if (wsUrl === undefined) {
    const exe = findBrowser()
    if (exe === undefined) return { ok: false, reason: '没找到 Chrome 或 Edge。' }
    const profile = browserProfileDir()
    mkdirSync(profile, { recursive: true })
    spawned = spawn(exe, loginBrowserArgs({ port, profile }), { stdio: 'ignore', detached: false })
    spawned.once('exit', () => { childExited = true })
    spawned.once('error', () => { childExited = true })
    say('已打开官方页面，正在读取它自己的请求身份…')
    wsUrl = await waitForChatTarget(port, Math.min(deadline, Date.now() + 20_000), () => childExited)
  } else {
    say('已连接到正在运行的官方页面，正在读取它的请求身份…')
  }

  if (wsUrl === undefined) {
    if (spawned !== undefined && !childExited) terminateBrowser(spawned)
    return { ok: false, reason: `调试端口 ${String(port)} 上没找到豆包页面（可能被占用或浏览器没起来）。` }
  }

  try {
    const fingerprint = await readFingerprintViaCdp(wsUrl, Math.min(deadline, Date.now() + 20_000))
    return { ok: true, fingerprint }
  } catch (error) {
    return { ok: false, reason: (error as Error).message }
  } finally {
    if (spawned !== undefined && !childExited) terminateBrowser(spawned)
  }
}
