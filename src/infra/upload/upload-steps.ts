/**
 * Low-level HTTP step primitives for Doubao vision upload (ADR-0005):
 *   1. `ensureStsTicket`     — `www.doubao.com/alice/resource/prepare_upload` (buildApiHeaders)
 *   2. `applyImageUpload`    — `www.doubao.com/top/v1` ApplyImageUpload (buildImageXHeaders)
 *   3. `putObjectToTos`      — `tos-*.snssdk.com/upload/v1/...` (buildTosHeaders, NEVER cookie)
 *   4. `commitImageUpload`   — `www.doubao.com/top/v1` CommitImageUpload (buildImageXHeaders)
 *   5. `preHandleAttachment` — `www.doubao.com/alice/message/pre_handle_v2_without_conv` (buildApiHeaders)
 *
 * @module dsh-doubao-connect/infra/upload/upload-steps
 */
import { crc32 } from 'node:zlib'
import {
  CODE_RATE_LIMITED,
  CODE_SESSION_DEAD,
  DEFAULT_BOT_ID,
  DoubaoUpstreamError,
  SUPPORTED_INLINE_IMAGE_MIME_EXT,
} from '../../domain/wire/index.ts'
import type { AccountSession, StsUploadTicket, TosObjectMetadata } from '../account/index.ts'
import { amzDateNow, signImageX } from './sigv4.ts'

const PREPARE_ENDPOINT = 'https://www.doubao.com/alice/resource/prepare_upload'
const IMAGEX_ENDPOINT = 'https://www.doubao.com/top/v1'
const PRE_HANDLE_ENDPOINT = 'https://www.doubao.com/alice/message/pre_handle_v2_without_conv'
const IMAGEX_VERSION = '2018-08-01'
const IMAGEX_PATH = '/top/v1'
const FILE_TYPE_IMAGE = 2
const ENTITY_TYPE_UPLINK = 2
const URI_STATUS_OK = 2000
const DEFAULT_STS_TTL_MS = 10 * 60 * 1000

/** Moderation text patterns classified as `content_blocked` on 4xx / business errors. */
const MODERATION_PATTERN = /审核|违规|敏感内容|敏感词|涉嫌|review_state["']?\s*[:=]\s*["']?[2-9]|risk[\s_-]?reject/i

export interface AppliedUpload {
  storeUri: string
  auth: string
  uploadHost: string
  sessionKey: string
  uploadHeader: Record<string, string>
}

export interface NormalizedImage {
  bytes: Buffer
  mime: string
  name: string
  md5: string
}

export interface UploadRunContext {
  session: AccountSession
  capturedEpoch: number
  signal: AbortSignal
  abortAll: (reason: unknown) => void
  beforeMetadataCall: () => Promise<void>
}

export function stepFailure(
  name: string,
  detail: string,
  meta: {
    httpStatus?: number
    transport?: boolean
    kind?: 'content_blocked' | 'rate_limited' | 'session_dead'
    code?: number
    rateLimited?: boolean
  } = {},
): DoubaoUpstreamError {
  return new DoubaoUpstreamError(
    `图片上传（${name}）失败：${detail}`,
    meta.code,
    meta.rateLimited === true,
    {
      ...(meta.httpStatus === undefined ? {} : { httpStatus: meta.httpStatus }),
      ...(meta.transport === undefined ? {} : { transport: meta.transport }),
      ...(meta.kind === undefined ? {} : { kind: meta.kind }),
    },
  )
}

function findBlockedReviewState(value: unknown, depth = 0): number | undefined {
  if (depth > 8 || value === null || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findBlockedReviewState(item, depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  const record = value as Record<string, unknown>
  const rawReview = record.review_state
  const numReview = typeof rawReview === 'number' ? rawReview : typeof rawReview === 'string' && /^\d+$/.test(rawReview.trim()) ? Number(rawReview.trim()) : undefined
  if (numReview !== undefined && numReview >= 2) return numReview
  for (const child of Object.values(record)) {
    const found = findBlockedReviewState(child, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function computeTicketExpiryMs(expiredRaw: unknown, currentRaw: unknown, nowMs: number): number {
  const expiredMs = parseTimestampMs(expiredRaw)
  if (expiredMs === undefined) return nowMs + DEFAULT_STS_TTL_MS
  const currentMs = parseTimestampMs(currentRaw)
  return currentMs !== undefined ? nowMs + (expiredMs - currentMs) : expiredMs
}

function imagexUrl(endpoint: string, query: Array<[string, string]>): string {
  return `${endpoint}?${query.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`
}

function triggerRiskCircuit(ctx: UploadRunContext, name: string, detail: string): never {
  ctx.session.openRiskCircuit(ctx.capturedEpoch, detail)
  const err = stepFailure(name, `触发风控（${CODE_RATE_LIMITED}）${detail}`.trim(), {
    code: CODE_RATE_LIMITED,
    rateLimited: true,
    kind: 'rate_limited',
  })
  ctx.abortAll(err)
  throw err
}

function checkBusinessCode(
  ctx: UploadRunContext,
  name: string,
  code: number | string | undefined,
  msg: string | undefined,
): void {
  const numeric = typeof code === 'number'
    ? code
    : typeof code === 'string' && /^\d+$/.test(code) ? Number(code) : undefined
  if (numeric === CODE_RATE_LIMITED) {
    triggerRiskCircuit(ctx, name, msg ?? 'risk slider challenge')
  }
  if (numeric === CODE_SESSION_DEAD) {
    ctx.session.invalidateEpoch(ctx.capturedEpoch, { clearDiskCredentials: true })
    const err = stepFailure(name, `登录态失效（${CODE_SESSION_DEAD}）${msg ?? ''}`.trim(), {
      code: CODE_SESSION_DEAD,
      kind: 'session_dead',
    })
    ctx.abortAll(err)
    throw err
  }
}

async function sendRequest(
  ctx: UploadRunContext,
  url: string,
  init: RequestInit,
  name: string,
): Promise<Response> {
  if (ctx.signal.aborted) {
    throw ctx.signal.reason instanceof Error
      ? ctx.signal.reason
      : stepFailure(name, '上传已中止', { transport: true })
  }
  try {
    return await fetch(url, { ...init, signal: ctx.signal })
  } catch (error) {
    if (ctx.signal.aborted) {
      throw ctx.signal.reason instanceof Error ? ctx.signal.reason : error
    }
    throw stepFailure(name, (error as Error).message, { transport: true })
  }
}

async function readJsonResponse<T>(
  name: string,
  response: Response,
): Promise<T> {
  const text = await response.text().catch(() => '')
  if (!response.ok) {
    if (response.status < 500 && MODERATION_PATTERN.test(text)) {
      throw stepFailure(
        name,
        `上游按内容审核拒绝（HTTP ${response.status}）${text.slice(0, 160)}`,
        { kind: 'content_blocked' },
      )
    }
    throw stepFailure(name, `HTTP ${response.status} ${text.slice(0, 200)}`, {
      httpStatus: response.status,
    })
  }
  try {
    return JSON.parse(text) as T
  } catch {
    throw stepFailure(name, `响应不是 JSON：${text.slice(0, 160)}`)
  }
}

export async function ensureStsTicket(ctx: UploadRunContext): Promise<StsUploadTicket> {
  const cached = ctx.session.getStsTicket()
  if (cached !== undefined) return cached

  await ctx.beforeMetadataCall()
  const url = ctx.session.buildApiQueryUrl(PREPARE_ENDPOINT)
  const headers = ctx.session.buildApiHeaders({
    'content-type': 'application/json',
    'agw-js-conv': 'str',
  })
  const response = await sendRequest(
    ctx,
    url,
    { method: 'POST', headers, body: JSON.stringify({ tenant_id: '5', scene_id: '5', resource_type: 2 }) },
    '申请上传凭证',
  )
  ctx.session.absorbSetCookies(ctx.capturedEpoch, response.headers)
  const payload = await readJsonResponse<{
    code?: number
    msg?: string
    data?: {
      service_id?: string
      upload_auth_token?: {
        access_key?: string
        secret_key?: string
        session_token?: string
        expired_time?: string | number
        current_time?: string | number
      }
    }
  }>('申请上传凭证', response)

  checkBusinessCode(ctx, '申请上传凭证', payload.code, payload.msg)
  const data = payload.data
  const token = data?.upload_auth_token
  if (
    payload.code !== 0
    || data?.service_id === undefined
    || token?.access_key === undefined
    || token.secret_key === undefined
    || token.session_token === undefined
  ) {
    const detail = `业务码 ${String(payload.code)} ${payload.msg ?? ''}`.trim()
    throw stepFailure('申请上传凭证', detail, MODERATION_PATTERN.test(detail) ? { kind: 'content_blocked' } : {})
  }

  const ticket: StsUploadTicket = {
    serviceId: data.service_id,
    accessKey: token.access_key,
    secretKey: token.secret_key,
    sessionToken: token.session_token,
    expiredTimeMs: computeTicketExpiryMs(token.expired_time, token.current_time, Date.now()),
  }
  ctx.session.setStsTicket(ctx.capturedEpoch, ticket)
  return ticket
}

export async function applyImageUpload(
  ctx: UploadRunContext,
  image: NormalizedImage,
  ticket: StsUploadTicket,
): Promise<AppliedUpload> {
  await ctx.beforeMetadataCall()
  const query: Array<[string, string]> = [
    ['Action', 'ApplyImageUpload'],
    ['Version', IMAGEX_VERSION],
    ['ServiceId', ticket.serviceId],
    ['NeedFallback', 'true'],
    ['UploadNum', '1'],
    ['FileSize', String(image.bytes.length)],
    ['FileExtension', `.${SUPPORTED_INLINE_IMAGE_MIME_EXT[image.mime] ?? 'png'}`],
    ['s', Math.random().toString(36).slice(2, 13)],
  ]
  const signed = signImageX({
    method: 'GET',
    path: IMAGEX_PATH,
    query,
    amzDate: amzDateNow(),
    accessKey: ticket.accessKey,
    secretKey: ticket.secretKey,
    sessionToken: ticket.sessionToken,
  })
  const headers = ctx.session.buildImageXHeaders(signed)
  const response = await sendRequest(ctx, imagexUrl(IMAGEX_ENDPOINT, query), { method: 'GET', headers }, '申请上传地址')
  const payload = await readJsonResponse<{
    ResponseMetadata?: { Error?: { Code?: string | number; Message?: string } }
    Result?: {
      UploadAddress?: {
        StoreInfos?: Array<{ StoreUri?: string; Auth?: string }>
        UploadHosts?: string[]
        UploadHeader?: Record<string, string> | null
        SessionKey?: string
      }
    }
  }>('申请上传地址', response)

  checkBusinessCode(ctx, '申请上传地址', payload.ResponseMetadata?.Error?.Code, payload.ResponseMetadata?.Error?.Message)
  const address = payload.Result?.UploadAddress
  const store = address?.StoreInfos?.[0]
  const host = address?.UploadHosts?.[0]
  if (store?.StoreUri === undefined || store.Auth === undefined || host === undefined || address?.SessionKey === undefined) {
    throw stepFailure('申请上传地址', '响应缺少 StoreUri / Auth / UploadHosts / SessionKey')
  }
  return {
    storeUri: store.StoreUri,
    auth: store.Auth,
    uploadHost: host,
    sessionKey: address.SessionKey,
    uploadHeader: address.UploadHeader ?? {},
  }
}

export async function putObjectToTos(
  ctx: UploadRunContext,
  image: NormalizedImage,
  applied: AppliedUpload,
): Promise<void> {
  const headers = ctx.session.buildTosHeaders({
    auth: applied.auth,
    contentCrc32: crc32(image.bytes).toString(16).padStart(8, '0'),
    contentType: image.mime,
    uploadHeader: applied.uploadHeader,
  })
  const response = await sendRequest(
    ctx,
    `https://${applied.uploadHost}/upload/v1/${applied.storeUri}`,
    { method: 'POST', headers, body: new Uint8Array(image.bytes) },
    '直传图片',
  )
  const detail = await response.text().catch(() => '')
  let code: number | string | undefined
  let msg: string | undefined
  try {
    const parsed = JSON.parse(detail) as { code?: number | string; msg?: string }
    code = parsed.code
    msg = parsed.msg
  } catch {
    code = undefined
  }
  checkBusinessCode(ctx, '直传图片', code, msg ?? detail.slice(0, 160))
  if (response.ok && (code === undefined || code === 2000 || String(code) === '2000')) return
  const isModeration = response.status < 500 && MODERATION_PATTERN.test(detail)
  throw stepFailure(
    '直传图片',
    `HTTP ${response.status} code ${String(code)} ${detail.slice(0, 200)}`,
    isModeration ? { kind: 'content_blocked' } : { httpStatus: response.status },
  )
}

export async function commitImageUpload(
  ctx: UploadRunContext,
  ticket: StsUploadTicket,
  sessionKey: string,
  byteLength: number,
): Promise<TosObjectMetadata> {
  await ctx.beforeMetadataCall()
  const body = JSON.stringify({ SessionKey: sessionKey })
  const query: Array<[string, string]> = [
    ['Action', 'CommitImageUpload'],
    ['Version', IMAGEX_VERSION],
    ['ServiceId', ticket.serviceId],
  ]
  const signed = signImageX({
    method: 'POST',
    path: IMAGEX_PATH,
    query,
    amzDate: amzDateNow(),
    accessKey: ticket.accessKey,
    secretKey: ticket.secretKey,
    sessionToken: ticket.sessionToken,
    body,
  })
  const headers = ctx.session.buildImageXHeaders(signed, { 'content-type': 'application/json' })
  const response = await sendRequest(ctx, imagexUrl(IMAGEX_ENDPOINT, query), { method: 'POST', headers, body }, '提交图片')
  const payload = await readJsonResponse<{
    ResponseMetadata?: { Error?: { Code?: string | number; Message?: string } }
    Result?: {
      Results?: Array<{ Uri?: string; UriStatus?: number }>
      PluginResult?: Array<{ ImageUri?: string; ImageWidth?: number; ImageHeight?: number; ImageFormat?: string; ImageSize?: number }>
    }
  }>('提交图片', response)

  checkBusinessCode(ctx, '提交图片', payload.ResponseMetadata?.Error?.Code, payload.ResponseMetadata?.Error?.Message)
  const result = payload.Result?.Results?.[0]
  if (result?.UriStatus !== URI_STATUS_OK || result.Uri === undefined) {
    throw stepFailure('提交图片', `UriStatus ${String(result?.UriStatus)}（成功应为 ${URI_STATUS_OK}）`)
  }
  const plugin = payload.Result?.PluginResult?.[0]
  return {
    uri: plugin?.ImageUri ?? result.Uri,
    width: plugin?.ImageWidth ?? 1,
    height: plugin?.ImageHeight ?? 1,
    format: plugin?.ImageFormat ?? 'png',
    size: plugin?.ImageSize ?? byteLength,
  }
}

export async function preHandleAttachment(
  ctx: UploadRunContext,
  image: NormalizedImage,
  identifier: string,
  key: string,
): Promise<void> {
  await ctx.beforeMetadataCall()
  const url = ctx.session.buildApiQueryUrl(PRE_HANDLE_ENDPOINT)
  const headers = ctx.session.buildApiHeaders({
    'content-type': 'application/json',
    'agw-js-conv': 'str',
  })
  const body = JSON.stringify({
    uplink_entity: {
      entity_type: ENTITY_TYPE_UPLINK,
      entity_content: {
        file: {
          file_name: image.name,
          key,
          md5: image.md5,
          file_type: FILE_TYPE_IMAGE,
          image: { key },
          size: image.bytes.length,
        },
        image: { key },
      },
      identifier,
    },
    bot_id: DEFAULT_BOT_ID,
    local_message_id: identifier,
  })
  const response = await sendRequest(ctx, url, { method: 'POST', headers, body }, '消息预处理')
  ctx.session.absorbSetCookies(ctx.capturedEpoch, response.headers)
  const payload = await readJsonResponse<{ code?: number; msg?: string; data?: unknown }>('消息预处理', response)
  checkBusinessCode(ctx, '消息预处理', payload.code, payload.msg)
  if (payload.code !== undefined && payload.code !== 0) {
    const detail = `业务码 ${String(payload.code)} ${payload.msg ?? ''}`.trim()
    throw stepFailure('消息预处理', detail, MODERATION_PATTERN.test(detail) ? { kind: 'content_blocked' } : {})
  }
  const reviewState = findBlockedReviewState(payload)
  if (reviewState !== undefined) {
    throw stepFailure('消息预处理', `图片未通过内容审核（review_state=${reviewState}）`, { kind: 'content_blocked' })
  }
}
