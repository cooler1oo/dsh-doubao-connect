/**
 * Minimal official-page launcher for `dsh-doubao-connect-doctor --verify` (ADR-0003).
 *
 * Launches the persistent `LoginProfile` with `--disable-extensions` directly
 * to `https://www.doubao.com/chat/` so a human can clear a slider CAPTCHA
 * challenge. Zero CDP relay loop, zero `--remote-debugging-port`.
 *
 * @module dsh-doubao-connect/infra/account/open-official-chat
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { browserProfileDir, findBrowser, LOGIN_URL } from './cdp-client.ts'

export interface OpenOfficialChatOptions {
  url?: string
  profileDir?: string
  findBrowser?: () => string | undefined
  spawnBrowser?: (exe: string, args: string[]) => ChildProcess
}

export interface OpenOfficialChatResult {
  ok: boolean
  url: string
  reason?: string
}

/** Build minimal hardened launch arguments for manual verification (no CDP port). */
export function officialChatLaunchArgs(options: { profile: string; url?: string }): string[] {
  return [
    `--user-data-dir=${options.profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    '--disable-extensions',
    options.url ?? LOGIN_URL,
  ]
}

/**
 * Open the official Doubao page inside the persistent `LoginProfile`.
 */
export async function openOfficialChat(
  options: OpenOfficialChatOptions = {},
): Promise<OpenOfficialChatResult> {
  const url = options.url ?? LOGIN_URL
  const locate = options.findBrowser ?? findBrowser
  const exe = locate()
  if (exe === undefined) {
    return {
      ok: false,
      url,
      reason: '没找到 Chrome 或 Edge，无法打开豆包官方页面。',
    }
  }
  const profile = options.profileDir ?? browserProfileDir()
  mkdirSync(profile, { recursive: true })
  const args = officialChatLaunchArgs({ profile, url })
  const launcher = options.spawnBrowser
    ?? ((bin: string, argv: string[]) => spawn(bin, argv, { stdio: 'ignore', detached: true }))
  const child = launcher(exe, args)
  if (typeof child.unref === 'function') {
    child.unref()
  }
  return { ok: true, url }
}
