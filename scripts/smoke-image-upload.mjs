#!/usr/bin/env node
/**
 * 真机冒烟：把一张图真的传上去，走完四步链路，再看模型能不能描述它。
 *
 *   node scripts/smoke-image-upload.mjs                      # 只上传，不发消息（不消耗对话额度）
 *   node scripts/smoke-image-upload.mjs --chat               # 额外发一条消息，让模型读图（消耗额度）
 *   node scripts/smoke-image-upload.mjs --file shot.png --chat
 *
 * 它**不在 npm test 里**：这条链路要真账号、真额度，进了 CI 就会变成计费陷阱。
 * 上传步骤只写图床，不发消息；只有显式加 --chat 才会花对话额度。
 *
 * 退出码：0 = 全通；1 = 有一步失败（打印是哪一步、HTTP 状态与响应片段）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Windows: a dynamic import needs a file:// URL. A bare "D:\…" path throws
// ERR_UNSUPPORTED_ESM_URL_SCHEME (Received protocol 'd:'), which is how this
// script failed the first time it was run.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const srcMod = (rel) => pathToFileURL(join(ROOT, 'src', rel)).href
const { loadDoubaoCredentials } = await import(srcMod('infra/account/index.ts'))
const { uploadImages } = await import(srcMod('infra/upload/index.ts'))
const { parseInlineDataUrl: parseDataUrl } = await import(srcMod('domain/wire/index.ts'))
const { buildChatBody, streamChat } = await import(srcMod('infra/upstream/index.ts'))

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('Usage: node scripts/smoke-image-upload.mjs [--file <path>] [--chat]')
  process.exit(0)
}

/** 抓包用的那张 1x1 PNG：70 字节，最小可上传样本。 */
const DEFAULT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

const chat = process.argv.includes('--chat')
const file = argValue('--file')

let bytes = DEFAULT_PNG
let name = 'smoke.png'
if (file !== undefined) {
  bytes = readFileSync(file)
  name = file.split(/[\\/]/).pop() ?? 'smoke.png'
}
const mime = name.toLowerCase().endsWith('.webp') ? 'image/webp'
  : /\.jpe?g$/i.test(name) ? 'image/jpeg'
  : 'image/png'

// 自检：数据 URL 解析必须和直接读字节一致，否则测的就不是要发的那些字节。
const roundTrip = parseDataUrl('data:' + mime + ';base64,' + bytes.toString('base64'))
if (roundTrip === undefined || !Buffer.from(roundTrip.bytes).equals(bytes)) {
  console.error('自检失败：parseDataUrl 与原始字节不一致')
  process.exit(1)
}

const credentials = loadDoubaoCredentials({ force: true })
if (!credentials.ok) {
  console.error('没有可用的登录态：' + (credentials.reason ?? '请先在浏览器里扫码登录'))
  process.exit(1)
}

const startedAt = Date.now()
let attachment
try {
  [attachment] = await uploadImages([{ bytes, mime, name }], { credentials })
} catch (error) {
  console.error('上传失败：' + error.message)
  console.error('  （四步链路里哪一步失败，名字就在括号里；HTTP 状态与响应片段也在上面）')
  process.exit(1)
}
console.log('① 上传完成 ' + (Date.now() - startedAt) + 'ms')
console.log('   identifier = ' + attachment.identifier)
console.log('   uri        = ' + attachment.uri)
console.log('   尺寸/格式   = ' + attachment.width + 'x' + attachment.height + ' ' + attachment.format)

if (!chat) {
  console.log('\n只上传，未发消息（不消耗对话额度）。加 --chat 让模型读图。')
  process.exit(0)
}

const body = buildChatBody('这张图里是什么？用一句话说。', { modelKey: '0', attachments: [attachment] })
const blockTypes = body.messages[0].content_block.map((block) => block.block_type)
console.log('\n② 请求体里的块类型 = ' + JSON.stringify(blockTypes) + '（应为 [10000,10052]）')

let text = ''
try {
  const result = await streamChat('这张图里是什么？用一句话说。', {
    credentials,
    modelKey: '0',
    attachments: [attachment],
  })
  text = result.text
} catch (error) {
  console.error('对话失败：' + error.message)
  process.exit(1)
}
console.log('③ 模型回答：' + text.trim().slice(0, 400))
console.log(text.trim() === '' ? '失败：模型没有回答' : '通过：模型看见了这张图')
process.exit(text.trim() === '' ? 1 : 0)
