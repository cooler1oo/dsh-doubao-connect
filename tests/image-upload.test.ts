/**
 * 图片输入端到端：上传链路 + 附件块 + 能力声明。
 *
 * 这里的期望值全部来自 2026-12-01 的真机抓包，不是从实现里的常量重算出来的 ——
 * 一个用被测常量推算期望值的测试永远不可能失败。抓包原始记录（imagex-wire.md、
 * upload-wire-fixture.json）**不在仓库内**，仅为作者本机留档；URL 形状与抓包一致是
 * 本文件唯一的事实来源，改它等于改协议。
 *
 * 离线跑法：把 fetch 换成假上游，逐条断言请求形状。真机验证靠
 * scripts/smoke-image-upload.mjs（不进 npm test，会消耗真实额度）。
 */
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTestSessionProvider } from './helpers/test-session.ts'
import { DOUBAO_IMAGE_MODEL_ID, DOUBAO_PROVIDER, discoverDoubaoModels } from '../src/domain/catalog/index.ts'
import { REQUIRED_COOKIE_NAMES, type DoubaoCredentials } from '../src/infra/account/index.ts'
import { toPiModel } from '../src/app/adapter/index.ts'
import { DOUBAO_MODELS } from '../src/domain/catalog/index.ts'
import { createDoubaoShim, type DoubaoShim } from '../src/app/shim/index.ts'
import { signImageX } from '../src/infra/upload/index.ts'

vi.mock('../src/doubao-profile.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-profile.ts')>()
  return { ...actual, listDoubaoProfiles: () => [], findDoubaoUserDataDir: () => undefined }
})

const realFetch = globalThis.fetch
const credentials: DoubaoCredentials = {
  ok: true,
  header: REQUIRED_COOKIE_NAMES.map((name) => String(name) + '=test').join('; '),
  pairs: new Map(REQUIRED_COOKIE_NAMES.map((name) => [name, 'test'])),
}

/** 抓包里的那张 1x1 PNG：70 字节、md5 2cd8bde4…、crc32 0795a426。 */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const PNG_DATA_URL = 'data:image/png;base64,' + PNG_BYTES.toString('base64')

/** ImageX 那两个接口的固定应答（键名照抄抓包）。 */
const STORE_URI = 'tos-cn-i-a9rns2rl98/9bdf864ae68b4d1fab6992df475524a5.png'
const SESSION_KEY = 'session-key-from-apply'
const AUTH = 'SpaceKey/a9rns2rl98/1/:version:v2:jwt'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

function frame(event: string, data: unknown): string {
  return 'id: 1\nevent: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'
}

const ANSWER_FRAMES = [
  frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-img' } }),
  frame('STREAM_CHUNK', {
    patch_op: [{
      patch_object: 1,
      patch_type: 1,
      patch_value: {
        content_block: [{
          block_type: 10000,
          block_id: 'ans-img',
          parent_id: '',
          content: { text_block: { text: '这是一张 1x1 的 PNG。' } },
        }],
      },
    }],
  }),
  frame('SSE_REPLY_END', { end_type: 1 }),
]

interface Wire {
  calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string }>
}

/** 假上游：按 URL 把四步链路与 completion 分辨开，并记录每一次请求。 */
function stubUpstream(
  wire: Wire,
  overrides: {
    apply?: () => Response
    commit?: () => Response
    put?: () => Response
    preHandle?: () => Response
  } = {},
): void {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.startsWith('http://127.0.0.1:')) return realFetch(input as RequestInfo | URL, init)
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = typeof init?.body === 'string' ? init.body : ''
    wire.calls.push({ url, method, headers: (init?.headers ?? {}) as Record<string, string>, body })
    if (url.includes('/quota/summary/')) {
      return json({ data: { window_limit_section: { usage_exhausted: false } } })
    }
    if (url.includes('/alice/resource/prepare_upload')) {
      return json({
        code: 0,
        msg: '',
        data: {
          service_id: 'a9rns2rl98',
          upload_path_prefix: 'rc/pc/bot-chat',
          upload_host: 'imagex.bytedanceapi.com',
          upload_auth_token: {
            access_key: 'AK TP'.replace(' ', ''),
            secret_key: 'secret',
            session_token: 'STS2token',
            expired_time: '2026-12-01T19:09:03+08:00',
            current_time: '2026-12-01T18:09:03+08:00',
          },
        },
      })
    }
    if (url.includes('Action=ApplyImageUpload')) {
      return overrides.apply?.() ?? json({
        ResponseMetadata: { RequestId: 'req-apply', Action: 'ApplyImageUpload', Version: '2018-08-01' },
        Result: {
          UploadAddress: {
            StoreInfos: [{ StoreUri: STORE_URI, Auth: AUTH, UploadID: 'upload-id-1' }],
            UploadHosts: ['tos-lf-x.snssdk.com'],
            UploadHeader: null,
            SessionKey: SESSION_KEY,
            Cloud: '',
            CloudAuth: '',
            Idc: '',
            Cluster: 'default',
          },
        },
      })
    }
    if (url.startsWith('https://tos-lf-x.snssdk.com/upload/v1/')) {
      return overrides.put?.() ?? json({ code: 2000 })
    }
    if (url.includes('Action=CommitImageUpload')) {
      return overrides.commit?.() ?? json({
        ResponseMetadata: { RequestId: 'req-commit' },
        Result: {
          Results: [{ Uri: STORE_URI, UriStatus: 2000 }],
          RequestId: 'req-commit',
          PluginResult: [{
            FileName: 'probe3.png',
            SourceUri: STORE_URI,
            ImageUri: STORE_URI,
            ImageWidth: 1,
            ImageHeight: 1,
            ImageMd5: '2cd8bde463f5d82aae0f0cec061d6b8f',
            ImageFormat: 'png',
            ImageSize: 70,
          }],
        },
      })
    }
    if (url.includes('/alice/message/pre_handle_v2_without_conv')) {
      return overrides.preHandle?.() ?? json({ code: 0, data: { pre_generate_id: '63146471954711554' } })
    }
    if (url.includes('/chat/completion')) return sseResponse(ANSWER_FRAMES)
    throw new Error('unexpected fetch in test: ' + url)
  }))
}

function findCall(wire: Wire, needle: string): { url: string; method: string; headers: Record<string, string>; body: string } {
  const call = wire.calls.find((c) => c.url.includes(needle))
  if (call === undefined) throw new Error('no upstream call matched ' + needle)
  return call
}

let shims: DoubaoShim[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const shim of shims.splice(0)) await shim.close()
})

async function postChat(shim: DoubaoShim, payload: unknown): Promise<Response> {
  const base = await shim.baseUrl()
  return realFetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + shim.token(), 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

describe('ImageX signature shape', () => {
  it('copies the captured headers: GET signs date and security token only, POST also signs the body hash', () => {
    const base = {
      path: '/top/v1',
      query: [['Action', 'ApplyImageUpload'], ['ServiceId', 'a9rns2rl98']] as Array<[string, string]>,
      amzDate: '20261201T100843Z',
      accessKey: 'AK',
      secretKey: 'SK',
      sessionToken: 'TOKEN',
    }
    const get = signImageX({ ...base, method: 'GET' })
    expect(get.Authorization).toContain('Credential=AK/20261201/cn-north-1/imagex/aws4_request')
    expect(get.Authorization).toContain('SignedHeaders=x-amz-date;x-amz-security-token,')
    expect(get.Authorization).toMatch(/Signature=[0-9a-f]{64}$/)
    expect(get['x-amz-security-token']).toBe('TOKEN')
    expect(get['x-amz-content-sha256']).toBeUndefined()

    const post = signImageX({ ...base, method: 'POST', body: '{"SessionKey":"x"}' })
    expect(post.Authorization).toContain('SignedHeaders=x-amz-content-sha256;x-amz-date;x-amz-security-token,')
    // 请求体哈希必须是真算出来的 sha256，不是空串哈希也不是常量。
    expect(post['x-amz-content-sha256']).toBe(
      createHash('sha256').update('{"SessionKey":"x"}').digest('hex'),
    )
  })
})

describe('image input capability', () => {
  it('every catalogued entry declares image input, because every one was measured reading a picture', () => {
    // MEASURED 2026-12-01 on the live account: all 19 selectable entries answered
    // the colour of a solid-colour PNG, and the same question without an
    // attachment answered 「你还没有上传图片哦。」. Anything declared text-only
    // hides the attachment affordance from a model that would have read it.
    const inputOf = (id: string): readonly string[] => {
      const info = DOUBAO_MODELS.find((m) => m.id === id)
      if (info === undefined) throw new Error('missing model ' + id)
      return toPiModel(info, 'http://127.0.0.1:1/v1', DOUBAO_PROVIDER).input as readonly string[]
    }
    for (const info of DOUBAO_MODELS) expect(inputOf(info.id)).toEqual(['text', 'image'])
    // The alias is still catalogue-only: it produces pictures rather than
    // reading them, and it is not a Doubao model_item_key.
    expect(inputOf(DOUBAO_IMAGE_MODEL_ID)).toEqual(['text', 'image'])
  })

  it('the discovered catalog row agrees with the picker descriptor', () => {
    // 模型发现（宿主选择器的数据来源）和 pi-ai 描述符必须是同一个说法：
    // 两处各写一份常量时，选择器会承诺一个请求侧根本不发的 image。
    const modalitiesOf = (id: string): readonly string[] => {
      const row = discoverDoubaoModels().find((model) => model.id === id)
      if (row === undefined) throw new Error('missing model ' + id)
      return row.inputModalities
    }
    for (const info of DOUBAO_MODELS) expect(modalitiesOf(info.id)).toEqual(['text', 'image'])
    expect(modalitiesOf(DOUBAO_IMAGE_MODEL_ID)).toEqual(['text', 'image'])
  })
})

describe('image input end to end (four step chain)', () => {
  it('uploads, pre-handles and attaches a message image, and sends the text block too', async () => {
    const wire: Wire = { calls: [] }
    stubUpstream(wire)
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)

    const response = await postChat(shim, {
      model: '0',
      stream: false,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '这张图里是什么？' },
          { type: 'image_url', image_url: { url: PNG_DATA_URL } },
        ],
      }],
    })
    expect(response.status).toBe(200)

    // ① 申请上传凭证：抓包里的三个常量。
    const prepare = findCall(wire, '/alice/resource/prepare_upload')
    expect(prepare.method).toBe('POST')
    expect(JSON.parse(prepare.body)).toEqual({ tenant_id: '5', scene_id: '5', resource_type: 2 })

    // ②a ApplyImageUpload：GET，参数带真实文件大小与扩展名（含点号）。
    const apply = findCall(wire, 'Action=ApplyImageUpload')
    expect(apply.method).toBe('GET')
    const applyUrl = new URL(apply.url)
    expect(applyUrl.origin + applyUrl.pathname).toBe('https://www.doubao.com/top/v1')
    expect(applyUrl.searchParams.get('Version')).toBe('2018-08-01')
    expect(applyUrl.searchParams.get('ServiceId')).toBe('a9rns2rl98')
    expect(applyUrl.searchParams.get('FileSize')).toBe('70')
    expect(applyUrl.searchParams.get('FileExtension')).toBe('.png')

    // ②b 直传：URL 自己拼，带头是 Auth + 8 位十六进制 CRC32。
    const put = findCall(wire, '/upload/v1/')
    expect(put.url).toBe('https://tos-lf-x.snssdk.com/upload/v1/' + STORE_URI)
    expect(put.headers.Authorization).toBe(AUTH)
    // 期望值独立于实现：0795a426 是这张 70 字节 PNG 的 CRC32。
    expect(put.headers['Content-CRC32']).toBe('0795a426')

    // ②c CommitImageUpload：只带 SessionKey。
    const commit = findCall(wire, 'Action=CommitImageUpload')
    expect(commit.method).toBe('POST')
    expect(new URL(commit.url).searchParams.get('ServiceId')).toBe('a9rns2rl98')
    expect(JSON.parse(commit.body)).toEqual({ SessionKey: SESSION_KEY })

    // ③ 预处理：上行实体的键与层级照抄抓包。
    const preHandle = findCall(wire, '/alice/message/pre_handle_v2_without_conv')
    const preBody = JSON.parse(preHandle.body) as any
    expect(preBody.uplink_entity.entity_type).toBe(2)
    const entity = preBody.uplink_entity.entity_content
    expect(entity.file).toEqual({
      file_name: 'image.png',
      key: STORE_URI,
      md5: '2cd8bde463f5d82aae0f0cec061d6b8f',
      file_type: 2,
      image: { key: STORE_URI },
      size: 70,
    })
    expect(entity.image).toEqual({ key: STORE_URI })
    expect(typeof preBody.uplink_entity.identifier).toBe('string')
    expect(preBody.bot_id).toBe('7338286299411103781')

    // ④ 发消息：文本块 + 10052 附件块并存，identifier 用第③步那个。
    const chat = findCall(wire, '/chat/completion')
    const chatBody = JSON.parse(chat.body) as any
    const blocks = chatBody.messages[0].content_block as any[]
    expect(blocks.map((b) => b.block_type)).toEqual([10000, 10052])
    expect(blocks[0].content.text_block.text).toContain('这张图里是什么？')
    const attachment = blocks[1].content.attachment_block.attachments[0]
    expect(attachment).toMatchObject({
      type: 1,
      identifier: preBody.uplink_entity.identifier,
      parse_state: 0,
      review_state: 1,
      upload_status: 1,
      progress: 100,
      src: '',
      image: {
        name: 'image.png',
        uri: STORE_URI,
        image_ori: { url: '', width: 1, height: 1, format: 'png', url_formats: {} },
      },
    })
    expect(blocks[1].parent_id).toBe('')
  })

  it('several images in one message become multiple attachments of one block', async () => {
    const wire: Wire = { calls: [] }
    stubUpstream(wire)
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)

    const response = await postChat(shim, {
      model: '0',
      stream: false,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '比较这两张图' },
          { type: 'image_url', image_url: { url: PNG_DATA_URL } },
          { type: 'image_url', image_url: { url: PNG_DATA_URL } },
        ],
      }],
    })
    expect(response.status).toBe(200)

    // ADR-0005：同轮复用 STS 票据（只调 1 次 prepare_upload），同 md5 跳过重复 TOS 上传，
    // 但每张图仍新签 identifier 并各执行 1 次 pre_handle_v2_without_conv。
    expect(wire.calls.filter((c) => c.url.includes('/alice/resource/prepare_upload'))).toHaveLength(1)
    expect(wire.calls.filter((c) => c.url.includes('Action=ApplyImageUpload'))).toHaveLength(1)
    expect(wire.calls.filter((c) => c.url.includes('/alice/message/pre_handle_v2_without_conv'))).toHaveLength(2)

    const chatBody = JSON.parse(findCall(wire, '/chat/completion').body) as any
    const blocks = chatBody.messages[0].content_block as any[]
    const attachments = blocks.flatMap((b) => b.block_type === 10052 ? b.content.attachment_block.attachments : [])
    expect(attachments).toHaveLength(2)
    const ids = attachments.map((a: any) => a.identifier)
    expect(new Set(ids).size).toBe(2)
  })

  it('a text only request keeps its shape: no 10052 block and no upload calls', async () => {
    const wire: Wire = { calls: [] }
    stubUpstream(wire)
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)

    const response = await postChat(shim, {
      model: '0',
      stream: false,
      messages: [{ role: 'user', content: '你好' }],
    })
    expect(response.status).toBe(200)
    expect(wire.calls.some((c) => c.url.includes('/alice/resource/prepare_upload'))).toBe(false)
    const blocks = (JSON.parse(findCall(wire, '/chat/completion').body) as any).messages[0].content_block
    expect(blocks.map((b: any) => b.block_type)).toEqual([10000])
  })
})

describe('an upload failure never drops the image silently', () => {
  it('a non 2000 CommitImageUpload fails the turn and names the upload step', async () => {
    const wire: Wire = { calls: [] }
    stubUpstream(wire, {
      commit: () => json({
        ResponseMetadata: { RequestId: 'req-commit' },
        Result: { Results: [{ Uri: STORE_URI, UriStatus: 5000 }], RequestId: 'req-commit', PluginResult: [] },
      }),
    })
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)

    const response = await postChat(shim, {
      model: '0',
      stream: false,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image_url', image_url: { url: PNG_DATA_URL } },
        ],
      }],
    })

    expect(response.status).not.toBe(200)
    const payload = await response.json() as any
    expect(String(payload.error.message)).toContain('上传')
    // 整轮失败 = 一个字的回答都没发出去。
    expect(wire.calls.some((c) => c.url.includes('/chat/completion'))).toBe(false)
  })

  it('a dead session during upload is a session failure, not a network one', async () => {
    const wire: Wire = { calls: [] }
    stubUpstream(wire)
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)

    // prepare_upload 被服务端按登录态拒绝。
    const prepareIndex = 0
    const stubbed = globalThis.fetch as unknown as (i: any, init?: any) => Promise<Response>
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
      const url = String(input)
      if (url.includes('/alice/resource/prepare_upload')) {
        wire.calls.push({ url, method: (init?.method ?? 'GET').toUpperCase(), headers: {}, body: '' })
        return new Response('', { status: 401 })
      }
      return stubbed(input, init)
    }))
    void prepareIndex

    const response = await postChat(shim, {
      model: '0',
      stream: false,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image_url', image_url: { url: PNG_DATA_URL } },
        ],
      }],
    })
    // 401 = 登录态（session_dead）；网络问题会是 502。归错类会把用户送去检查网络。
    expect(response.status).toBe(401)
    expect(response.headers.get('x-should-retry')).toBe('false')
    const payload = await response.json() as any
    expect(payload.error.code).not.toBe('TIMEOUT')
    expect(payload.error.code).not.toBe('RATE_LIMIT')
  })

  it('an unreadable image block fails the turn instead of being sent as text', async () => {
    const wire: Wire = { calls: [] }
    stubUpstream(wire)
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)

    const response = await postChat(shim, {
      model: '0',
      stream: false,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          // 远端 URL 不是附件块能吃的形状；丢掉它就等于「模型没看见图」。
          { type: 'image_url', image_url: { url: 'https://example.invalid/cat.png' } },
        ],
      }],
    })

    expect(response.status).not.toBe(200)
    const payload = await response.json() as any
    expect(String(payload.error.message)).toContain('图片')
    expect(wire.calls.some((c) => c.url.includes('/chat/completion'))).toBe(false)
  })

  it('an upstream moderation refusal is content_blocked, not network or quota', async () => {
    const wire: Wire = { calls: [] }
    stubUpstream(wire, {
      commit: () => new Response(
        JSON.stringify({ ResponseMetadata: { Error: { Code: 'RiskRejected', Message: '图片涉嫌违规，未通过审核' } } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
    })
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)

    const response = await postChat(shim, {
      model: '0',
      stream: false,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image_url', image_url: { url: PNG_DATA_URL } },
        ],
      }],
    })

    expect(response.status).toBe(400)
    const payload = await response.json() as any
    expect(payload.error.code).toBe('CONTENT_BLOCKED')
    expect(response.headers.get('x-should-retry')).toBe('false')
  })

  it('a 500 whose text merely mentions 敏感 stays a server failure', async () => {
    const wire: Wire = { calls: [] }
    stubUpstream(wire, {
      // 网关嫌参数里有个空值 —— 内部故障，不是「这条内容被拦下」。
      // 文案里带「敏感」二字，正是旧规则过宽时会误判的那个形状。
      commit: () => new Response(
        JSON.stringify({ ResponseMetadata: { Error: { Code: 'InternalError', Message: '网关对空值敏感，拒绝处理' } } }),
        { status: 500, headers: { 'content-type': 'application/json' } },
      ),
    })
    const shim = createDoubaoShim({ sessionProvider: makeTestSessionProvider(() => credentials) })
    shims.push(shim)

    const response = await postChat(shim, {
      model: '0',
      stream: false,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image_url', image_url: { url: PNG_DATA_URL } },
        ],
      }],
    })

    const payload = await response.json() as any
    // 归成 content_blocked 会叫用户「换一种表达」，而真正该做的是重试。
    expect(payload.error.code).not.toBe('CONTENT_BLOCKED')
    expect(payload.error.code).toBe('SERVER')
    expect(response.headers.get('x-should-retry')).toBe('true')
  })
})
