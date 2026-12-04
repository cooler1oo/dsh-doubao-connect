/**
 * Windows DPAPI sealing/unsealing helper.
 *
 * Security invariants (ADR-0002):
 *   - PowerShell MUST be resolved via the System32 absolute path only; bare
 *     `powershell.exe` PATH fallback is strictly forbidden to prevent PATH
 *     hijacking.
 *   - Plaintext payloads travel exclusively over stdin/stdout and never in the
 *     child environment.
 *   - Child environment is restricted to a minimal system allow-list.
 *   - Both PowerShell invocations are bounded by `DPAPI_TIMEOUT_MS` (10s).
 *   - Output parsing strictly requires exit status === 0 AND `DSH_DPAPI_OK:` prefix.
 *
 * @module dsh-doubao-connect/infra/account/dpapi
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const DPAPI_OK_PREFIX = 'DSH_DPAPI_OK:'
const BASE64_OUTPUT = /^[A-Za-z0-9+/]+={0,2}$/

export const DPAPI_TIMEOUT_MS = 10_000

export interface DpapiCallDeps {
  spawnSyncFn?: typeof spawnSync
  resolvePowershell?: () => string
  timeoutMs?: number
}

export class DpapiBlobRejectedError extends Error {
  constructor() {
    super('Windows DPAPI rejected the blob (CryptUnprotectData returned false)')
    this.name = 'DpapiBlobRejectedError'
  }
}

export class DpapiTimeoutError extends Error {
  constructor(timeoutMs: number, detail?: string) {
    super(
      detail
        ? `Windows DPAPI helper timed out after ${String(timeoutMs)}ms: ${detail}`
        : `Windows DPAPI helper timed out after ${String(timeoutMs)}ms`,
    )
    this.name = 'DpapiTimeoutError'
  }
}

/**
 * Resolve the absolute System32 Windows PowerShell binary.
 *
 * Never falls back to bare `powershell.exe` so a planted binary earlier in PATH
 * cannot intercept DPAPI stdin payloads.
 */
export function resolveSystemPowershellPath(
  env: NodeJS.ProcessEnv = process.env,
  existsFn: (path: string) => boolean = existsSync,
): string {
  const root = env.SystemRoot ?? env.windir ?? 'C:\\Windows'
  const direct = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (!existsFn(direct)) {
    throw new Error(`System32 Windows PowerShell not found at ${direct}`)
  }
  return direct
}

/**
 * Minimal allow-listed environment for the DPAPI helper child process.
 */
export function dpapiChildEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const name of [
    'SystemRoot',
    'windir',
    'SystemDrive',
    'ComSpec',
    'PATH',
    'PATHEXT',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'HOMEDRIVE',
    'HOMEPATH',
    'OS',
    'PROCESSOR_ARCHITECTURE',
  ]) {
    const value = sourceEnv[name]
    if (value !== undefined) env[name] = value
  }
  if (env.SystemRoot === undefined && env.windir !== undefined) env.SystemRoot = env.windir
  return env
}

/**
 * Strictly validate DPAPI helper process output:
 *   - `ETIMEDOUT` throws `DpapiTimeoutError`.
 *   - Must have `result.status === 0` (non-zero with `DPAPI_CALL_FAILED` throws `DpapiBlobRejectedError`).
 *   - Must contain a line prefixed with `DSH_DPAPI_OK:` followed by valid non-empty base64.
 *   - Bare base64 lines without `DSH_DPAPI_OK:` are always rejected.
 */
export function parseDpapiStdout(
  result: {
    status: number | null
    stdout: string | null
    stderr: string | null
    error?: Error
  },
  timeoutMs: number = DPAPI_TIMEOUT_MS,
): Buffer {
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code
    if (code === 'ETIMEDOUT') {
      throw new DpapiTimeoutError(timeoutMs, result.error.message)
    }
    throw new Error(`Windows DPAPI helper failed to start: ${result.error.message}`)
  }
  const stdout = result.stdout ?? ''
  const stderr = result.stderr ?? ''
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)

  if (lines.includes('DPAPI_CALL_FAILED')) {
    throw new DpapiBlobRejectedError()
  }

  if (result.status !== 0) {
    throw new Error(
      `Windows DPAPI helper exited with status ${String(result.status)} ` +
      `(stdout=${JSON.stringify(stdout.slice(0, 120))}, stderr=${JSON.stringify(stderr.slice(-400))})`,
    )
  }

  if (lines.length === 0) {
    throw new Error(
      `Windows DPAPI helper produced no output (status=${String(result.status)}, ` +
      `stderr=${JSON.stringify(stderr.slice(-400))})`,
    )
  }

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const candidate = lines[i]!
    if (!candidate.startsWith(DPAPI_OK_PREFIX)) continue
    const payload = candidate.slice(DPAPI_OK_PREFIX.length)
    if (!BASE64_OUTPUT.test(payload) || payload.length % 4 !== 0) continue
    const decoded = Buffer.from(payload, 'base64')
    if (decoded.length > 0) return decoded
  }

  throw new Error(
    `DPAPI helper output missing ${DPAPI_OK_PREFIX} prefix (status=${String(result.status)}, stderr=${JSON.stringify(stderr.slice(-300))})`,
  )
}

/**
 * Primary DPAPI path using signed built-in .NET `System.Security` assembly via
 * `-EncodedCommand` (avoids temp `.ps1` compilation when GPO/AV blocks it).
 */
function dpapiCallProtectedData(
  mode: 'protect' | 'unprotect',
  blob: Buffer,
  deps: DpapiCallDeps,
): Buffer {
  const op = mode === 'protect' ? 'Protect' : 'Unprotect'
  const timeoutMs = deps.timeoutMs ?? DPAPI_TIMEOUT_MS
  const run = deps.spawnSyncFn ?? spawnSync
  const powershell = deps.resolvePowershell ? deps.resolvePowershell() : resolveSystemPowershellPath()
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Security',
    '$in = [Console]::In.ReadToEnd()',
    '$bytes = [System.Convert]::FromBase64String($in.Trim())',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    'try {',
    `  $out = [System.Security.Cryptography.ProtectedData]::${op}($bytes, $null, $scope)`,
    '} catch [System.Security.Cryptography.CryptographicException] {',
    "  [Console]::Out.Write('DPAPI_CALL_FAILED')",
    '  exit 3',
    '}',
    `[Console]::Out.Write('${DPAPI_OK_PREFIX}' + [System.Convert]::ToBase64String($out))`,
  ].join('\r\n')
  const encoded = Buffer.from(ps, 'utf16le').toString('base64')
  const result = run(
    powershell,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      encoding: 'utf8',
      maxBuffer: 1 << 24,
      timeout: timeoutMs,
      windowsHide: true,
      input: blob.toString('base64'),
      env: dpapiChildEnv(),
    },
  )
  return parseDpapiStdout(result, timeoutMs)
}

/**
 * Fallback DPAPI path calling `crypt32.dll` directly via P/Invoke in a temp script.
 */
function dpapiCallNative(
  mode: 'protect' | 'unprotect',
  blob: Buffer,
  deps: DpapiCallDeps,
): Buffer {
  const timeoutMs = deps.timeoutMs ?? DPAPI_TIMEOUT_MS
  const run = deps.spawnSyncFn ?? spawnSync
  const powershell = deps.resolvePowershell ? deps.resolvePowershell() : resolveSystemPowershellPath()
  const script = [
    'param([string]$Mode = "unprotect")',
    "$ErrorActionPreference = 'Stop'",
    '$ProgressPreference = "SilentlyContinue"',
    '$cs = \'using System; using System.Runtime.InteropServices; [StructLayout(LayoutKind.Sequential)] public struct DshDataBlob { public int cbData; public IntPtr pbData; } public static class DshCrypt { [DllImport("crypt32.dll", SetLastError = true)] public static extern bool CryptUnprotectData(ref DshDataBlob pDataIn, IntPtr szDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, int dwFlags, ref DshDataBlob pDataOut); [DllImport("crypt32.dll", SetLastError = true)] public static extern bool CryptProtectData(ref DshDataBlob pDataIn, IntPtr szDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, int dwFlags, ref DshDataBlob pDataOut); }\'',
    'Add-Type -TypeDefinition $cs',
    '$in = [Console]::In.ReadToEnd()',
    '$bytes = [System.Convert]::FromBase64String($in.Trim())',
    '$len = [int]$bytes.Length',
    '$mem = [Runtime.InteropServices.Marshal]::AllocHGlobal($len)',
    '[Runtime.InteropServices.Marshal]::Copy($bytes, 0, $mem, $len)',
    '$inBlob = New-Object DshDataBlob',
    '$inBlob.cbData = $len',
    '$inBlob.pbData = $mem',
    '$outBlob = New-Object DshDataBlob',
    "if ($Mode -eq 'protect') {",
    '  $ok = [DshCrypt]::CryptProtectData([ref]$inBlob, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 1, [ref]$outBlob)',
    '} else {',
    '  $ok = [DshCrypt]::CryptUnprotectData([ref]$inBlob, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 1, [ref]$outBlob)',
    '}',
    "if (-not $ok) { [Console]::Out.Write('DPAPI_CALL_FAILED'); exit 3 }",
    '$res = New-Object byte[] $outBlob.cbData',
    '[Runtime.InteropServices.Marshal]::Copy($outBlob.pbData, $res, 0, $outBlob.cbData)',
    `[Console]::Out.Write('${DPAPI_OK_PREFIX}' + [System.Convert]::ToBase64String($res))`,
    '',
  ].join('\r\n')

  const scratch = mkdtempSync(join(tmpdir(), 'dsh-doubao-dpapi-'))
  const scriptPath = join(scratch, 'unprotect.ps1')
  try {
    writeFileSync(scriptPath, script, 'utf8')
    const result = run(
      powershell,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, mode],
      {
        encoding: 'utf8',
        maxBuffer: 1 << 24,
        timeout: timeoutMs,
        windowsHide: true,
        input: blob.toString('base64'),
        env: dpapiChildEnv(),
      },
    )
    return parseDpapiStdout(result, timeoutMs)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Call CryptProtectData / CryptUnprotectData via a short-lived PowerShell child.
 */
export function dpapiCall(
  mode: 'protect' | 'unprotect',
  blob: Buffer,
  deps: DpapiCallDeps = {},
): Buffer {
  try {
    return dpapiCallProtectedData(mode, blob, deps)
  } catch (error: unknown) {
    if (error instanceof DpapiBlobRejectedError || error instanceof DpapiTimeoutError) throw error
    return dpapiCallNative(mode, blob, deps)
  }
}
