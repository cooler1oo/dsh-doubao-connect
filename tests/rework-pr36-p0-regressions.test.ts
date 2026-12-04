/**
 * PR #36 post-acceptance P0 regression suite (TDD red -> green):
 *   - RT-02: Non-cookie ImageX / TOS 401/403 must NOT invalidate epoch, delete
 *            disk DPAPI credentials, or classify as `session_dead`.
 *   - RT-03: `computeChannelDelta` single-char cumulative snapshot quadratic
 *            snowball & incremental prefix swallowing.
 *   - RT-04: Local DPAPI read/timeout failure preserves `dpapi` classification
 *            and must NEVER masquerade as `session_dead` or wipe disk DPAPI file.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationStore } from '../src/domain/session/index.ts'
import { DoubaoStatsTracker } from '../src/domain/stats/index.ts'
import {
  DoubaoUpstreamError,
  StreamAssembler,
  classifyDoubaoFailure,
} from '../src/domain/wire/index.ts'
import {
  AccountSession,
  SingleAccountSessionProvider,
  type DoubaoCredentials,
} from '../src/infra/account/index.ts'
import { uploadImages } from '../src/infra/upload/index.ts'
import { UpstreamTransport } from '../src/infra/upstream/index.ts'
import { TurnExecutor } from '../src/app/turn/index.ts'
import { jsonResponse, makeTestSession } from './helpers/test-session.ts'

const TINY_PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

const VALID_CREDS: DoubaoCredentials = {
  ok: true,
  header: 'sessionid=s; sessionid_ss=s; sid_tt=t; uid_tt=u; msToken=ms-1',
  pairs: new Map([
    ['sessionid', 's'],
    ['sessionid_ss', 's'],
    ['sid_tt', 't'],
    ['uid_tt', 'u'],
    ['msToken', 'ms-1'],
  ]),
}

describe('P0 RT-02: ImageX/TOS non-cookie 401/403 never wipes DPAPI credentials or marks session_dead', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-rt02-'))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('keeps epoch and disk DPAPI file intact when ApplyImageUpload / TOS / CommitImageUpload return 401/403', async () => {
    for (const stage of ['apply', 'tos', 'commit'] as const) {
      const credFile = join(tempDir, `creds-${stage}.dpapi`)
      writeFileSync(credFile, Buffer.from('sealed-dpapi-bytes'))

      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.includes('prepare_upload')) {
          return jsonResponse({
            code: 0,
            data: {
              service_id: 'svc-1',
              upload_auth_token: {
                access_key: 'ak',
                secret_key: 'sk',
                session_token: 'st',
                expired_time: Math.floor(Date.now() / 1000) + 600,
              },
            },
          })
        }
        if (url.includes('Action=ApplyImageUpload')) {
          if (stage === 'apply') {
            return new Response(JSON.stringify({ ResponseMetadata: { Error: { Code: 'AccessDenied', Message: 'expired sts' } } }), {
              status: 403,
              headers: { 'content-type': 'application/json' },
            })
          }
          return jsonResponse({
            Result: {
              UploadAddress: {
                StoreInfos: [{ StoreUri: 'tos-key-1', Auth: 'tos-auth-1' }],
                UploadHosts: ['tos-cn-beijing.snssdk.com'],
                UploadHeader: {},
                SessionKey: 'sess-key-1',
              },
            },
          })
        }
        if (url.includes('tos-cn-beijing.snssdk.com')) {
          if (stage === 'tos') {
            return new Response('unauthorized tos token', { status: 401 })
          }
          return jsonResponse({ code: 2000 })
        }
        if (url.includes('Action=CommitImageUpload')) {
          return new Response('forbidden commit', { status: 403 })
        }
        return jsonResponse({ code: 0 })
      })

      const session = makeTestSession({
        tag: `rt02-${stage}`,
        tempDir,
        credentialsPath: credFile,
        fetch: fetchMock,
        credentials: VALID_CREDS,
      })
      const initialEpoch = session.getEpoch()

      const caught = await uploadImages(
        [{ bytes: TINY_PNG_BYTES, mime: 'image/png', name: 'a.png' }],
        { session, capturedEpoch: initialEpoch, credentials: VALID_CREDS },
      ).catch((e: unknown) => e)

      expect(caught).toBeInstanceOf(DoubaoUpstreamError)
      expect(classifyDoubaoFailure(caught as DoubaoUpstreamError)).not.toBe('session_dead')
      expect(session.getEpoch()).toBe(initialEpoch)
      expect(existsSync(credFile)).toBe(true)
    }
  })
})

describe('P0 RT-03: computeChannelDelta single-char cumulative & incremental prefix preservation', () => {
  it('handles single-char first-frame cumulative STREAM_CHUNK snapshots without quadratic snowball duplication', () => {
    const deltas: string[] = []
    const assembler = new StreamAssembler({ onText: (d) => deltas.push(d) })
    const snapshots = ['你', '你好', '你好世', '你好世界', '你好世界！']
    for (const snap of snapshots) {
      assembler.handleFrame({
        event: 'STREAM_CHUNK',
        data: JSON.stringify({
          patch_op: [{ patch_value: { content_block: [{ block_type: 10000, block_id: 'a1', content: { text_block: { text: snap } } }] } }],
        }),
      })
    }
    // Duplicate trailing is_finish snapshot
    assembler.handleFrame({
      event: 'STREAM_CHUNK',
      data: JSON.stringify({
        patch_op: [{ patch_value: { content_block: [{ block_type: 10000, block_id: 'a1', content: { text_block: { text: '你好世界！' } }, is_finish: true }] } }],
      }),
    })
    assembler.handleFrame({ event: 'SSE_REPLY_END', data: '{}' })

    const final = assembler.finalize()
    expect(deltas).toEqual(['你', '好', '世', '界', '！'])
    expect(final.text).toBe('你好世界！')
  })

  it('never swallows prefixes in incremental STREAM_CHUNK streams once incremental mode is established', () => {
    const deltas: string[] = []
    const assembler = new StreamAssembler({ onText: (d) => deltas.push(d) })

    // Frame 1 = "a", Frame 2 = "b" (proves incremental), Frame 3 = "abc" (starts with emitted "ab")
    for (const piece of ['a', 'b', 'abc']) {
      assembler.handleFrame({
        event: 'STREAM_CHUNK',
        data: JSON.stringify({ block_type: 10000, block_id: 'a1', content: { text_block: { text: piece } } }),
      })
    }
    assembler.handleFrame({ event: 'SSE_REPLY_END', data: '{}' })

    expect(deltas).toEqual(['a', 'b', 'abc'])
    expect(assembler.finalize().text).toBe('ababc')
  })

  it('never swallows prefixes after repeated identical incremental chunks or CHUNK_DELTA', () => {
    const deltas: string[] = []
    const assembler = new StreamAssembler({ onText: (d) => deltas.push(d) })

    assembler.handleFrame({
      event: 'STREAM_CHUNK',
      data: JSON.stringify({ block_type: 10000, block_id: 'a1', content: { text_block: { text: 'ha' } } }),
    })
    assembler.handleFrame({
      event: 'STREAM_CHUNK',
      data: JSON.stringify({ block_type: 10000, block_id: 'a1', content: { text_block: { text: 'ha' } } }),
    })
    assembler.handleFrame({
      event: 'STREAM_CHUNK',
      data: JSON.stringify({ block_type: 10000, block_id: 'a1', content: { text_block: { text: 'hahaha' } } }),
    })
    assembler.handleFrame({ event: 'SSE_REPLY_END', data: '{}' })

    expect(deltas).toEqual(['ha', 'ha', 'hahaha'])
    expect(assembler.finalize().text).toBe('hahahahaha')
  })
})

describe('P0 RT-04: DPAPI failure classification never masquerades as session_dead or wipes disk file', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-rt04-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('preserves failureKind="dpapi" on AccountSession.getCredentials() and does not delete disk credentials in TurnExecutor', async () => {
    const credFile = join(tempDir, 'creds-dpapi.dpapi')
    writeFileSync(credFile, Buffer.from('corrupt-or-timedout-dpapi-blob'))

    const session = new AccountSession({
      accountId: 'rt04-dpapi',
      credentialsPath: credFile,
      riskStatePath: join(tempDir, 'risk.json'),
      minIntervalMs: 0,
      jitterMaxMs: 0,
    })

    const creds = session.getCredentials()
    expect(creds.ok).toBe(false)
    expect(creds.failureKind).toBe('dpapi')

    const executor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(session),
      sessions: new ConversationStore(),
      stats: new DoubaoStatsTracker(),
      transport: new UpstreamTransport(),
      fetchQuota: async () => ({ exhausted: false, windows: [] }),
    })

    const err = await executor
      .execute({ request: { model: 'doubao-seed-2.0-code', messages: [{ role: 'user', content: 'hi' }] } })
      .catch((e: unknown) => e)

    expect(err).toBeInstanceOf(DoubaoUpstreamError)
    expect(classifyDoubaoFailure(err as DoubaoUpstreamError)).not.toBe('session_dead')
    expect(existsSync(credFile)).toBe(true)
  })

  it('does not delete disk credentials when DPAPI fails inside TurnExecutor lease or UpstreamTransport', async () => {
    const credFile = join(tempDir, 'creds-lease-dpapi.dpapi')
    writeFileSync(credFile, Buffer.from('valid-sealed-bytes'))

    let calls = 0
    const session = new AccountSession({
      accountId: 'rt04-lease',
      credentialsPath: credFile,
      riskStatePath: join(tempDir, 'risk-lease.json'),
      minIntervalMs: 0,
      jitterMaxMs: 0,
      loadCredentials: () => {
        calls += 1
        // First call (pre-quota check) succeeds; second call (inside lease) simulates transient DPAPI failure
        if (calls === 1) return VALID_CREDS
        return { ok: false, failureKind: 'dpapi', reason: 'DPAPI helper timed out', header: '', pairs: new Map() }
      },
    })

    // Force bypass cache by advancing clock between calls
    let now = 1_000_000
    const timedSession = new AccountSession({
      accountId: 'rt04-lease-timed',
      credentialsPath: credFile,
      riskStatePath: join(tempDir, 'risk-lease2.json'),
      minIntervalMs: 0,
      jitterMaxMs: 0,
      now: () => {
        now += 60 * 60 * 1000
        return now
      },
      loadCredentials: () => {
        calls += 1
        if (calls === 1) return VALID_CREDS
        return { ok: false, failureKind: 'dpapi', reason: 'DPAPI helper timed out', header: '', pairs: new Map() }
      },
    })
    calls = 0

    const executor = new TurnExecutor({
      sessionProvider: new SingleAccountSessionProvider(timedSession),
      sessions: new ConversationStore(),
      stats: new DoubaoStatsTracker(),
      transport: new UpstreamTransport(),
      fetchQuota: async () => ({ exhausted: false, windows: [] }),
    })

    const err = await executor
      .execute({ request: { model: 'doubao-seed-2.0-code', messages: [{ role: 'user', content: 'hi' }] } })
      .catch((e: unknown) => e)

    expect(err).toBeInstanceOf(DoubaoUpstreamError)
    expect(classifyDoubaoFailure(err as DoubaoUpstreamError)).not.toBe('session_dead')
    expect(existsSync(credFile)).toBe(true)

    // Direct UpstreamTransport check with DPAPI failure
    const directErr = await session
      .withTurnSlot(undefined, (lease) =>
        new UpstreamTransport().sendTurn(lease, session, 'hi', {
          credentials: { ok: false, failureKind: 'dpapi', reason: 'DPAPI timeout', header: '', pairs: new Map() },
        }),
      )
      .catch((e: unknown) => e)
    expect(directErr).toBeInstanceOf(DoubaoUpstreamError)
    expect(classifyDoubaoFailure(directErr as DoubaoUpstreamError)).not.toBe('session_dead')
  })
})
