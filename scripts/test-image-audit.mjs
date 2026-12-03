#!/usr/bin/env node
/**
 * image-gate.mjs 与 TS 源文件的一致性 / 纯函数测试。零依赖，不联网。
 *
 * 跑：node scripts/test-image-audit.mjs
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  MAX_ASPECT,
  MIN_ASPECT,
  MIN_IMAGE_SIDE,
  REFERER_RULES,
  brandTokens,
  imageRequestHeaders,
  isBrandOfficialHost,
  isValidWebp,
  probeImage,
  readImageSize,
  registrableDomain,
  safeHostname,
} from './lib/image-gate.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PROXY_TS = join(ROOT, 'frontend/server/utils/imageProxy.ts')
const TRUST_TS = join(ROOT, 'frontend/server/utils/imageTrust.ts')

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  ✗ ${name}`)
    console.error(`      ${error instanceof Error ? error.message : String(error)}`)
  }
}

function parseProxyReferers(source) {
  const fnMatch = source.match(/function getImageRequestHeaders[\s\S]*?\n}/)
  assert.ok(fnMatch, 'imageProxy.ts 里找不到 getImageRequestHeaders，解析规则需要更新')

  const pairs = []
  let pending = []

  // 按出现顺序扫描：hostname.endsWith('x') 累积，遇到 headers.Referer = 'y' 时归属
  for (const match of fnMatch[0].matchAll(/hostname\.endsWith\('([^']+)'\)|headers\.Referer\s*=\s*'([^']+)'/g)) {
    if (match[1]) {
      pending.push(match[1])
    } else if (match[2]) {
      for (const suffix of pending) {
        pairs.push({ suffix, referer: match[2] })
      }
      pending = []
    }
  }

  return pairs
}

console.log('\n[1] imageProxy.ts host→Referer 一致性')

await test('镜像表覆盖 imageProxy.ts 的全部 host 键', async () => {
  const source = await readFile(PROXY_TS, 'utf8')
  const expected = parseProxyReferers(source)

  assert.ok(expected.length >= 5, `解析到的 host 规则过少: ${expected.length}`)

  const actual = new Map(REFERER_RULES.map((rule) => [rule.suffix, rule.referer]))

  for (const { suffix, referer } of expected) {
    assert.ok(actual.has(suffix), `镜像表缺少 host 键: ${suffix}`)
    assert.equal(actual.get(suffix), referer, `${suffix} 的 Referer 与 TS 源不一致`)
  }

  assert.equal(actual.size, expected.length, '镜像表存在 TS 源里没有的多余 host 键')
})

await test('Referer 规则与 imageProxy.ts 的取值逐条相同', async () => {
  const source = await readFile(PROXY_TS, 'utf8')
  const expected = parseProxyReferers(source)
  const sourceReferers = new Set(expected.map((entry) => entry.referer))
  const mirrorReferers = new Set(REFERER_RULES.map((entry) => entry.referer))
  assert.deepEqual([...mirrorReferers].sort(), [...sourceReferers].sort())
})

await test('imageRequestHeaders 真的带上对应 Referer', () => {
  assert.equal(imageRequestHeaders('https://www.haier.com/a.jpg').Referer, 'https://www.haier.com/')
  assert.equal(imageRequestHeaders('https://gree.com/a.jpg').Referer, 'https://www.gree.com/')
  assert.equal(
    imageRequestHeaders('https://website-ishutime.oss-cn-chengdu.aliyuncs.com/a.jpg').Referer,
    'https://www.quanyou.com.cn/',
  )
  assert.equal(imageRequestHeaders('https://www.tcl.com/a.jpg').Referer, 'https://www.tcl.com/')
  assert.equal(imageRequestHeaders('https://static1.adidas.com.cn/a.png').Referer, undefined)
})

console.log('\n[2] 常量与 imageTrust.ts 同口径')

await test('尺寸 / 长宽比常量', () => {
  assert.equal(MIN_IMAGE_SIDE, 300)
  assert.equal(MIN_ASPECT, 0.55)
  assert.equal(MAX_ASPECT, 2.1)
})

await test('imageTrust.ts 源码里的同名常量未被改动', async () => {
  const source = await readFile(TRUST_TS, 'utf8')
  assert.match(source, /const MIN_IMAGE_SIDE = 300\b/)
  assert.match(source, /const MIN_ASPECT = 0\.55\b/)
  assert.match(source, /const MAX_ASPECT = 2\.1\b/)
})

console.log('\n[3] 品牌官域判定')

await test('官方域命中', () => {
  assert.equal(isBrandOfficialHost('store.sony.com.tw', brandTokens('索尼')), true)
  assert.equal(isBrandOfficialHost('www.sonystyle.com.cn', brandTokens('Sony')), true)
  assert.equal(isBrandOfficialHost('global.sennheiser-hearing.com', brandTokens('森海塞尔')), true)
  assert.equal(isBrandOfficialHost('static1.adidas.com.cn', brandTokens('Adidas')), true)
  assert.equal(isBrandOfficialHost('webimg.muji.com.cn', brandTokens('MUJI')), true)
  assert.equal(
    isBrandOfficialHost('bz-bose-prod-pub.oss-cn-shanghai.aliyuncs.com', brandTokens('Bose')),
    true,
  )
})

await test('第三方域名拒绝', () => {
  assert.equal(isBrandOfficialHost('img.alicdn.com', brandTokens('索尼')), false)
  assert.equal(isBrandOfficialHost('qnam.smzdm.com', brandTokens('索尼')), false)
  assert.equal(isBrandOfficialHost('k.sinaimg.cn', brandTokens('Bose')), false)
  assert.equal(isBrandOfficialHost('cdn.shopify.com', brandTokens('Breville')), false)
})

await test('中文品牌别名与短词元', () => {
  assert.deepEqual(brandTokens('小米').sort(), ['mi', 'xiaomi'])
  assert.equal(isBrandOfficialHost('cdn.cnbj1.fds.api.mi-img.com', brandTokens('小米')), true)
  assert.equal(isBrandOfficialHost('zdmimg.com', brandTokens('小米')), false)
})

await test('safeHostname / registrableDomain', () => {
  assert.equal(safeHostname('https://WWW.Example.COM/a.png'), 'example.com')
  assert.equal(safeHostname('not a url'), '')
  assert.equal(registrableDomain('store.sony.com.tw'), 'sony.com.tw')
  assert.equal(registrableDomain('a.b.example.co.uk'), 'example.co.uk')
})

console.log('\n[4] 图片头解析')

function pngHeader(width, height) {
  const buffer = Buffer.alloc(33)
  buffer.writeUInt32BE(0x89504e47, 0)
  buffer.writeUInt32BE(0x0d0a1a0a, 4)
  buffer.writeUInt32BE(0x0000000d, 8)
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

await test('PNG / GIF / WebP / JPEG 尺寸解析', () => {
  assert.deepEqual(readImageSize(pngHeader(800, 600)), { width: 800, height: 600 })

  const gif = Buffer.alloc(16)
  gif.write('GIF89a', 0, 'ascii')
  gif.writeUInt16LE(320, 6)
  gif.writeUInt16LE(240, 8)
  assert.deepEqual(readImageSize(gif), { width: 320, height: 240 })

  const webp = Buffer.alloc(40)
  webp.write('RIFF', 0, 'ascii')
  webp.write('WEBP', 8, 'ascii')
  webp.write('VP8X', 12, 'ascii')
  webp.writeUIntLE(799, 24, 3)
  webp.writeUIntLE(599, 27, 3)
  assert.deepEqual(readImageSize(webp), { width: 800, height: 600 })

  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0x90, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ])
  assert.deepEqual(readImageSize(jpeg), { width: 400, height: 300 })
})

await test('isValidWebp 认容器头与 RIFF 长度', () => {
  const make = (length, riffSize) => {
    const buffer = Buffer.alloc(length)
    buffer.write('RIFF', 0, 'ascii')
    buffer.writeUInt32LE(riffSize, 4)
    buffer.write('WEBP', 8, 'ascii')
    buffer.write('VP8X', 12, 'ascii')
    return buffer
  }

  assert.equal(isValidWebp(make(32, 24)), true)
  assert.equal(isValidWebp(make(32, 999)), false)
  assert.equal(isValidWebp(Buffer.from('not a webp at all')), false)
  assert.equal(isValidWebp(Buffer.alloc(0)), false)
})

console.log('\n[5] 体检分类（不联网）')

await test('非品牌域直接 not_brand_host', async () => {
  const result = await probeImage('https://img.alicdn.com/example.jpg', brandTokens('索尼'))
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'not_brand_host')
})

await test('非法 URL 与 gateImage 同口径（无 host → not_brand_host）', async () => {
  const result = await probeImage('not-a-url', brandTokens('索尼'))
  assert.equal(result.ok, false)
  // imageTrust.ts 里 safeHostname 返回 '' → isBrandOfficialHost 直接 false
  assert.equal(result.reason, 'not_brand_host')
})

console.log(`\n结果: ${passed} 通过, ${failed} 失败\n`)
process.exit(failed === 0 ? 0 : 1)
