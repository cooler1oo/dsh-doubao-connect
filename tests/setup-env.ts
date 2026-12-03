/**
 * Keep the suite independent of the machine's real Doubao account.
 *
 * The risk-control circuit and the request throttle are PERSISTED/global state
 * with production defaults: on a machine that recently hit `710022004` every
 * test that streams a turn is blocked before its mocked fetch is reached, and
 * the 8s default interval times tests out. Tests must opt out explicitly
 * instead of inheriting whatever the account happens to be doing.
 *
 * Also provisions a deterministic WebFingerprint fixture so Fail-Closed
 * endpoints have a reproducible test identity without reading the developer's
 * real `~/.dsh` directory.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

process.env.DSH_DOUBAO_CONNECT_RISK_STATE_PATH = join(tmpdir(), `dsh-doubao-test-circuit-${process.pid}.json`)
process.env.DSH_DOUBAO_CONNECT_RISK_COOLDOWN_MS = '0'
process.env.DSH_DOUBAO_CONNECT_MIN_INTERVAL_MS = '0'
// A test must never drive (or spawn) a real browser.
process.env.DSH_DOUBAO_CONNECT_BROWSER_RELAY = '0'

export const TEST_WEB_FINGERPRINT = {
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
  referer: 'https://www.doubao.com/chat/',
  secChUa: '"Chromium";v="147", "Not.A/Brand";v="8"',
  secChUaMobile: '?0',
  secChUaPlatform: '"Windows"',
  query: {
    aid: '497858',
    device_id: '7000000000000000001',
    device_platform: 'web',
    language: 'zh',
    pc_version: '2.31.4',
    pkg_type: 'release_version',
    real_aid: '497858',
    region: 'CN',
    samantha_web: '1',
    sys_region: 'CN',
    tea_uuid: '7000000000000000001',
    'use-olympus-account': '1',
    version_code: '20800',
    web_id: '7000000000000000002',
    fp: 'verify_test_fingerprint',
  },
} as const

const fixturePath = join(tmpdir(), `dsh-doubao-test-fingerprint-${process.pid}.json`)
mkdirSync(dirname(fixturePath), { recursive: true })
writeFileSync(fixturePath, JSON.stringify(TEST_WEB_FINGERPRINT, null, 2) + '\n', 'utf8')
process.env.DSH_DOUBAO_CONNECT_FINGERPRINT_FILE = fixturePath
