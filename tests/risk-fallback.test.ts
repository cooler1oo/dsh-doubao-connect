/**
 * v3 ADR-0001 / ADR-0003 risk-control behavior:
 *
 * Direct path never auto-falls back to the removed browser-relay loop.
 * On 710022004, it opens the local RiskCircuit immediately and blocks
 * subsequent turns locally with zero upstream traffic.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/infra/account/index.ts'
import { createTestUpstream } from './helpers/test-session.ts'
let testClient = createTestUpstream()
const streamChat: typeof testClient.streamChat = (prompt, opts) => testClient.streamChat(prompt, opts)
const riskCircuitRemainingMs = () => testClient.session.riskCircuitRemainingMs()
const clearRiskCircuit = () => { testClient.session.clearRiskCircuit(testClient.session.getEpoch()); testClient = createTestUpstream() }

const credentials: DoubaoCredentials = {
  ok: true,
  header: 'sessionid=test',
  pairs: new Map(REQUIRED_COOKIE_NAMES.map(name => [name, 'test-value'])),
}

let directory = ''

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'doubao-risk-v3-'))
  process.env.DSH_DOUBAO_CONNECT_RISK_STATE_PATH = join(directory, 'circuit.json')
  process.env.DSH_DOUBAO_CONNECT_RISK_COOLDOWN_MS = '60000'
  process.env.DSH_DOUBAO_CONNECT_MIN_INTERVAL_MS = '0'
  delete process.env.DSH_DOUBAO_CONNECT_TASK
  clearRiskCircuit()
})

afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(directory, { recursive: true, force: true })
  for (const key of [
    'DSH_DOUBAO_CONNECT_RISK_STATE_PATH',
    'DSH_DOUBAO_CONNECT_RISK_COOLDOWN_MS',
    'DSH_DOUBAO_CONNECT_MIN_INTERVAL_MS',
    'DSH_DOUBAO_CONNECT_TASK',
  ]) delete process.env[key]
})

function challenge(): Response {
  return new Response(
    'id: 1\nevent: STREAM_ERROR\ndata: ' + JSON.stringify({ error_code: 710022004, error_msg: 'rate limit' }) + '\n\n',
    { status: 200 },
  )
}

describe('v3 risk-control Fail-Closed behavior (no automatic browser-relay fallback)', () => {
  it('opens RiskCircuit immediately on 710022004 and blocks follow-up turns locally', async () => {
    const fetchMock = vi.fn(async () => challenge())
    vi.stubGlobal('fetch', fetchMock)

    await expect(streamChat('hello', { credentials })).rejects.toMatchObject({
      code: 710022004,
      local: false,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(riskCircuitRemainingMs()).toBeGreaterThan(0)

    await expect(streamChat('hello again', { credentials })).rejects.toMatchObject({
      code: 710022004,
      local: true,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('surfaces 710022004 cleanly when a stream fails mid-turn after emitting partial text', async () => {
    const partial = 'id: 1\nevent: STREAM_CHUNK\ndata: '
      + JSON.stringify({ content: { content_block: [{ block_type: 10000, content: { text_block: { text: 'partial' } } }] } })
      + '\n\nid: 2\nevent: STREAM_ERROR\ndata: ' + JSON.stringify({ error_code: 710022004 }) + '\n\n'
    const fetchMock = vi.fn(async () => new Response(partial, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(streamChat('hello', { credentials })).rejects.toMatchObject({ code: 710022004 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(riskCircuitRemainingMs()).toBeGreaterThan(0)
  })
})