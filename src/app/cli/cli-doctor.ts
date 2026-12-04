#!/usr/bin/env node
/**
 * `doctor` — verify the whole stack end to end without spending inference quota.
 *
 *   node lib/cli-doctor.js
 *   node lib/cli-doctor.js --json
 *   node lib/cli-doctor.js --force
 *   node lib/cli-doctor.js --fingerprint
 *   dsh-doubao-connect-doctor --verify
 *   node lib/cli-doctor.js --resume
 */
import {
  DOUBAO_MODELS,
  DOUBAO_PROVIDER,
  DOUBAO_PROVIDER_DISPLAY_NAME,
  discoverDoubaoModels,
} from '../../domain/catalog/index.ts'
import { classifyDoubaoFailure, DoubaoUpstreamError } from '../../domain/wire/index.ts'
import {
  AccountSession,
  CORE_AUTH_COOKIE_NAMES,
  REQUIRED_COOKIE_NAMES,
  captureBrowserFingerprint,
  describeProfileLocation,
  listDoubaoProfiles,
  openOfficialChat,
  writeBrowserFingerprint,
  type OpenOfficialChatResult,
} from '../../infra/account/index.ts'
import { createModelDiscovery } from '../../infra/discovery/index.ts'
import { fetchQuota, findWindow, formatDuration, millisUntilReset } from '../../infra/quota/index.ts'
import { probeAccount } from '../../infra/upstream/index.ts'
import { createDoubaoAdapter } from '../adapter/index.ts'
import { createDoubaoShim } from '../shim/index.ts'
import { DOUBAO_QUOTA_PATH, doubaoQuotaView } from '../status/index.ts'
import { isCliMainEntry } from './cli-entry.ts'

export type CheckStatus = 'ok' | 'fail' | 'skip'

export interface DoctorCheck {
  name: string
  status: CheckStatus
  detail: string
  data?: Record<string, unknown>
}

export interface DoctorReport {
  ok: boolean
  plugin: string
  checks: DoctorCheck[]
}

export { isCliMainEntry }

function missingPeer(name: string): boolean {
  try {
    import.meta.resolve(name)
    return false
  } catch {
    return true
  }
}

export interface DoctorOptions {
  force?: boolean
  session?: AccountSession
}

/** Run every check. Never throws: a failed check is data, not a crash. */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const force = options.force === true
  const session = options.session ?? new AccountSession()
  const checks: DoctorCheck[] = []

  // ---- 1. credentials -------------------------------------------------
  const profiles = listDoubaoProfiles()
  const credentials = session.getCredentials()
  if (!credentials.ok) {
    checks.push({ name: 'credentials', status: 'fail', detail: credentials.reason ?? 'unavailable' })
  } else {
    const present = REQUIRED_COOKIE_NAMES.filter((name) => credentials.pairs.get(name))
    const coreMissing = CORE_AUTH_COOKIE_NAMES.filter((name) => !credentials.pairs.get(name))
    checks.push({
      name: 'credentials',
      status: coreMissing.length === 0 ? 'ok' : 'fail',
      detail: `${credentials.pairs.size} cookies in the sealed browser session; ${present.length}/${REQUIRED_COOKIE_NAMES.length} session cookies present`,
      data: {
        source: 'browser (sealed DPAPI file)',
        profile: profiles.length > 0 ? describeProfileLocation() : 'no Doubao app profile (not needed)',
        candidates: profiles.map((entry) => `${entry.dir} (via ${entry.source})`),
        cookieCount: credentials.pairs.size,
      },
    })
  }

  // ---- 2. identity ----------------------------------------------------
  if (!credentials.ok) {
    checks.push({ name: 'identity', status: 'skip', detail: 'no credentials' })
  } else {
    const fingerprint = session.getFingerprint()
    if (fingerprint === undefined) {
      checks.push({
        name: 'identity',
        status: 'fail',
        detail: '缺少网页指纹（fingerprint_missing），插件将 Fail-Closed 拦截所有直连请求；请运行 dsh-doubao-connect-doctor --fingerprint 或在设置卡片重新扫码登录',
      })
    } else if (/SamanthaDoubao/i.test(fingerprint.userAgent)) {
      checks.push({
        name: 'identity',
        status: 'fail',
        detail: '记录的仍是桌面端身份（UA 带 SamanthaDoubao）；重新运行 dsh-doubao-connect-doctor --fingerprint',
      })
    } else {
      checks.push({
        name: 'identity',
        status: 'ok',
        detail: `网页身份已对齐；aid=${fingerprint.query.aid ?? '?'}，UA 无桌面端后缀`,
        data: { aid: fingerprint.query.aid ?? null, params: Object.keys(fingerprint.query).length },
      })
    }
  }

  // ---- 3. account -----------------------------------------------------
  if (!credentials.ok) {
    checks.push({ name: 'account', status: 'skip', detail: 'no credentials' })
  } else {
    const account = await probeAccount(credentials, session, { force })
    checks.push({
      name: 'account',
      status: account.ok ? 'ok' : 'fail',
      detail: account.ok ? 'Doubao accepted the session' : `session rejected: ${account.detail}`,
    })
  }

  // ---- 4. provider assembly -------------------------------------------
  const needsPiAi = missingPeer('@earendil-works/pi-ai') ||
    missingPeer('@deepseek-ai/dsh-llm-pi-ai') ||
    missingPeer('@deepseek-ai/dsh-llm')
  if (needsPiAi) {
    checks.push({
      name: 'provider',
      status: 'skip',
      detail: 'peer dependencies (@earendil-works/pi-ai, @deepseek-ai/dsh-llm-pi-ai) are not installed in this checkout',
    })
  } else {
    try {
      const shim = createDoubaoShim()
      try {
        const base = await shim.baseUrl()
        const { adapter, invalidate } = createDoubaoAdapter({ shim })
        invalidate()

        const authed = { Authorization: `Bearer ${shim.token()}` }
        const health = await fetch(`${base}/healthz`, { headers: authed })
        const unauthorized = await fetch(`${base}/healthz`, {
          headers: { Authorization: 'Bearer wrong-secret' },
        })
        const models = discoverDoubaoModels()

        checks.push({
          name: 'provider',
          status: health.ok && unauthorized.status === 401 ? 'ok' : 'fail',
          detail: `shim bound ${base.replace(/:\d+$/, ':<port>')}; authed health=${health.status}; bad bearer=${unauthorized.status}; adapter constructed=${adapter !== undefined}`,
          data: {
            provider: DOUBAO_PROVIDER,
            displayName: DOUBAO_PROVIDER_DISPLAY_NAME,
            modelCount: models.length,
            modelIds: models.map((model) => model.id),
            catalogSize: DOUBAO_MODELS.length,
            quotaRoute: DOUBAO_QUOTA_PATH,
            bearerGuard: unauthorized.status === 401,
          },
        })
      } finally {
        await shim.close()
      }
    } catch (error: unknown) {
      checks.push({ name: 'provider', status: 'fail', detail: (error as Error).message })
    }
  }

  // ---- 5. quota -------------------------------------------------------
  if (!credentials.ok) {
    checks.push({ name: 'quota', status: 'skip', detail: 'no credentials' })
  } else {
    const quota = await fetchQuota({ session, ...(force ? { force: true } : {}) })
    const describeWindow = (window: ReturnType<typeof findWindow>): string => {
      if (window === undefined) return 'not offered'
      if (window.startsOnUse === true && window.resetUnknown === true) {
        return `${window.usedPercent}% used, starts counting on first use`
      }
      if (window.resetUnknown === true) {
        return `${window.usedPercent}% used, reset time unknown`
      }
      return `${window.usedPercent}% used, ${formatDuration(millisUntilReset(window))} to reset`
    }
    const describeGrant = (window: ReturnType<typeof findWindow>): string => {
      if (window === undefined) return 'none'
      const amounts =
        window.usedAmount !== undefined && window.totalAmount !== undefined
          ? `${window.usedAmount}/${window.totalAmount}`
          : `${window.usedPercent}%`
      return `${window.label ?? 'bonus'} ${amounts}, ${formatDuration(millisUntilReset(window))} to expiry`
    }
    const packageWindow = findWindow(quota, 'package')
    const fiveHour = findWindow(quota, 'five_hour')
    const weekly = findWindow(quota, 'weekly')
    const grant = findWindow(quota, 'incentive')
    const view = await doubaoQuotaView({ session })
    checks.push({
      name: 'quota',
      status: quota.error === undefined ? 'ok' : 'fail',
      detail:
        quota.error ??
        `${quota.plan ?? 'unknown plan'}; package=${describeWindow(packageWindow)}; 5-hour=${describeWindow(fiveHour)}; weekly=${describeWindow(weekly)}; bonus=${describeGrant(grant)}`,
      data: {
        plan: quota.plan ?? null,
        exhausted: quota.exhausted,
        packagePercent: packageWindow?.usedPercent ?? null,
        packageUsedAmount: packageWindow?.usedAmount ?? null,
        packageTotalAmount: packageWindow?.totalAmount ?? null,
        fiveHourPercent: fiveHour?.usedPercent ?? null,
        weeklyPercent: weekly?.usedPercent ?? null,
        grantPercent: grant?.usedPercent ?? null,
        grantUsedAmount: grant?.usedAmount ?? null,
        grantTotalAmount: grant?.totalAmount ?? null,
        viewHasNoSecrets: !JSON.stringify(view).match(/sessionid|sid_tt|msToken|odin_tt|ttwid|passport_csrf/i),
      },
    })
  }

  // ---- 6. model discovery ---------------------------------------------
  const discovery = createModelDiscovery({ session })
  const offered = discovery.list()
  const staticIds = new Set(DOUBAO_MODELS.map((m) => m.id))
  const hasCachedModels = offered.length !== DOUBAO_MODELS.length
    || offered.some((m) => !staticIds.has(m.id) || m.rate !== undefined)
  checks.push({
    name: 'models',
    status: offered.length > 0 ? 'ok' : 'fail',
    detail: hasCachedModels
      ? `客户端缓存命中，开放 ${offered.length} 个模型（仅排除「即将下线」等不可用条目）`
      : `读不到客户端缓存，回落到内置清单（${offered.length} 个）`,
    data: {
      source: hasCachedModels ? 'client-cache' : 'static-fallback',
      offered: offered.map((model) => `${model.id}=${model.name}`),
    },
  })

  return {
    ok: checks.every((check) => check.status === 'ok'),
    plugin: 'dsh-doubao-connect',
    checks,
  }
}

function renderText(report: DoctorReport): string {
  const mark: Record<CheckStatus, string> = { ok: '[ ok ]', fail: '[FAIL]', skip: '[skip]' }
  const lines = ['dsh-doubao-connect doctor', '']
  for (const check of report.checks) {
    lines.push(`${mark[check.status]} ${check.name.padEnd(12)} ${check.detail}`)
  }
  lines.push('')
  lines.push(report.ok ? 'all checks passed' : 'some checks did not pass')
  return lines.join('\n')
}

export { classifyDoubaoFailure, DoubaoUpstreamError }

export interface DoctorCliDeps {
  openOfficialChat?: () => Promise<OpenOfficialChatResult>
  clearRiskCircuit?: () => void
  runDoctor?: (options: DoctorOptions) => Promise<DoctorReport>
  writeStdout?: (chunk: string) => void
  writeStderr?: (chunk: string) => void
}

export async function runDoctorCli(argv: string[] = process.argv.slice(2), deps: DoctorCliDeps = {}): Promise<void> {
  const writeStdout = deps.writeStdout ?? ((chunk: string) => { process.stdout.write(chunk) })
  const writeStderr = deps.writeStderr ?? ((chunk: string) => { process.stderr.write(chunk) })

  if (argv.includes('--fingerprint')) {
    const captured = await captureBrowserFingerprint({
      onProgress: (line: string) => writeStdout(line + '\n'),
    })
    if (!captured.ok || captured.fingerprint === undefined) {
      writeStderr(`抓取失败：${captured.reason ?? '未知原因'}\n`)
      process.exitCode = 1
      return
    }
    const fingerprint = captured.fingerprint
    const path = writeBrowserFingerprint(fingerprint)
    const query = fingerprint.query
    writeStdout(
      `已写入 ${path}\n`
      + `UA: ${fingerprint.userAgent}\n`
      + `Referer: ${fingerprint.referer}\n`
      + `身份: aid=${query.aid ?? '?'} device_platform=${query.device_platform ?? '?'} `
      + `client_platform=${query.client_platform ?? '?'}（${String(Object.keys(query).length)} 个参数）\n`
      + '重启宿主后，直连请求会改用这套身份。\n',
    )
    return
  }

  if (argv.includes('--verify')) {
    const openChat = deps.openOfficialChat ?? (() => openOfficialChat())
    const result = await openChat()
    if (!result.ok) {
      writeStderr(`打开官方页面失败：${result.reason ?? '未知原因'}\n`)
      process.exitCode = 1
      return
    }
    writeStdout(
      `已打开官方页面：${result.url}\n`
      + '如果页面出现滑块/人机验证，请在这一个人工浏览器里完成它（插件不会绕过）。\n'
      + '验证完成后运行：dsh-doubao-connect-doctor --resume\n',
    )
    return
  }

  if (argv.includes('--resume')) {
    const clear = deps.clearRiskCircuit ?? (() => { const s = new AccountSession(); s.clearRiskCircuit(s.getEpoch()) })
    clear()
    writeStdout('已解除插件本地的风控冷却；下一次请求会真正发往豆包。\n')
    return
  }

  const json = argv.includes('--json')
  const force = argv.includes('--force')
  const run = deps.runDoctor ?? runDoctor
  const report = await run({ force })
  writeStdout(json ? JSON.stringify(report, null, 2) + '\n' : renderText(report) + '\n')
  process.exitCode = report.ok ? 0 : 1
}

if (isCliMainEntry(import.meta.url, process.argv[1])) {
  process.stdout.setDefaultEncoding('utf8')
  runDoctorCli().catch((error: unknown) => {
    process.stderr.write(`doctor crashed: ${(error as Error).message}\n`)
    process.exitCode = 2
  })
}
