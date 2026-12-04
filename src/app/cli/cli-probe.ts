#!/usr/bin/env node
/**
 * Doubao smoke probe.
 *
 * Runs one real completion against the Doubao upstream with the Doubao app
 * closed, then reports the reply together with both quota windows.
 *
 *   node lib/cli-probe.js --prompt "hi" --json
 */
import { DOUBAO_MODELS, findDoubaoModel, findReasoningLevel } from '../../domain/catalog/index.ts'
import { DoubaoUpstreamError } from '../../domain/wire/index.ts'
import { AccountSession, RiskCircuitBlockedError } from '../../infra/account/index.ts'
import { fetchQuota, findWindow, formatDuration, millisUntilReset } from '../../infra/quota/index.ts'
import { UpstreamTransport, probeAccount } from '../../infra/upstream/index.ts'
import { isCliMainEntry } from './cli-entry.ts'

interface Options {
  prompt: string
  json: boolean
  deepThink: boolean
  force: boolean
  timeoutMs: number
  modelKey?: string | undefined
  reasoningLevel?: string | undefined
}

export function parseProbeArgs(argv: string[]): Options {
  const options: Options = { prompt: 'hi', json: false, deepThink: false, force: false, timeoutMs: 120_000 }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--prompt' || arg === '-p') options.prompt = argv[++i] ?? options.prompt
    else if (arg === '--json') options.json = true
    else if (arg === '--deep-think') options.deepThink = true
    else if (arg === '--force') options.force = true
    else if (arg === '--model' || arg === '-m') options.modelKey = argv[++i] ?? options.modelKey
    else if (arg === '--thinking' || arg === '-t') {
      const value = argv[++i]
      if (value !== 'low' && value !== 'mid' && value !== 'high') {
        throw new Error(`--thinking expects low|mid|high, got "${value}"`)
      }
      options.reasoningLevel = value
    }
    else if (arg === '--timeout') options.timeoutMs = Number(argv[++i]) || options.timeoutMs
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: cli-probe [--prompt <text>] [--model <key>] [--thinking <low|mid|high>]\n' +
        '                 [--json] [--force] [--timeout <ms>]\n\n' +
        `  --model      one of: ${DOUBAO_MODELS.map((m) => `${m.id} (${m.name})`).join(', ')}\n` +
        '  --thinking   reasoning effort; default matches the desktop app\n' +
        '  --force      bypass local RiskCircuit cooldown for manual diagnostics\n',
      )
      process.exit(0)
    }
  }
  return options
}

function fmt(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

async function main(argv = process.argv.slice(2), deps: { session?: AccountSession; transport?: UpstreamTransport } = {}): Promise<number> {
  const options = parseProbeArgs(argv)
  const out = options.json
    ? (v: unknown) => process.stdout.write(JSON.stringify(v, null, 2) + '\n')
    : (v: unknown) => process.stdout.write(fmt(v) + '\n')

  const session = deps.session ?? new AccountSession()
  const transport = deps.transport ?? new UpstreamTransport()
  const credentials = session.getCredentials()
  if (!credentials.ok) {
    out(options.json
      ? { ok: false, stage: 'credentials', error: credentials.reason }
      : `FAIL credentials: ${credentials.reason}`)
    return 2
  }
  out(options.json
    ? { event: 'credentials', ok: true, cookieCount: credentials.pairs.size, source: 'browser' }
    : `credentials: ${credentials.pairs.size} cookies in the sealed browser session`)

  const account = await probeAccount(credentials, session, { force: options.force })
  out(options.json ? { event: 'account', ...account } : `account: ${account.ok ? 'signed in' : account.detail}`)
  if (!account.ok) {
    out(options.json ? { ok: false, stage: 'account', error: account.detail } : `FAIL account: ${account.detail}`)
    return 3
  }

  const quota = await fetchQuota({ session, force: options.force })
  const describeWindow = (window: ReturnType<typeof findWindow>): string => {
    if (window === undefined) return 'not offered by this plan'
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
        ? `${window.usedAmount} / ${window.totalAmount}`
        : `${window.usedPercent}%`
    return `${window.label ?? 'bonus'}: ${amounts} used, ${formatDuration(millisUntilReset(window))} to expiry`
  }
  const packageWindow = findWindow(quota, 'package')
  const fiveHour = findWindow(quota, 'five_hour')
  const weekly = findWindow(quota, 'weekly')
  const grant = findWindow(quota, 'incentive')
  out(options.json
    ? {
        event: 'quota',
        plan: quota.plan ?? null,
        planActive: quota.planActive ?? null,
        exhausted: quota.exhausted,
        package: packageWindow
          ? {
              usedPercent: packageWindow.usedPercent,
              remainingPercent: packageWindow.remainingPercent,
              usedAmount: packageWindow.usedAmount ?? null,
              totalAmount: packageWindow.totalAmount ?? null,
              resetsIn: formatDuration(millisUntilReset(packageWindow)),
            }
          : null,
        fiveHour: fiveHour
          ? { usedPercent: fiveHour.usedPercent, remainingPercent: fiveHour.remainingPercent, resetsIn: formatDuration(millisUntilReset(fiveHour)) }
          : null,
        grant: grant
          ? {
              label: grant.label ?? null,
              usedPercent: grant.usedPercent,
              usedAmount: grant.usedAmount ?? null,
              totalAmount: grant.totalAmount ?? null,
              resetsIn: formatDuration(millisUntilReset(grant)),
            }
          : null,
        weekly: weekly
          ? { usedPercent: weekly.usedPercent, remainingPercent: weekly.remainingPercent, resetsIn: formatDuration(millisUntilReset(weekly)) }
          : null,
        error: quota.error ?? null,
      }
      : [
          `quota: ${quota.plan ?? 'unknown plan'}${quota.planActive === false ? ' (inactive)' : ''}`,
          `  package      : ${describeWindow(packageWindow)}`,
          `  5-hour limit : ${describeWindow(fiveHour)}`,
          `  weekly quota : ${describeWindow(weekly)}`,
          `  bonus quota  : ${describeGrant(grant)}`,
        ].join('\n'))

  if (quota.exhausted) {
    out(options.json ? { ok: false, stage: 'quota', error: 'quota exhausted' } : 'FAIL quota exhausted; no request sent')
    return 4
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs)
  const requestedModel = findDoubaoModel(options.modelKey)
  const requestedLevel = findReasoningLevel(options.reasoningLevel)
  out(options.json
    ? {
        event: 'request',
        model_item_key: requestedModel.id,
        model_name: requestedModel.name,
        reasoning_effort: requestedLevel.level,
        reasoning_level: requestedLevel.id,
        reasoning_verified: requestedLevel.verified,
      }
    : `requesting: model=${requestedModel.id} (${requestedModel.name})  thinking=${requestedLevel.name}${requestedLevel.verified ? '' : ' [unverified]'}`)

  try {
    const result = await session.withTurnSlot(controller.signal, (lease) =>
      transport.sendTurn(lease, session, options.prompt, {
        ...options.modelKey === undefined ? {} : { modelKey: options.modelKey },
        ...options.reasoningLevel === undefined
          ? {}
          : { reasoningLevel: options.reasoningLevel as 'low' | 'mid' | 'high' },
        credentials,
        callbacks: {
          onEvent: (event) => {
            if (!options.json) process.stderr.write(`  event ${event}\n`)
          },
        },
      }),
    )

    out(options.json
      ? {
          event: 'completion',
          ok: true,
          prompt: options.prompt,
          requested_model: requestedModel.id,
          reported_model_tag: result.model ?? null,
          reasoning_effort: requestedLevel.level,
          thinking: result.thinking,
          conversationId: result.conversationId ?? null,
          messageId: result.messageId ?? null,
          text: result.text,
        }
      : [
          '',
          '--- completion ---',
          `requested: ${requestedModel.id} (${requestedModel.name})`,
          `server tag: ${result.model ?? 'not reported'}`,
          `thinking : ${result.thinking} (effort ${requestedLevel.level}${requestedLevel.verified ? '' : ', unverified'})`,
          `reply    : ${result.text}`,
        ].join('\n'))
    return 0
  } catch (error) {
    if (error instanceof RiskCircuitBlockedError) {
      out(options.json
        ? { ok: false, stage: 'completion', code: error.code, rateLimited: true, error: error.message }
        : `FAIL completion [${error.code}]: ${error.message}`)
      return 5
    }
    if (error instanceof DoubaoUpstreamError) {
      out(options.json
        ? { ok: false, stage: 'completion', code: error.code ?? null, rateLimited: error.rateLimited, error: error.message }
        : `FAIL completion${error.code ? ` [${error.code}]` : ''}: ${error.message}`)
      return error.rateLimited ? 5 : 1
    }
    out(options.json
      ? { ok: false, stage: 'completion', error: (error as Error).message }
      : `FAIL completion: ${(error as Error).message}`)
    return 1
  } finally {
    clearTimeout(timer)
  }
}

export { main }

if (isCliMainEntry(import.meta.url, process.argv[1])) {
  process.stdout.setDefaultEncoding('utf8')
  main().then(
    (code) => { process.exitCode = code },
    (error: unknown) => {
      process.stderr.write(`probe crashed: ${(error as Error).message}\n`)
      process.exitCode = 1
    },
  )
}
