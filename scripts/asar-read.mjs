// Self-calibrating asar reader for modern (4-u32) headers.
import { openSync, readSync, closeSync, statSync } from 'node:fs'
const [, , archive, ...rest] = process.argv
const mode = rest[0]
const fd = openSync(archive, 'r')
const sz = statSync(archive).size
const u0 = Buffer.alloc(16); readSync(fd, u0, 0, 16, 0)
const w0 = u0.readUInt32LE(0), w1 = u0.readUInt32LE(4), w2 = u0.readUInt32LE(8), w3 = u0.readUInt32LE(12)
// read generous header region
const region = Buffer.alloc(Math.min(sz, Math.max(w1, w2, w3) + 64))
readSync(fd, region, 0, region.length, 0)
let jsonStart = -1
for (let i = 0; i < Math.min(64, region.length); i++) if (region[i] === 0x7b) { jsonStart = i; break }
if (jsonStart < 0) throw new Error('no JSON start')
// brace-match from jsonStart, tracking string escapes
let depth = 0, inStr = false, esc = false, jsonEnd = -1
for (let i = jsonStart; i < region.length; i++) {
  const c = region[i]
  if (inStr) { if (esc) esc = false; else if (c === 0x5c) esc = true; else if (c === 0x22) inStr = false; continue }
  if (c === 0x22) inStr = true
  else if (c === 0x7b) depth++
  else if (c === 0x7d) { depth--; if (depth === 0) { jsonEnd = i + 1; break } }
}
const header = JSON.parse(region.toString('utf8', jsonStart, jsonEnd))
// calibrate dataStart: try candidate offsets, read 'package.json' at root and validate JSON
function readFileAt(dataStart, node) {
  const data = Buffer.alloc(node.size)
  readSync(fd, data, 0, node.size, dataStart + Number(node.offset))
  return data
}
const probeNode = header.files['package.json']
let dataStart = -1
const candidates = [8 + w1, 8 + w2, 8 + w3, jsonStart + w1, jsonStart + w2, jsonStart + w3, jsonEnd, jsonEnd + 4, 16 + w1]
for (const c of candidates) {
  if (c <= 0 || c >= sz) continue
  try {
    if (!probeNode || probeNode.files) continue
    const d = readFileAt(c, probeNode)
    const j = JSON.parse(d.toString('utf8'))
    if (j && (j.name || j.main)) { dataStart = c; break }
  } catch (e) { /* next candidate */ }
}
if (mode === 'cat') {
  const path = rest[1]
  let node = header
  for (const seg of path.split('/')) { node = node?.files?.[seg]; if (!node) throw new Error('not found: ' + path) }
  if (node.files) throw new Error('is directory')
  process.stdout.write(readFileAt(dataStart, node))
} else if (mode === 'info') {
  console.log(JSON.stringify({ w0, w1, w2, w3, jsonStart, jsonEnd, dataStart }))
} else {
  const re = rest[1] ? new RegExp(rest[1], 'i') : null
  function walk(n, prefix) {
    for (const [name, v] of Object.entries(n.files || {})) {
      const p = prefix ? prefix + '/' + name : name
      if (v.files) { if (!re || re.test(p)) console.log('D ' + p); walk(v, p) }
      else if (!re || re.test(p)) console.log('F ' + p + ' ' + v.size)
    }
  }
  walk(header, '')
}
closeSync(fd)
