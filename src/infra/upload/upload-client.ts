/**
 * Risk-controlled Doubao vision batch upload orchestrator (Spec §3, ADR-0005).
 *
 * Pipeline:
 *   Phase 1 (serial metadata): reuse STS ticket + `ApplyImageUpload` for cache-miss md5s
 *   Phase 2 (3-way concurrent TOS): `putObject` to `tos-*.snssdk.com` ONLY
 *   Phase 3 (serial metadata): `CommitImageUpload` + populate `session.putTosCache`
 *   Phase 4 (serial metadata): ALWAYS mint fresh `identifier = randomUUID()` + `pre_handle`
 *
 * @module dsh-doubao-connect/infra/upload/upload-client
 */
import { createHash } from 'node:crypto'
import {
  CODE_RATE_LIMITED,
  DoubaoUpstreamError,
  SUPPORTED_INLINE_IMAGE_MIME_EXT,
  type DoubaoAttachment,
  type InlineImage,
} from '../../domain/wire/index.ts'
import {
  AccountSession,
  RiskCircuitBlockedError,
  type DoubaoCredentials,
  type TosObjectMetadata,
} from '../account/index.ts'
import {
  applyImageUpload,
  commitImageUpload,
  ensureStsTicket,
  preHandleAttachment,
  putObjectToTos,
  stepFailure,
  type AppliedUpload,
  type NormalizedImage,
  type UploadRunContext,
} from './upload-steps.ts'

/** Concurrency limit applied exclusively to TOS binary `putObject` calls. */
export const TOS_PUT_CONCURRENCY = 3

/** Default micro-jitter range (ms) between serial `www.doubao.com` metadata calls. */
export const DEFAULT_METADATA_JITTER_RANGE_MS: readonly [number, number] = [20, 60]

export type PendingImage = InlineImage

export interface UploadImageOptions {
  session?: AccountSession
  credentials?: DoubaoCredentials
  signal?: AbortSignal
  concurrency?: number
  metadataJitterMs?: number | readonly [number, number]
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  random?: () => number
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      const err = new Error('The operation was aborted')
      err.name = 'AbortError'
      reject(err)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal?.aborted === true) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function resolveJitterDelay(
  spec: number | readonly [number, number] | undefined,
  random: () => number,
): number {
  if (typeof spec === 'number') return Math.max(0, spec)
  const [min, max] = spec ?? DEFAULT_METADATA_JITTER_RANGE_MS
  if (max <= min) return Math.max(0, min)
  return Math.max(0, min + Math.floor(random() * (max - min)))
}

function resolveSession(options: UploadImageOptions): AccountSession {
  if (options.session !== undefined) return options.session
  const creds = options.credentials
  return new AccountSession({
    accountId: 'ephemeral-upload',
    ...(creds === undefined ? {} : { loadCredentials: () => creds }),
  })
}

function normalizeImage(pending: PendingImage): NormalizedImage {
  const ext = SUPPORTED_INLINE_IMAGE_MIME_EXT[pending.mime]
  if (ext === undefined) {
    throw stepFailure('检查类型', `不支持的图片类型 ${pending.mime}（只支持 png / jpeg / jpg / webp）`)
  }
  const bytes = Buffer.isBuffer(pending.bytes) ? pending.bytes : Buffer.from(pending.bytes)
  const name = pending.name ?? `image.${ext}`
  const md5 = createHash('md5').update(bytes).digest('hex')
  return { bytes, mime: pending.mime, name, md5 }
}

async function runConcurrentPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  onError: (error: unknown) => void,
): Promise<void> {
  let cursor = 0
  let firstError: unknown
  let hasError = false

  const runWorker = async (): Promise<void> => {
    while (!hasError) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      try {
        await worker(items[index]!)
      } catch (error) {
        if (!hasError) {
          hasError = true
          firstError = error
          onError(error)
        }
        return
      }
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), items.length)
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  if (hasError) throw firstError
}

/** Upload a batch of `InlineImage` payloads for one turn. */
export async function uploadImages(
  pendingList: readonly PendingImage[],
  options: UploadImageOptions = {},
): Promise<DoubaoAttachment[]> {
  if (pendingList.length === 0) return []
  const normalized = pendingList.map(normalizeImage)
  const session = resolveSession(options)
  const capturedEpoch = session.getEpoch()

  try {
    session.assertNotInRiskCircuit()
  } catch (error) {
    if (error instanceof RiskCircuitBlockedError) {
      throw new DoubaoUpstreamError(error.message, CODE_RATE_LIMITED, true, {
        kind: 'rate_limited',
        local: true,
      })
    }
    throw error
  }

  const turnAbort = new AbortController()
  const baseSignal = session.createTurnAbortSignal(options.signal)
  const combinedSignal = AbortSignal.any([turnAbort.signal, baseSignal])
  const sleepFn = options.sleep ?? defaultAbortableSleep
  const randomFn = options.random ?? Math.random
  let metadataCalls = 0

  const ctx: UploadRunContext = {
    session,
    capturedEpoch,
    signal: combinedSignal,
    abortAll: (reason) => {
      if (!turnAbort.signal.aborted) turnAbort.abort(reason)
    },
    beforeMetadataCall: async () => {
      if (metadataCalls > 0) {
        const waitMs = resolveJitterDelay(options.metadataJitterMs, randomFn)
        if (waitMs > 0) await sleepFn(waitMs, combinedSignal)
      }
      metadataCalls += 1
    },
  }

  const metaByMd5 = new Map<string, TosObjectMetadata>()
  const uniqueMisses: NormalizedImage[] = []
  const seenMissMd5 = new Set<string>()
  for (const image of normalized) {
    const cached = session.getTosCache(image.md5)
    if (cached !== undefined) {
      metaByMd5.set(image.md5, cached)
      continue
    }
    if (!seenMissMd5.has(image.md5)) {
      seenMissMd5.add(image.md5)
      uniqueMisses.push(image)
    }
  }

  if (uniqueMisses.length > 0) {
    const ticket = await ensureStsTicket(ctx)
    const appliedList: Array<{ image: NormalizedImage; applied: AppliedUpload }> = []
    for (const image of uniqueMisses) {
      appliedList.push({ image, applied: await applyImageUpload(ctx, image, ticket) })
    }

    await runConcurrentPool(
      appliedList,
      options.concurrency ?? TOS_PUT_CONCURRENCY,
      async ({ image, applied }) => { await putObjectToTos(ctx, image, applied) },
      (err) => ctx.abortAll(err),
    )

    for (const { image, applied } of appliedList) {
      const committed = await commitImageUpload(ctx, ticket, applied.sessionKey, image.bytes.length)
      metaByMd5.set(image.md5, committed)
      session.putTosCache(capturedEpoch, image.md5, committed)
    }
  }

  const attachments: DoubaoAttachment[] = []
  for (const image of normalized) {
    const meta = metaByMd5.get(image.md5)
    if (meta === undefined) throw stepFailure('消息预处理', '缺少 TOS 对象元数据')
    const identifier = globalThis.crypto.randomUUID()
    await preHandleAttachment(ctx, image, identifier, meta.uri)
    attachments.push({
      identifier,
      name: image.name,
      uri: meta.uri,
      width: meta.width,
      height: meta.height,
      format: meta.format,
    })
  }
  return attachments
}

/** Upload a single image (delegates to `uploadImages`). */
export async function uploadImage(
  pending: PendingImage,
  options: UploadImageOptions = {},
): Promise<DoubaoAttachment> {
  const [attachment] = await uploadImages([pending], options)
  if (attachment === undefined) throw stepFailure('上传图片', '未返回附件元数据')
  return attachment
}
