/**
 * 图片上行：豆包识图的四步链路（2026-12-01 真机抓包，见 docs/design-decisions.md D5）。
 *
 *   ① prepare_upload      申请 STS 凭证（access_key / secret_key / session_token）
 *   ② ApplyImageUpload    GET + AWS SigV4，拿 StoreUri / Auth / UploadHosts / SessionKey
 *      POST                https://<UploadHosts[0]>/upload/v1/<StoreUri>，带 Authorization 与 Content-CRC32
 *      CommitImageUpload   POST + SessionKey，UriStatus 2000 才算成功
 *   ③ pre_handle          把对象 key 绑到本端生成的 identifier 上
 *   ④ 附件块              由 buildChatBody 拼进 content_block
 *
 * 任何一步失败都抛出：静默丢图会表现为「模型没看见图片」，而这正是本模块要
 * 消除的失败模式。错误里保留 HTTP 状态 / 传输标记 / 审核提示，分类交给
 * classifyDoubaoFailure。
 */
import { createHash, createHmac } from 'node:crypto'
import { crc32 } from 'node:zlib'
import type { DoubaoCredentials } from './doubao-auth.ts'
import {
  buildHeaders,
  buildQueryUrl,
  DEFAULT_BOT_ID,
  DoubaoUpstreamError,
  type DoubaoAttachment,
} from './doubao-upstream.ts'

const PREPARE_ENDPOINT = 'https://www.doubao.com/alice/resource/prepare_upload'
const IMAGEX_ENDPOINT = 'https://www.doubao.com/top/v1'
const PRE_HANDLE_ENDPOINT = 'https://www.doubao.com/alice/message/pre_handle_v2_without_conv'
const IMAGEX_VERSION = '2018-08-01'
const IMAGEX_PATH = '/top/v1'
/** 抓包里的 file_type：2 = 图片。 */
const FILE_TYPE_IMAGE = 2
/** 上行实体的类型（抓包）。 */
const ENTITY_TYPE_UPLINK = 2
/** CommitImageUpload 的成功码（抓包：UriStatus 2000）。 */
const URI_STATUS_OK = 2000

/** 只收抓包验证过的四种；其余在本地拒绝，而不是让上游去猜。 */
const MIME_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
}

export interface PendingImage {
  /** 原始字节，PUT 直传的就是它。 */
  bytes: Buffer
  /** 归一化 MIME，必须在 MIME_EXT 里。 */
  mime: string
  /** 文件名，写进 pre_handle 与附件块。 */
  name: string
}

export interface UploadEndpoints {
  prepare?: string
  imagex?: string
  preHandle?: string
}

export interface UploadOptions {
  credentials: DoubaoCredentials
  signal?: AbortSignal
  /** 仅供冒烟脚本改指向，正常路径全用真实端点。 */
  endpoints?: UploadEndpoints
}

/** RFC 3986 编码：SigV4 的规范查询串要它替掉 encodeURIComponent 放过的 !'()*。 */
function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

/** SigV4 要 20261201T100843Z 这个形状，不是 ISO 8601。 */
export function amzDateNow(now = new Date()): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
}

export interface SignInput {
  method: 'GET' | 'POST'
  path: string
  query: Array<[string, string]>
  amzDate: string
  accessKey: string
  secretKey: string
  sessionToken: string
  /** POST 才有请求体；GET 的 payload hash 是空串的 sha256。 */
  body?: string
}

/**
 * 签一个 ImageX 请求（AWS SigV4, region cn-north-1, service imagex）。
 *
 * SignedHeaders 里**不含 host**，这是抓包直接读到的：客户端发的是
 * `SignedHeaders=x-amz-date;x-amz-security-token`（POST 再多一个
 * `x-amz-content-sha256`），服务端当时接受了。虽然标准 SigV4 要求签 host，
 * 但这里以实测为准。
 *
 * 离线的假上游只能验「形状」，验不了「服务端认不认」——真机正确性由
 * scripts/smoke-image-upload.mjs 负责，这也是这一步唯一可靠的验收方式。
 */
export function signImageX(input: SignInput): Record<string, string> {
  const payloadHash = sha256Hex(input.body ?? '')
  const canonicalQuery = [...input.query]
    .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => k + '=' + v)
    .join('&')
  const headers: Record<string, string> = input.method === 'POST'
    ? { 'x-amz-content-sha256': payloadHash, 'x-amz-date': input.amzDate, 'x-amz-security-token': input.sessionToken }
    : { 'x-amz-date': input.amzDate, 'x-amz-security-token': input.sessionToken }
  const names = Object.keys(headers).sort()
  const signedHeaders = names.join(';')
  const canonicalHeaders = names.map((name) => name + ':' + headers[name] + '\n').join('')
  const canonicalRequest = [input.method, input.path, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const date = input.amzDate.slice(0, 8)
  const scope = date + '/cn-north-1/imagex/aws4_request'
  const stringToSign = ['AWS4-HMAC-SHA256', input.amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const kSigning = hmac(hmac(hmac(hmac('AWS4' + input.secretKey, date), 'cn-north-1'), 'imagex'), 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')
  return {
    ...headers,
    Authorization: 'AWS4-HMAC-SHA256 Credential=' + input.accessKey + '/' + scope
      + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature,
  }
}

/** data:image/png;base64,… 拆成字节与 MIME；解析不了返回 undefined，由调用方报错。 */
export function parseDataUrl(url: string): { bytes: Buffer; mime: string } | undefined {
  const match = /^data:([^;,]+)(;base64)?,([\s\S]*)$/s.exec(url)
  if (match === null) return undefined
  const mime = (match[1] ?? '').toLowerCase()
  const payload = match[3] ?? ''
  const base64 = match[2] === ';base64'
  const bytes = base64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'binary')
  if (bytes.length === 0) return undefined
  return { bytes, mime }
}

function stepName(name: string): string {
  return '图片上传（' + name + '）'
}

/** 一步失败了：HTTP / 传输证据留在错误上，分类交给 classifyDoubaoFailure。 */
function stepFailure(
  name: string,
  detail: string,
  meta: { httpStatus?: number; transport?: boolean; kind?: 'content_blocked' } = {},
): DoubaoUpstreamError {
  return new DoubaoUpstreamError(stepName(name) + '失败：' + detail, undefined, false, meta)
}

/**
 * 审核类措辞。图片被上游审核拦下必须报成 content_blocked：报成网络或额度问题
 * 会把用户引去做无用功（换网络、等额度）。
 */
const MODERATION_PATTERN = /审核|违规|敏感|涉嫌|涉嫌违规|review_state["']?\s*[:=]\s*[2-9]|risk[\s_-]?reject/i

async function readJson<T>(name: string, response: Response): Promise<T> {
  const text = await response.text().catch(() => '')
  if (!response.ok) {
    if (MODERATION_PATTERN.test(text)) {
      throw stepFailure(name, '上游按内容审核拒绝（HTTP ' + response.status + '）' + text.slice(0, 160), { kind: 'content_blocked' })
    }
    throw stepFailure(name, 'HTTP ' + response.status + ' ' + text.slice(0, 200), { httpStatus: response.status })
  }
  try {
    return JSON.parse(text) as T
  } catch {
    throw stepFailure(name, '响应不是 JSON：' + text.slice(0, 160))
  }
}

/** 统一发请求：网络层失败标成 transport，否则会被误判成参数错误。 */
async function send(url: string, init: RequestInit, name: string, signal?: AbortSignal): Promise<Response> {
  try {
    return await fetch(url, { ...init, ...(signal === undefined ? {} : { signal }) })
  } catch (error) {
    if (signal?.aborted === true) throw error
    throw stepFailure(name, (error as Error).message, { transport: true })
  }
}

interface UploadTicket {
  serviceId: string
  accessKey: string
  secretKey: string
  sessionToken: string
}

/** ① 申请上传凭证。 */
async function prepareUpload(options: UploadOptions): Promise<UploadTicket> {
  const url = buildQueryUrl(options.endpoints?.prepare ?? PREPARE_ENDPOINT)
  const headers = buildHeaders(options.credentials, {
    'content-type': 'application/json',
    // 抓包里这两个接口都带它；客户端用它声明 JSON 走字符串编码。
    'agw-js-conv': 'str',
  })
  const response = await send(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ tenant_id: '5', scene_id: '5', resource_type: 2 }),
  }, '申请上传凭证', options.signal)
  const payload = await readJson<{
    code?: number
    msg?: string
    data?: {
      service_id?: string
      upload_auth_token?: { access_key?: string; secret_key?: string; session_token?: string }
    }
  }>('申请上传凭证', response)
  const data = payload.data
  const token = data?.upload_auth_token
  if (payload.code !== 0 || data?.service_id === undefined || token?.access_key === undefined
    || token.secret_key === undefined || token.session_token === undefined) {
    throw stepFailure('申请上传凭证', ('业务码 ' + String(payload.code) + ' ' + (payload.msg ?? '')).trim())
  }
  return {
    serviceId: data.service_id,
    accessKey: token.access_key,
    secretKey: token.secret_key,
    sessionToken: token.session_token,
  }
}

interface AppliedUpload {
  storeUri: string
  auth: string
  uploadHost: string
  sessionKey: string
  /** 本次抓包为 null；协议允许下发额外头，非空时必须带进 PUT。 */
  uploadHeader: Record<string, string>
}

function imagexUrl(endpoint: string, query: Array<[string, string]>): string {
  return endpoint + '?' + query.map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&')
}

/** ②a ApplyImageUpload（GET + SigV4）。 */
async function applyUpload(image: PendingImage, ticket: UploadTicket, options: UploadOptions): Promise<AppliedUpload> {
  const query: Array<[string, string]> = [
    ['Action', 'ApplyImageUpload'],
    ['Version', IMAGEX_VERSION],
    ['ServiceId', ticket.serviceId],
    ['NeedFallback', 'true'],
    ['UploadNum', '1'],
    ['FileSize', String(image.bytes.length)],
    ['FileExtension', '.' + (MIME_EXT[image.mime] ?? 'png')],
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
  const response = await send(
    imagexUrl(options.endpoints?.imagex ?? IMAGEX_ENDPOINT, query),
    { method: 'GET', headers: signed },
    '申请上传地址',
    options.signal,
  )
  const payload = await readJson<{
    Result?: {
      UploadAddress?: {
        StoreInfos?: Array<{ StoreUri?: string; Auth?: string }>
        UploadHosts?: string[]
        UploadHeader?: Record<string, string> | null
        SessionKey?: string
      }
    }
  }>('申请上传地址', response)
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

/**
 * ②b 直传。Content-CRC32 是 8 位小写十六进制，缺了服务端回 4007 校验失败。
 *
 * shortcut: 用 POST 而不是 PUT —— D5 写的 PUT 那一步从未抓到（浏览器 CORS 预检被
 * 过滤），而 POST 是社区里跑通的实现所用的方法，且成功码是响应体里的 code:2000
 * 而不是 HTTP 状态。两种方法 TOS 都收；真机由冒烟脚本确认，若返回 404/405 就换回
 * PUT（upgrade: 冒烟脚本报 404/405 时改成 PUT 并只用 HTTP 状态判成败）。
 */
async function putObject(image: PendingImage, applied: AppliedUpload, options: UploadOptions): Promise<void> {
  const response = await send('https://' + applied.uploadHost + '/upload/v1/' + applied.storeUri, {
    method: 'POST',
    headers: {
      Authorization: applied.auth,
      'Content-CRC32': crc32(image.bytes).toString(16).padStart(8, '0'),
      'Content-Type': image.mime,
      ...applied.uploadHeader,
    },
    body: new Uint8Array(image.bytes),
  }, '直传图片', options.signal)
  const detail = await response.text().catch(() => '')
  let code: number | undefined
  try {
    code = (JSON.parse(detail) as { code?: number }).code
  } catch {
    code = undefined
  }
  // 2000 是 TOS 的成功码；HTTP 2xx 且没有 code 字段也当成成功（老版本只回状态）。
  if (response.ok && (code === undefined || code === 2000 || String(code) === '2000')) return
  throw stepFailure(
    '直传图片',
    'HTTP ' + response.status + ' code ' + String(code) + ' ' + detail.slice(0, 200),
    MODERATION_PATTERN.test(detail) ? { kind: 'content_blocked' } : { httpStatus: response.status },
  )
}

/** ②c CommitImageUpload：UriStatus 2000 才算成功。 */
async function commitUpload(ticket: UploadTicket, sessionKey: string, options: UploadOptions): Promise<DoubaoAttachment> {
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
  const response = await send(
    imagexUrl(options.endpoints?.imagex ?? IMAGEX_ENDPOINT, query),
    { method: 'POST', headers: { ...signed, 'content-type': 'application/json' }, body },
    '提交图片',
    options.signal,
  )
  const payload = await readJson<{
    Result?: {
      Results?: Array<{ Uri?: string; UriStatus?: number }>
      PluginResult?: Array<{ ImageUri?: string; ImageWidth?: number; ImageHeight?: number; ImageFormat?: string }>
    }
  }>('提交图片', response)
  const result = payload.Result?.Results?.[0]
  if (result?.UriStatus !== URI_STATUS_OK || result.Uri === undefined) {
    throw stepFailure('提交图片', 'UriStatus ' + String(result?.UriStatus) + '（成功应为 ' + URI_STATUS_OK + '）')
  }
  const plugin = payload.Result?.PluginResult?.[0]
  return {
    identifier: '',
    name: '',
    uri: plugin?.ImageUri ?? result.Uri,
    width: plugin?.ImageWidth ?? 1,
    height: plugin?.ImageHeight ?? 1,
    format: plugin?.ImageFormat ?? 'png',
  }
}

/** ③ pre_handle：把对象 key 绑到 identifier 上（identifier 是本端生成的 UUID）。 */
async function preHandle(image: PendingImage, identifier: string, key: string, options: UploadOptions): Promise<void> {
  const url = buildQueryUrl(options.endpoints?.preHandle ?? PRE_HANDLE_ENDPOINT)
  const headers = buildHeaders(options.credentials, {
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
          md5: createHash('md5').update(image.bytes).digest('hex'),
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
  const response = await send(url, { method: 'POST', headers, body }, '消息预处理', options.signal)
  const payload = await readJson<{ code?: number; msg?: string }>('消息预处理', response)
  // 这一步的 ack 极短（{"code":0,…}）。code 非 0 就等于 identifier 没绑上，
  // 附件块会指向一个上游不认识的图片 —— 那是「静默丢图」的另一种写法。
  if (payload.code !== undefined && payload.code !== 0) {
    throw stepFailure('消息预处理', '业务码 ' + String(payload.code) + ' ' + (payload.msg ?? ''))
  }
}

/**
 * 上传一张图片，返回能放进附件块的那条记录。
 *
 * identifier 同时出现在 pre_handle 与附件块里，两边必须一致，所以只在这里生成一次。
 */
export async function uploadImage(image: PendingImage, options: UploadOptions): Promise<DoubaoAttachment> {
  if (MIME_EXT[image.mime] === undefined) {
    throw stepFailure('检查类型', '不支持的图片类型 ' + image.mime + '（只支持 png / jpeg / jpg / webp）')
  }
  const ticket = await prepareUpload(options)
  const applied = await applyUpload(image, ticket, options)
  await putObject(image, applied, options)
  const committed = await commitUpload(ticket, applied.sessionKey, options)
  const identifier = globalThis.crypto.randomUUID()
  await preHandle(image, identifier, committed.uri, options)
  return { ...committed, identifier, name: image.name }
}
