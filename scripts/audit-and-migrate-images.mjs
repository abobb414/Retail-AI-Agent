#!/usr/bin/env node
/**
 * 商品图离线流水线：体检 → 官页补图 → webp 压缩 → R2 上传。
 *
 * 零依赖（只用 Node 22 内置模块 + 系统 CLI 转换器）。
 *
 * 用法：
 *   node scripts/audit-and-migrate-images.mjs --audit-only --limit=20
 *   node scripts/audit-and-migrate-images.mjs --limit=20 --dry-run
 *   node scripts/audit-and-migrate-images.mjs --resume --concurrency=12
 *
 * 产物：
 *   frontend/server/data/productMediaAudit.json   下游脚本读取
 *   scripts/.cache/media-audit.state.json         断点（原子写）
 *   scripts/.cache/media-audit-tmp/<id>.webp      压缩产物（dry-run 可检查）
 *
 * 注意：判定规则镜像自 frontend/server/utils/imageTrust.ts 与 imageProxy.ts。
 * 那两份文件不能改；本脚本也不能直接 import（无扩展名相对导入 + 无 ts 运行时）。
 * 漂移由 scripts/test-image-audit.mjs 兜底。
 */

import { execFile } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  IMAGE_UA,
  brandTokens,
  downloadImage,
  isBlockedHost,
  isValidWebp,
  probeImage,
  readImageSize,
  safeHostname,
} from './lib/image-gate.mjs'

const execFileAsync = promisify(execFile)

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PRODUCTS_FILE = join(ROOT, 'frontend/server/data/realProductsEnriched.json')
const OUT_FILE = join(ROOT, 'frontend/server/data/productMediaAudit.json')
const CACHE_DIR = join(ROOT, 'scripts/.cache')
const STATE_FILE = join(CACHE_DIR, 'media-audit.state.json')
// 临时压缩产物目录。默认放仓库内便于 dry-run 直接检查，
// 但受限/沙箱环境会拦截大批量删除，此时用 AUDIT_TMP_DIR 指到系统临时目录。
const TMP_DIR = process.env.AUDIT_TMP_DIR || join(CACHE_DIR, 'media-audit-tmp')

// 清理失败只在首次提示一次：个别环境（沙箱 safe-delete 阈值、只读挂载）
// 会拒绝 rm，不该因为清不干净临时文件就让整批迁移中断。
let tmpCleanupWarned = false
async function cleanupQuietly(target, options) {
  try {
    await rm(target, options)
  } catch (error) {
    if (!tmpCleanupWarned) {
      tmpCleanupWarned = true
      const detail = error instanceof Error ? error.message : String(error)
      console.error(`[warn] 临时文件清理被拒绝（${detail.slice(0, 120)}）；继续执行，产物目录：${TMP_DIR}`)
    }
  }
}

const TARGET_MIN_BYTES = 30 * 1024
const TARGET_MAX_BYTES = 100 * 1024
const OVERSIZE_BYTES = 400 * 1024
const LONG_EDGE = 800
const WEBP_QUALITY = 82

// ── CLI ────────────────────────────────────────────────────────────

const args = parseArgs(process.argv.slice(2))

if (args.help) {
  printHelp()
  process.exit(0)
}

const mode = args.auditOnly ? 'audit' : args.dryRun ? 'dry-run' : 'migrate'
const concurrency = args.concurrency ?? 8
const limit = args.limit ?? 0
const useResume = args.resume && !args.force

// ── 主流程 ─────────────────────────────────────────────────────────

const startedAt = Date.now()

const productDoc = JSON.parse(await readFile(PRODUCTS_FILE, 'utf8'))
const allProducts = [...productDoc.products].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
const targets = limit > 0 ? allProducts.slice(0, limit) : allProducts

await mkdir(CACHE_DIR, { recursive: true })
if (mode !== 'audit') {
  await mkdir(TMP_DIR, { recursive: true })
}

/** id -> state item（含内部字段 _host/_reasons/_compressed_bytes，输出时会剥离） */
const stateItems = new Map()

if (useResume) {
  try {
    const state = JSON.parse(await readFile(STATE_FILE, 'utf8'))
    for (const [id, item] of Object.entries(state.items ?? {})) {
      stateItems.set(id, item)
    }
    log(`断点续跑：已载入 ${stateItems.size} 条历史结果`)
  } catch {
    log('断点文件不存在或不可读，从头开始')
  }
} else {
  await rm(STATE_FILE, { force: true })
}

// 长任务开始前就注册，Ctrl-C 才能落盘（SIGKILL 无法覆盖）
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    log(`\n收到 ${signal}，正在保存断点…`)
    await flushState()
    process.exit(130)
  })
}

const targetIds = new Set(targets.map((p) => p.id))
const pending = targets.filter((p) => {
  if (!(useResume && stateItems.has(p.id))) return true
  if (args.retryNonR2) {
    return stateItems.get(p.id)?.image_status !== 'r2_verified'
  }
  return false
})
const alreadyDone = targets.length - pending.length

if (pending.length === 0) {
  log('目标范围内全部已处理，直接出报告')
}

const converters = mode === 'audit' ? [] : await detectConverters()
if (mode !== 'audit') {
  log(
    converters.length
      ? `转换器：${converters.map((c) => c.name).join(' → ')}`
      : '⚠️ 未找到可用 webp 转换器（sharp / cwebp / sips / python3-Pillow）',
  )
}

const r2 = readR2Config()
if (mode === 'migrate' && !r2.configured) {
  log('未配置 R2 凭证，已跳过上传')
}

let r2SkipNoticePrinted = mode === 'migrate' && !r2.configured
let cursor = 0
let completed = 0
let flushChain = Promise.resolve()

async function runWorker() {
  while (true) {
    const index = cursor
    cursor += 1
    if (index >= pending.length) {
      return
    }

    const product = pending[index]
    const item = await processProduct(product)
    stateItems.set(item.id, item)
    completed += 1

    if (completed % 10 === 0 || completed === pending.length) {
      log(`[${completed}/${pending.length}] ${item.id} → ${item.image_status}${item.error ? ` (${item.error})` : ''}`)
    }

    if (completed % 25 === 0) {
      await flushState()
    }
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(pending.length, 1)) }, runWorker))
await flushState()

const output = buildOutput()
await writeJsonAtomic(OUT_FILE, output)

printReport(output, {
  elapsedMs: Date.now() - startedAt,
  mode,
  totalProducts: allProducts.length,
  alreadyDone,
})

// ── 单条处理 ───────────────────────────────────────────────────────

function buildImageCandidates(rawUrl) {
  if (!rawUrl) return []
  const list = []
  const uniqloMatch = rawUrl.match(/^(https?:\/\/www\.uniqlo\.cn\/hmall\/test\/[^/]+)\/chip\/\d+\/(COL\d+)\.jpg$/i)
  if (uniqloMatch) {
    list.push(`${uniqloMatch[1]}/sku/561/${uniqloMatch[2]}.jpg`)
    list.push(`${uniqloMatch[1]}/main/first/561/1.jpg`)
  }
  const encoded = /[^\x20-\x7e]/.test(rawUrl) ? encodeURI(rawUrl) : rawUrl
  if (!list.includes(encoded)) list.push(encoded)
  if (encoded !== rawUrl && !list.includes(rawUrl)) list.push(rawUrl)
  return list
}

async function processProduct(product) {
  const itemStartedAt = Date.now()
  const id = product.id
  const originalImage = product.image || ''
  const host = safeHostname(originalImage)
  const tokens = brandTokens(product.brand)
  const reasons = []

  const candidates = buildImageCandidates(originalImage)
  let final = { ok: false, reason: 'empty_url' }
  let source = 'enriched'
  let usedUrl = originalImage
  let referer

  for (const candidateUrl of candidates) {
    const res = await probeImage(candidateUrl, tokens)
    final = res
    usedUrl = candidateUrl
    if (res.ok) {
      if (candidateUrl !== originalImage) {
        source = 'enriched_upgraded'
      }
      break
    }
  }

  if (!final.ok) {
    reasons.push(final.reason)

    // 官页补图：体检失败才走这一步，成功则整条链路按官方页图重算
    if (product.source_url) {
      const rescued = await rescueFromOfficialPage(product.source_url, tokens)
      if (rescued?.result?.ok) {
        final = rescued.result
        usedUrl = rescued.url
        referer = rescued.referer
        source = 'official_page'
      } else if (rescued?.pageError) {
        reasons.push(rescued.pageError)
      }
    }
  }

  const base = {
    id,
    image: final.ok ? usedUrl : '',
    original_image: originalImage,
    image_status: 'missing',
    source,
    bytes: 0,
    width: final.width || 0,
    height: final.height || 0,
    error: null,
    _host: host || final.host,
    _reasons: reasons,
    _compressed_bytes: 0,
    _latency_ms: 0,
  }

  // 体检不通过：彻底不可恢复
  if (!final.ok) {
    base.error = final.reason
    base.image = ''
    base._latency_ms = Date.now() - itemStartedAt
    return base
  }

  base.bytes = final.bytes || 0

  // 只体检：保留原 URL
  if (mode === 'audit') {
    base.image_status = 'source_verified'
    base._latency_ms = Date.now() - itemStartedAt
    return base
  }

  // 压缩
  const converted = await compressToWebp(id, usedUrl, referer)

  if (!converted.ok) {
    reasons.push(converted.error)
    base.error = converted.error
    base.image_status = 'source_verified'
    base._latency_ms = Date.now() - itemStartedAt
    return base
  }

  base._compressed_bytes = converted.bytes
  const compressedSize = { width: converted.width, height: converted.height }

  // dry-run：不传 R2。bytes/尺寸按「本应上传的压缩产物」记录，容量统计才有意义
  if (mode === 'dry-run') {
    base.image_status = 'r2_pending'
    base.bytes = converted.bytes
    base.width = compressedSize.width || base.width
    base.height = compressedSize.height || base.height
    base._latency_ms = Date.now() - itemStartedAt
    return base
  }

  // 正式迁移
  if (!r2.configured) {
    if (!r2SkipNoticePrinted) {
      console.log('未配置 R2 凭证，已跳过上传')
      r2SkipNoticePrinted = true
    }
    base.image_status = 'r2_pending'
    base.bytes = converted.bytes
    base.width = compressedSize.width || base.width
    base.height = compressedSize.height || base.height
    base._latency_ms = Date.now() - itemStartedAt
    return base
  }

  try {
    const publicUrl = await uploadToR2(id, converted.buffer)
    base.image = publicUrl
    base.image_status = 'r2_verified'
    base.bytes = converted.bytes
    base.width = compressedSize.width || base.width
    base.height = compressedSize.height || base.height
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    reasons.push('r2_upload_failed')
    base.image_status = 'r2_pending'
    base.error = `r2_upload_failed: ${message.slice(0, 200)}`
  }

  base._latency_ms = Date.now() - itemStartedAt
  return base
}

// ── 官页补图 ───────────────────────────────────────────────────────

async function rescueFromOfficialPage(pageUrl, tokens) {
  let html
  try {
    html = await fetchPageHtml(pageUrl)
  } catch (error) {
    return { pageError: classifyPageError(error) }
  }

  const candidates = extractImageCandidates(html, pageUrl)
  if (!candidates.length) {
    return { pageError: 'page_no_image' }
  }

  const pageReferer = (() => {
    try {
      return `${new URL(pageUrl).origin}/`
    } catch {
      return undefined
    }
  })()

  let lastReason = 'page_no_image'
  for (const url of candidates.slice(0, 10)) {
    const result = await probeImage(url, tokens, { referer: pageReferer })
    if (!result.ok) {
      lastReason = result.reason
      continue
    }
    // gateImage 对 SVG 走 unknown_size 放行；但本站点常把 logo/占位图放在 og:image，
    // 且 webp 转换器无法栅格化 SVG。补图时跳过 SVG，继续看下一个候选。
    if (/svg/i.test(result.contentType) || /\.svg(?:[?#]|$)/i.test(url)) {
      lastReason = 'not_image'
      continue
    }
    return { url, referer: pageReferer, result }
  }

  return { pageError: `page_${lastReason}` }
}

async function fetchPageHtml(rawUrl) {
  let currentUrl = new URL(rawUrl)
  if (!['http:', 'https:'].includes(currentUrl.protocol) || isBlockedHost(currentUrl.hostname)) {
    throw new Error('url not allowed')
  }

  for (let hop = 0; hop <= 3; hop += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 12_000)
    let response
    try {
      response = await fetch(currentUrl, {
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'User-Agent': IMAGE_UA,
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        redirect: 'manual',
        signal: controller.signal,
      })
    } catch (error) {
      throw new Error(error?.name === 'AbortError' ? 'timeout' : 'network_error')
    } finally {
      clearTimeout(timer)
    }

    const location = response.headers.get('location')
    if (response.status < 300 || response.status >= 400 || !location) {
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`http_${response.status}`)
      }
      const contentType = (response.headers.get('content-type') || '').toLowerCase()
      if (contentType && !contentType.includes('html') && !contentType.includes('xml')) {
        await response.body?.cancel()
        throw new Error('not_html')
      }
      return await readTextCapped(response, 2 * 1024 * 1024)
    }

    await response.body?.cancel()
    currentUrl = new URL(location, currentUrl)
    if (!['http:', 'https:'].includes(currentUrl.protocol) || isBlockedHost(currentUrl.hostname)) {
      throw new Error('redirect not allowed')
    }
  }

  throw new Error('too many redirects')
}

function classifyPageError(error) {
  const message = error instanceof Error ? error.message : String(error)
  if (message === 'timeout') return 'page_timeout'
  if (message === 'not_html') return 'page_not_html'
  if (/^http_\d+$/.test(message)) return message.replace('http_', 'page_http_')
  return 'page_network_error'
}

function extractImageCandidates(html, pageUrl) {
  const urls = []
  const seen = new Set()

  const push = (raw) => {
    if (!raw) return
    const cleaned = decodeHtmlEntities(String(raw).trim().replace(/^['"]|['"]$/g, ''))
    if (!cleaned || cleaned.startsWith('data:') || cleaned.startsWith('javascript:')) return
    let absolute
    try {
      absolute = new URL(cleaned, pageUrl).href
    } catch {
      return
    }
    if (!/^https?:/i.test(absolute) || seen.has(absolute)) return
    seen.add(absolute)
    urls.push(absolute)
  }

  // 1) og:image（含 og:image:url）
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    if (!/(?:property|name)\s*=\s*["']og:image(?::url)?["']/i.test(tag)) continue
    const content = tag.match(/content\s*=\s*["']([^"']*)["']/i)
    if (content) push(content[1])
  }

  // 2) JSON-LD
  for (const match of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      collectJsonLdImages(JSON.parse(match[1]), push)
    } catch {
      // 站点经常输出带尾逗号的非法 JSON，忽略即可
    }
  }

  // 3) <img>：优先主图语义，再按 DOM 顺序
  const imgTags = html.match(/<img\b[^>]*>/gi) ?? []
  const scored = imgTags.map((tag, index) => {
    const attrs = {}
    for (const attr of tag.matchAll(/([a-zA-Z:@_-]+)\s*=\s*["']([^"']*)["']/g)) {
      attrs[attr[1].toLowerCase()] = attr[2]
    }
    const src = attrs['data-src'] || attrs['data-original'] || attrs['data-lazy-src'] || attrs.src
    const hint = `${attrs.class || ''} ${attrs.id || ''} ${attrs.alt || ''}`.toLowerCase()
    const weight = /main|product|hero|primary|gallery|detail|zoom/.test(hint) ? 2 : 1
    return { src, weight, index }
  })
    .filter((entry) => entry.src)
    .sort((a, b) => b.weight - a.weight || a.index - b.index)

  for (const entry of scored.slice(0, 20)) {
    push(entry.src)
  }

  return urls
}

function collectJsonLdImages(node, push) {
  if (!node) return
  if (Array.isArray(node)) {
    for (const entry of node) collectJsonLdImages(entry, push)
    return
  }
  if (typeof node !== 'object') return

  for (const [key, value] of Object.entries(node)) {
    if (key === 'image' || key === 'thumbnailUrl' || key === 'contentUrl') {
      if (typeof value === 'string') push(value)
      else if (Array.isArray(value)) value.forEach((entry) => typeof entry === 'string' ? push(entry) : collectJsonLdImages(entry, push))
      else if (value && typeof value === 'object') collectJsonLdImages(value, push)
    } else if (typeof value === 'object') {
      collectJsonLdImages(value, push)
    }
  }
}

async function readTextCapped(response, maxBytes) {
  const chunks = []
  let received = 0
  for await (const chunk of response.body) {
    received += chunk.byteLength
    chunks.push(chunk)
    if (received >= maxBytes) break
  }
  return Buffer.concat(chunks).toString('utf8')
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
}

// ── 压缩 ───────────────────────────────────────────────────────────

async function detectConverters() {
  const available = []

  try {
    await import('sharp')
    available.push({ name: 'sharp', run: runSharp })
  } catch {
    // 未安装 sharp：正常路径
  }

  if (await commandWorks('cwebp', ['-version'])) {
    available.push({ name: 'cwebp', run: runCwebp })
  }

  if (await sipsSupportsWebp()) {
    available.push({ name: 'sips', run: runSips })
  }

  // 超出需求书的兜底：本机 macOS 的 sips 只能读 webp，不能写。
  // 没有它时 dry-run 无法产出合法 webp，因此额外探测 Pillow。
  if (await commandWorks('python3', ['-c', 'import PIL'])) {
    available.push({ name: 'python3-pillow', run: runPillow })
  }

  return available
}

async function commandWorks(command, args) {
  try {
    await execFileAsync(command, args, { timeout: 10_000 })
    return true
  } catch {
    return false
  }
}

async function sipsSupportsWebp() {
  try {
    const { stdout } = await execFileAsync('sips', ['--formats'], { timeout: 10_000 })
    return /org\.webmproject\.webp\s+webp\s+Writable/i.test(stdout)
  } catch {
    return false
  }
}

async function compressToWebp(id, url, referer) {
  let downloaded
  try {
    downloaded = await downloadImage(url, { referer, timeoutMs: 45_000 })
  } catch (error) {
    return { ok: false, error: 'download_failed', detail: error instanceof Error ? error.message : String(error) }
  }

  if (downloaded.buffer.length === 0) {
    return { ok: false, error: 'convert_failed', detail: 'empty body' }
  }

  if (converters.length === 0) {
    return { ok: false, error: 'convert_failed', detail: 'no converter' }
  }

  const workDir = await mkdtemp(join(TMP_DIR, `${sanitizeFilename(id)}-`))
  const inputPath = join(workDir, 'input')
  // 产物留在 TMP_DIR/<id>.webp，dry-run 可直接用 file/xxd 检查
  const outputPath = join(TMP_DIR, `${sanitizeFilename(id)}.webp`)

  try {
    await writeFile(inputPath, downloaded.buffer)

    let lastError = ''
    for (const converter of converters) {
      try {
        await cleanupQuietly(outputPath, { force: true })
        await converter.run(inputPath, outputPath)
        const buffer = await readFile(outputPath)
        if (!isValidWebp(buffer)) {
          lastError = `${converter.name}: invalid webp`
          continue
        }
        if (buffer.length > OVERSIZE_BYTES) {
          return { ok: false, error: 'oversize', detail: `${buffer.length} bytes`, bytes: buffer.length }
        }
        const size = readImageSize(buffer)
        return {
          ok: true,
          buffer,
          bytes: buffer.length,
          width: size.width,
          height: size.height,
          tool: converter.name,
          quality: buffer.length >= TARGET_MIN_BYTES && buffer.length <= TARGET_MAX_BYTES ? 'in_range' : 'out_of_range',
        }
      } catch (error) {
        lastError = `${converter.name}: ${error instanceof Error ? error.message : String(error)}`
      }
    }

    return { ok: false, error: 'convert_failed', detail: lastError }
  } finally {
    await cleanupQuietly(workDir, { recursive: true, force: true })
  }
}

async function runSharp(inputPath, outputPath) {
  const { default: sharp } = await import('sharp')
  await sharp(inputPath)
    .rotate()
    .resize({ width: LONG_EDGE, height: LONG_EDGE, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: WEBP_QUALITY })
    .toFile(outputPath)
}

async function runCwebp(inputPath, outputPath) {
  await execFileAsync(
    'cwebp',
    ['-quiet', '-q', String(WEBP_QUALITY), '-resize', String(LONG_EDGE), '0', inputPath, '-o', outputPath],
    { timeout: 60_000 },
  )
}

async function runSips(inputPath, outputPath) {
  await execFileAsync(
    'sips',
    ['-Z', String(LONG_EDGE), '-s', 'format', 'webp', '-s', 'formatOptions', String(WEBP_QUALITY), inputPath, '--out', outputPath],
    { timeout: 60_000 },
  )
}

async function runPillow(inputPath, outputPath) {
  const script = [
    'import sys',
    'from PIL import Image',
    'im = Image.open(sys.argv[1])',
    'im.load()',
    "if im.mode not in ('RGB', 'RGBA'):",
    "    im = im.convert('RGBA')",
    'im.thumbnail((800, 800), Image.LANCZOS)',
    "im.save(sys.argv[2], 'WEBP', quality=82, method=4)",
  ].join('\n')
  await execFileAsync('python3', ['-c', script, inputPath, outputPath], { timeout: 60_000 })
}

function sanitizeFilename(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'item'
}

// ── R2 / SigV4 ─────────────────────────────────────────────────────

function readR2Config() {
  const viaWrangler = process.env.R2_UPLOAD_VIA_WRANGLER === '1'
  const wranglerBin = process.env.WRANGLER_BIN || 'wrangler'
  const config = {
    viaWrangler,
    wranglerBin,
    accountId: process.env.R2_ACCOUNT_ID || '',
    accessKeyId: process.env.R2_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
    bucket: process.env.R2_BUCKET || '',
    publicBaseUrl: (process.env.R2_PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    // 仅用于本地 mock / MinIO 等 S3 兼容端点的联调；不设置时走 Cloudflare 官方地址
    endpoint: (process.env.R2_ENDPOINT || '').replace(/\/+$/, ''),
  }
  config.configured = viaWrangler
    ? Boolean(config.bucket && config.publicBaseUrl)
    : Boolean(
        config.accountId && config.accessKeyId && config.secretAccessKey && config.bucket && config.publicBaseUrl,
      )
  return config
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

function hmacSha256(key, data) {
  return createHmac('sha256', key).update(data).digest()
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

/**
 * 自实现 SigV4（S3 兼容）。signature 代码路径未在真实 R2 上验证过——
 * 没有凭证时不会执行到这里。关键点：
 * - region 固定 auto，service s3
 * - 参与签名的 header 必须与实际发送的一致（host 必须来自 URL，不带端口）
 * - payload hash 用 body 的 sha256
 */
async function uploadToR2(id, buffer) {
  const objectKey = `sku/${id}.webp`
  if (r2.viaWrangler) {
    const tmpFile = join(TMP_DIR, `upload-${sanitizeFilename(id)}-${process.pid}-${Date.now()}.webp`)
    await writeFile(tmpFile, buffer)
    try {
      await execFileAsync(
        r2.wranglerBin,
        [
          'r2',
          'object',
          'put',
          `${r2.bucket}/${objectKey}`,
          '--file',
          tmpFile,
          '--content-type',
          'image/webp',
          '--cache-control',
          'public, max-age=31536000, immutable',
          '--remote',
        ],
        { timeout: 60_000, cwd: join(ROOT, 'worker') },
      )
      return `${r2.publicBaseUrl}/${objectKey}`
    } finally {
      await cleanupQuietly(tmpFile, { force: true })
    }
  }

  const endpoint = r2.endpoint || `https://${r2.accountId}.r2.cloudflarestorage.com`
  const endpointUrl = new URL(endpoint)
  const host = endpointUrl.host
  const prefix = endpointUrl.pathname.replace(/\/+$/, '')
  const canonicalUri = `${prefix}/${encodeRfc3986(r2.bucket)}/${objectKey.split('/').map(encodeRfc3986).join('/')}`
  const url = `${endpointUrl.origin}${canonicalUri}`

  const now = new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = sha256Hex(buffer)
  const contentType = 'image/webp'
  const cacheControl = 'public, max-age=31536000, immutable'

  const canonicalHeaders =
    `cache-control:${cacheControl}\n` +
    `content-type:${contentType}\n` +
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`
  const signedHeaders = 'cache-control;content-type;host;x-amz-content-sha256;x-amz-date'
  const canonicalRequest = ['PUT', canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')

  const credentialScope = `${dateStamp}/auto/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n')

  const kDate = hmacSha256(`AWS4${r2.secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, 'auto')
  const kService = hmacSha256(kRegion, 's3')
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${r2.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60_000)
  try {
    const response = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: authorization,
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
      },
      body: buffer,
      signal: controller.signal,
    })

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`)
    }

    await response.body?.cancel()
    return `${r2.publicBaseUrl}/${objectKey}`
  } finally {
    clearTimeout(timer)
  }
}

// ── 输出 / 状态 ─────────────────────────────────────────────────────

function buildOutput() {
  const items = []
  const byReason = {}
  const byHost = {}

  let r2Verified = 0
  let sourceVerified = 0
  let missing = 0
  let r2Pending = 0
  let totalBytes = 0

  for (const id of [...targetIds].sort()) {
    const item = stateItems.get(id)
    if (!item) continue

    items.push({
      id: item.id,
      image: item.image,
      original_image: item.original_image,
      image_status: item.image_status,
      source: item.source,
      bytes: item.bytes,
      width: item.width,
      height: item.height,
      error: item.error,
    })

    if (item.image_status === 'r2_verified') r2Verified += 1
    else if (item.image_status === 'r2_pending') r2Pending += 1
    else if (item.image_status === 'source_verified') sourceVerified += 1
    else if (item.image_status === 'missing') missing += 1

    totalBytes += Number(item.bytes) || 0

    // by_reason 按「每条最终错误」计一次，保证总数不超过 processed。
    // 官页尝试的中间原因仍保留在断点文件的 _reasons 里供排查。
    if (item.error) {
      const reason = String(item.error).split(':')[0].trim()
      byReason[reason] = (byReason[reason] || 0) + 1
    }

    const host = item._host || safeHostname(item.original_image) || '(unknown)'
    const bucket = byHost[host] ?? (byHost[host] = { ok: 0, fail: 0 })
    if (item.image_status === 'missing') bucket.fail += 1
    else bucket.ok += 1
  }

  return {
    generated_at: new Date().toISOString(),
    summary: {
      total: allProducts.length,
      processed: items.length,
      r2_verified: r2Verified,
      source_verified: sourceVerified,
      missing,
      r2_pending: r2Pending,
      total_kb: Math.round(totalBytes / 1024),
      by_reason: byReason,
      by_host: byHost,
    },
    items,
  }
}

async function flushState() {
  const payload = {
    version: 1,
    updated_at: new Date().toISOString(),
    items: Object.fromEntries(stateItems),
  }
  flushChain = flushChain.then(() => writeJsonAtomic(STATE_FILE, payload)).catch(() => {})
  return flushChain
}

async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`)
  await rename(tmp, file)
}

// ── 报告 ───────────────────────────────────────────────────────────

function printReport(output, meta) {
  const { summary, items } = output
  const success = summary.source_verified + summary.r2_pending + summary.r2_verified
  const successRate = summary.processed ? (success / summary.processed) * 100 : 0
  const avgLatency = average(items.map((item) => stateItems.get(item.id)?._latency_ms ?? 0))
  const compressedSizes = items
    .map((item) => stateItems.get(item.id)?._compressed_bytes ?? 0)
    .filter((value) => value > 0)

  const lines = []
  lines.push('')
  lines.push('================ 图片体检报告 ================')
  lines.push(`模式: ${meta.mode}    并发: ${concurrency}    耗时: ${(meta.elapsedMs / 1000).toFixed(1)}s`)
  lines.push(`处理: ${summary.processed}/${meta.totalProducts}${limit ? `（--limit=${limit}）` : ''}`)
  lines.push('')
  lines.push('状态:')
  lines.push(`  r2_verified     ${summary.r2_verified}`)
  lines.push(`  source_verified ${summary.source_verified}`)
  lines.push(`  r2_pending      ${summary.r2_pending}`)
  lines.push(`  missing         ${summary.missing}`)
  lines.push(`  可用率          ${successRate.toFixed(1)}%`)
  lines.push('')
  lines.push(`图片总容量: ${(summary.total_kb / 1024).toFixed(2)} MB`)
  if (compressedSizes.length) {
    const totalCompressed = compressedSizes.reduce((sum, value) => sum + value, 0)
    lines.push(
      `压缩后平均体积: ${(totalCompressed / compressedSizes.length / 1024).toFixed(1)} KB ` +
        `（${compressedSizes.length} 张，区间 ${(Math.min(...compressedSizes) / 1024).toFixed(0)}–${(Math.max(...compressedSizes) / 1024).toFixed(0)} KB）`,
    )
    if (summary.processed === meta.totalProducts) {
      lines.push(`全量 ${meta.totalProducts} 件预计容量: ${(totalCompressed / 1024 / 1024).toFixed(1)} MB —— ${totalCompressed < 300 * 1024 * 1024 ? '< 300MB ✅' : '≥ 300MB ⚠️'}`)
    } else {
      const projected = (totalCompressed / compressedSizes.length) * meta.totalProducts
      lines.push(`按当前均值外推全量: ${(projected / 1024 / 1024).toFixed(1)} MB —— ${projected < 300 * 1024 * 1024 ? '< 300MB' : '≥ 300MB'}`)
    }
  }
  lines.push(`平均单图耗时: ${avgLatency.toFixed(0)} ms（含官页补图/压缩）`)
  lines.push('')

  const reasons = Object.entries(summary.by_reason).sort((a, b) => b[1] - a[1])
  if (reasons.length) {
    lines.push('失败原因 Top:')
    for (const [reason, count] of reasons.slice(0, 12)) {
      lines.push(`  ${reason}: ${count}`)
    }
    lines.push('')
  }

  const hosts = Object.entries(summary.by_host)
    .map(([host, stat]) => ({ host, ...stat, total: stat.ok + stat.fail }))
    .filter((entry) => entry.fail > 0)
    .sort((a, b) => b.fail - a.fail || b.total - a.total)

  if (hosts.length) {
    lines.push('失败域名 Top:')
    for (const entry of hosts.slice(0, 10)) {
      lines.push(`  ${entry.host}  失败 ${entry.fail}/${entry.total}（ok ${entry.ok}）`)
    }
    lines.push('')
  }

  lines.push(`产物: ${OUT_FILE}`)
  lines.push(`断点: ${STATE_FILE}`)
  lines.push('==============================================')

  console.log(lines.join('\n'))
}

function average(values) {
  if (!values.length) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

// ── 参数 / 日志 ────────────────────────────────────────────────────

function parseArgs(argv) {
  const parsed = {
    auditOnly: false,
    dryRun: false,
    limit: 0,
    concurrency: 8,
    resume: false,
    retryNonR2: false,
    force: false,
    help: false,
  }

  for (const arg of argv) {
    if (arg === '--audit-only') parsed.auditOnly = true
    else if (arg === '--dry-run') parsed.dryRun = true
    else if (arg === '--resume') parsed.resume = true
    else if (arg === '--retry-non-r2') parsed.retryNonR2 = true
    else if (arg === '--force') parsed.force = true
    else if (arg === '--help' || arg === '-h') parsed.help = true
    else if (arg.startsWith('--limit=')) parsed.limit = parsePositive(arg, 'limit', 0)
    else if (arg.startsWith('--concurrency=')) parsed.concurrency = parsePositive(arg, 'concurrency', 1)
    else {
      console.error(`未知参数: ${arg}（--help 查看用法）`)
      process.exit(1)
    }
  }

  if (parsed.auditOnly && parsed.dryRun) {
    console.error('--audit-only 与 --dry-run 不能同时使用')
    process.exit(1)
  }

  return parsed
}

function parsePositive(arg, name, min) {
  const raw = arg.slice(arg.indexOf('=') + 1)
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min) {
    console.error(`--${name} 需要 ≥ ${min} 的整数，收到: ${raw}`)
    process.exit(1)
  }
  return value
}

function printHelp() {
  console.log(`用法: node scripts/audit-and-migrate-images.mjs [flags]

  --audit-only      只体检，不压缩、不上传
  --dry-run         体检 + 压缩到 scripts/.cache/media-audit-tmp，但不上传 R2
  --limit=N         只处理按 id 排序后的前 N 条
  --concurrency=N   并发数（默认 8）
  --resume          从 scripts/.cache/media-audit.state.json 断点续跑
  --force           忽略断点重跑
  --help            显示本帮助

环境变量（上传 R2 时需要）:
  R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET R2_PUBLIC_BASE_URL

转换器探测顺序: sharp（若装了）→ cwebp → sips → python3-Pillow（兜底）`)
}

function log(message) {
  console.error(message)
}
