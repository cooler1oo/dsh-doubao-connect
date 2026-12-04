/**
 * Local Chromium discovery and Chrome DevTools Protocol (CDP) remote controller.
 *
 * Responsible purely for:
 *   - locating Chrome/Edge binaries and persistent `LoginProfile`
 *   - building hardened launch args (`--disable-extensions`)
 *   - allocating ephemeral loopback debug ports
 *   - issuing one-shot CDP commands (`Storage.getCookies`, `Storage.clearCookies`,
 *     `Page.navigate`) and capturing `WebFingerprint` from `Network.requestWillBeSent`
 *
 * Sign-in state machine logic lives in `./browser-login.ts`.
 *
 * @module dsh-doubao-connect/infra/account/cdp-client
 */
import { spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join, win32 } from 'node:path'
import { fingerprintFromRequest, type WebFingerprint } from './fingerprint.ts'

export const LOGIN_URL = 'https://www.doubao.com/chat/'
export const DEFAULT_DEBUG_PORT = 9333
export const TASKKILL_TIMEOUT_MS = 5_000

/**
 * Resolve an absolute System32 executable path from `SystemRoot` (or `windir`,
 * defaulting to `C:\Windows`) to prevent PATH hijacking on Windows.
 */
export function resolveSystem32Binary(binaryName: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot?.trim() || env.windir?.trim() || 'C:\\Windows'
  return win32.join(root, 'System32', binaryName)
}

/** Minimal CDP cookie shape — only the fields this module reads. */
export interface CdpCookie {
  name?: unknown
  value?: unknown
  domain?: unknown
  expires?: unknown
}

/** The global WebSocket (Node 22+), typed structurally to avoid lib assumptions. */
export type SocketLike = {
  addEventListener: (type: string, listener: (event: unknown) => void) => void
  send: (data: string) => void
  close: () => void
}

/** Where the dedicated Chromium LoginProfile lives. Persisted on purpose (ADR-0002). */
export function browserProfileDir(): string {
  return join(homedir(), '.dsh', 'dsh-doubao-connect-browser-profile')
}

/**
 * Flags every sign-in browser launch shares.
 *
 * Extensions stay off (`--disable-extensions`); the profile is kept on purpose
 * because it carries the device identity across runs.
 */
export function loginBrowserArgs(options: { port: number; profile: string }): string[] {
  return [
    `--remote-debugging-port=${String(options.port)}`,
    `--user-data-dir=${options.profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    '--disable-extensions',
    LOGIN_URL,
  ]
}

/** Candidate Chrome/Edge binary locations covering system and per-user installs. */
export function browserCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = [
    env.LOCALAPPDATA,
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.ProgramW6432,
    'C:\\Program Files',
    'C:\\Program Files (x86)',
  ].filter((value): value is string => typeof value === 'string' && value.trim() !== '')
  const suffixes = [
    ['Google', 'Chrome', 'Application', 'chrome.exe'],
    ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
  ] as const
  const seen = new Set<string>()
  const out: string[] = []
  for (const root of roots) {
    for (const parts of suffixes) {
      const candidate = win32.join(root, ...parts)
      const key = candidate.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(candidate)
    }
  }
  return out
}

export interface FindBrowserDeps {
  platform?: string
  env?: NodeJS.ProcessEnv
  existsFn?: (path: string) => boolean
  spawnSyncFn?: typeof spawnSync
}

function registryBrowserLookup(deps: FindBrowserDeps = {}): string | undefined {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return undefined
  const run = deps.spawnSyncFn ?? spawnSync
  const exists = deps.existsFn ?? existsSync
  const regExe = resolveSystem32Binary('reg.exe', deps.env)
  const keys = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe',
  ]
  for (const key of keys) {
    try {
      const res = run(regExe, ['query', key, '/ve'], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
      })
      if (res.status !== 0 || typeof res.stdout !== 'string') continue
      for (const line of res.stdout.split(/\r?\n/)) {
        const match = /REG_(?:SZ|EXPAND_SZ)\s+(.+)$/i.exec(line.trim())
        if (!match) continue
        const candidate = match[1]!.trim().replace(/^"|"$/g, '')
        if (candidate !== '' && exists(candidate)) return candidate
      }
    } catch {
      /* ignore missing registry entries */
    }
  }
  return undefined
}

/** Find an installed Chromium binary, or undefined. */
export function findBrowser(deps: FindBrowserDeps = {}): string | undefined {
  const exists = deps.existsFn ?? existsSync
  for (const candidate of browserCandidates(deps.env)) {
    if (exists(candidate)) return candidate
  }
  return registryBrowserLookup(deps)
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

export async function allocateDebugPort(): Promise<number> {
  return await new Promise<number>((resolve) => {
    const server = createServer()
    server.unref()
    server.on('error', () => resolve(DEFAULT_DEBUG_PORT))
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : DEFAULT_DEBUG_PORT
      server.close(() => resolve(port > 0 ? port : DEFAULT_DEBUG_PORT))
    })
  })
}

export async function probeDevtools(port: number): Promise<string | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(2000),
    })
    if (response.ok) {
      const body = await response.json() as { webSocketDebuggerUrl?: unknown }
      if (typeof body.webSocketDebuggerUrl === 'string') return body.webSocketDebuggerUrl
    }
  } catch {
    // Not listening yet.
  }
  return undefined
}

/** Poll `http://127.0.0.1:<port>/json/version` until it answers or the browser exits. */
export async function waitForDevtools(port: number, deadline: number, isChildExited: () => boolean): Promise<{ wsUrl: string; port: number; attachedExisting: boolean } | undefined> {
  while (Date.now() < deadline) {
    const wsUrl = await probeDevtools(port)
    if (wsUrl !== undefined) return { wsUrl, port, attachedExisting: false }
    if (isChildExited()) {
      const existing = await probeDevtools(DEFAULT_DEBUG_PORT)
      if (existing !== undefined) {
        return { wsUrl: existing, port: DEFAULT_DEBUG_PORT, attachedExisting: true }
      }
      return undefined
    }
    await sleep(300)
  }
  return undefined
}

export function openSocket(url: string): SocketLike | undefined {
  const Ctor = (globalThis as { WebSocket?: new (url: string) => SocketLike }).WebSocket
  return Ctor === undefined ? undefined : new Ctor(url)
}

/** Run a single CDP command and return its `result` payload. */
export async function cdpCommand(wsUrl: string, method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<Record<string, unknown>> {
  const socket = openSocket(wsUrl)
  if (socket === undefined) throw new Error('this Node build has no global WebSocket')
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    let settled = false
    const finish = (run: () => void, closeSocket = false): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (closeSocket) { try { socket.close() } catch { /* already closing */ } }
      run()
    }
    const timer = setTimeout(() => {
      finish(() => reject(new Error(`CDP timeout while running ${method}`)), true)
    }, timeoutMs)

    socket.addEventListener('open', () => {
      if (settled) return
      try { socket.send(JSON.stringify({ id: 1, method, params })) } catch (err) {
        finish(() => reject(err instanceof Error ? err : new Error(String(err))), true)
      }
    })
    socket.addEventListener('error', () => {
      finish(() => reject(new Error('CDP socket error')), true)
    })
    socket.addEventListener('close', () => {
      finish(() => reject(new Error(`CDP socket closed while running ${method}`)))
    })
    socket.addEventListener('message', (event: unknown) => {
      const data = (event as { data?: unknown }).data
      if (typeof data !== 'string') return
      let message: { id?: unknown; result?: Record<string, unknown>; error?: { message?: unknown } }
      try {
        message = JSON.parse(data) as typeof message
      } catch {
        return
      }
      if (message.id !== 1) return
      if (message.error !== undefined) {
        const errMsg = String(message.error.message ?? 'CDP error')
        finish(() => reject(new Error(errMsg)), true)
        return
      }
      finish(() => resolve(message.result ?? {}), true)
    })
  })
}

export async function readCdpCookies(wsUrl: string, timeoutMs = 15_000): Promise<CdpCookie[]> {
  const result = await cdpCommand(wsUrl, 'Storage.getCookies', {}, timeoutMs)
  const cookies = result.cookies
  return Array.isArray(cookies) ? cookies as CdpCookie[] : []
}

export async function chatTarget(port: number): Promise<string | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}/json/list`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!response.ok) return undefined
    const targets = await response.json() as Array<{
      type?: unknown
      url?: unknown
      webSocketDebuggerUrl?: unknown
    }>
    const page = targets.find((target) =>
      target.type === 'page' && typeof target.url === 'string' && target.url.includes('doubao.com'))
    return typeof page?.webSocketDebuggerUrl === 'string' ? page.webSocketDebuggerUrl : undefined
  } catch {
    return undefined
  }
}

export async function waitForChatTarget(port: number, deadline: number, isChildExited?: () => boolean): Promise<string | undefined> {
  while (Date.now() < deadline) {
    if (isChildExited?.()) return undefined
    const socketUrl = await chatTarget(port)
    if (socketUrl !== undefined) return socketUrl
    if (isChildExited?.()) return undefined
    await sleep(400)
  }
  return undefined
}

export async function clearCdpCookiesAndReload(wsUrl: string, port: number): Promise<void> {
  await cdpCommand(wsUrl, 'Storage.clearCookies', {}).catch(() => {})
  const pageWs = await chatTarget(port)
  if (pageWs !== undefined) {
    await cdpCommand(pageWs, 'Page.navigate', { url: LOGIN_URL }, 5_000).catch(() => {})
  }
}

/** Kill a spawned browser including its renderer children. */
export function terminateBrowser(child: Pick<ChildProcess, 'pid' | 'kill'>, deps?: { platform?: string; env?: NodeJS.ProcessEnv; spawnSyncFn?: typeof spawnSync; timeoutMs?: number }): void {
  if (child.pid === undefined) return
  const platform = deps?.platform ?? process.platform
  const run = deps?.spawnSyncFn ?? spawnSync
  try {
    if (platform === 'win32') {
      const taskkillExe = resolveSystem32Binary('taskkill.exe', deps?.env)
      run(taskkillExe, ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: deps?.timeoutMs ?? TASKKILL_TIMEOUT_MS,
      })
    } else {
      child.kill('SIGTERM')
    }
  } catch {
    try { child.kill() } catch { /* gone already */ }
  }
}

interface CdpMessage {
  id?: number
  method?: string
  params?: Record<string, unknown>
  error?: { message?: string }
}

/**
 * Watch ONE real same-origin app request on the page and extract its WebFingerprint.
 */
export async function readFingerprintViaCdp(wsUrl: string, deadline: number): Promise<WebFingerprint> {
  const socket = openSocket(wsUrl)
  if (socket === undefined) throw new Error('this Node build has no global WebSocket')
  let id = 0
  return await new Promise<WebFingerprint>((resolve, reject) => {
    let settled = false
    let reloadTimer: ReturnType<typeof setTimeout> | undefined
    const call = (method: string, params: Record<string, unknown> = {}): void => {
      id += 1
      try { socket.send(JSON.stringify({ id, method, params })) } catch (err) {
        finish(() => reject(err instanceof Error ? err : new Error(String(err))))
      }
    }
    const finish = (run: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (reloadTimer !== undefined) {
        clearTimeout(reloadTimer)
        reloadTimer = undefined
      }
      try { socket.close() } catch { /* already closing */ }
      run()
    }
    const timer = setTimeout(() => {
      finish(() => reject(new Error('等待官方页面的请求超时')))
    }, Math.max(1000, deadline - Date.now()))
    socket.addEventListener('error', () => {
      finish(() => reject(new Error('CDP socket error')))
    })
    socket.addEventListener('close', () => {
      finish(() => reject(new Error('CDP socket closed before fingerprint capture')))
    })
    socket.addEventListener('open', () => {
      call('Network.enable')
      reloadTimer = setTimeout(() => {
        reloadTimer = undefined
        if (!settled) call('Page.reload', { ignoreCache: false })
      }, 600)
    })
    socket.addEventListener('message', (event: unknown) => {
      const data = (event as { data?: unknown }).data
      if (typeof data !== 'string') return
      let message: CdpMessage
      try { message = JSON.parse(data) as CdpMessage } catch { return }
      if (message.method !== 'Network.requestWillBeSent') return
      const request = (message.params as {
        request?: { url?: unknown; headers?: unknown }
      } | undefined)?.request
      if (request === undefined || typeof request.url !== 'string') return
      const headers = request.headers as Record<string, string> | undefined
      if (headers === undefined) return
      const fingerprint = fingerprintFromRequest(request.url, headers)
      if (fingerprint === undefined) return
      finish(() => resolve(fingerprint))
    })
  })
}

/**
 * Capture WebFingerprint from whatever devtools browser is listening on `port`.
 */
export async function captureFingerprintFromPort(port: number, timeoutMs = 15_000): Promise<WebFingerprint | undefined> {
  try {
    const budget = Math.max(1_000, timeoutMs)
    const wsUrl = await waitForChatTarget(port, Date.now() + Math.min(budget, 5_000))
    if (wsUrl === undefined) return undefined
    return await readFingerprintViaCdp(wsUrl, Date.now() + budget)
  } catch {
    return undefined
  }
}

/**
 * Probe session liveness inside the logged-in Doubao browser page context via CDP
 * `Runtime.evaluate`, reusing the page's own origin, cookies, and identity without
 * any hardcoded query parameters or bare Node HTTP requests (ADR-0001).
 */
export async function verifySessionViaCdp(port: number, timeoutMs = 5_000): Promise<'valid' | 'rejected' | 'unknown'> {
  try {
    const budget = Math.max(1_000, timeoutMs)
    const pageWs = await waitForChatTarget(port, Date.now() + Math.min(budget, 2_500))
    if (pageWs === undefined) return 'unknown'
    const expression = `(async () => {
      try {
        const res = await fetch('/passport/account/info/v2/', {
          method: 'GET',
          credentials: 'include',
          headers: { accept: 'application/json, text/plain, */*' },
        });
        if (res.status === 401 || res.status === 403) return 'rejected';
        if (!res.ok) return 'unknown';
        const data = await res.json();
        return typeof data?.data?.name === 'string' && data.data.name !== '' ? 'valid' : 'rejected';
      } catch {
        return 'unknown';
      }
    })()`
    const evalResult = await cdpCommand(
      pageWs,
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      budget,
    )
    const value = (evalResult.result as { value?: unknown } | undefined)?.value
    if (value === 'valid' || value === 'rejected' || value === 'unknown') return value
    return 'unknown'
  } catch {
    return 'unknown'
  }
}
