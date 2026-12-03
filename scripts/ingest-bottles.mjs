#!/usr/bin/env node
/**
 * 保温杯垂类扩库（真实数据，可从 Shopify products.json 复现）
 *
 * 数据来源：品牌自营商城 products.json（官方商品与官方图），
 * 容量取自变体标题或商品标题，材质只在官网明示 18/8、304、316 时才写牌号。
 * 价格 = 官方美元价 × 实时 USD/CNY 汇率，换算基准写进 specs_json 便于审计。
 *
 * 流程：解析 → 筛选 → 图片下载校验（短边≥300 / 比例 0.55–2.1）→ WebP(长边≤800,q82)
 *       → R2 → D1 → Workers AI bge-m3 → Vectorize
 *
 * 用法：
 *   node scripts/ingest-bottles.mjs --dry-run          # 只打印候选，不动线上
 *   node scripts/ingest-bottles.mjs --limit=12 --commit # 真入库
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const IN_DIR = process.env.INGEST_DIR || '/tmp/ingest'
const TMP_DIR = '/tmp/retail-bottle-ingest'
const OUT_DIR = join(ROOT, 'scripts/output')
const WORKER_DIR = join(ROOT, 'worker')

const WRANGLER_BIN = process.env.WRANGLER_BIN || 'wrangler'
const PYTHON_BIN = process.env.PYTHON_BIN || '/Users/alistairbo/.venv-html-to-docx/bin/python3'
const R2_BUCKET = 'retail-product-images'
const R2_PUBLIC_BASE = 'https://pub-b63d752556b5447eaef088ad3211f5c3.r2.dev'
const D1_DB = 'retail-ai-agent-db'
const VECTOR_INDEX = 'retail-ai-agent-products-bge-m3'
const ACCOUNT_ID = '9d0909e202dd05cad2de11f934fa64bb'
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run') || !args.includes('--commit')
const limit = Number(args.find((a) => a.startsWith('--limit='))?.split('=')[1] || 12)

// ───────────────────── 汇率 ─────────────────────

async function getFx() {
  if (process.env.USD_CNY) return { rate: Number(process.env.USD_CNY), source: 'env' }
  const r = await fetch('https://open.er-api.com/v6/latest/USD')
  const j = await r.json()
  if (!j?.rates?.CNY) throw new Error('汇率获取失败')
  return { rate: j.rates.CNY, source: `open.er-api.com@${j.time_last_update_utc}` }
}

// ───────────────────── 读入 ─────────────────────

function loadProducts(name) {
  const candidates = [`${name}.json`, `${name}_p1.json`, `${name}_nav.txt`]
  for (const f of candidates) {
    const p = join(IN_DIR, f)
    if (!existsSync(p)) continue
    const raw = readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
    const j = JSON.parse(raw)
    if (Array.isArray(j.products)) return j.products
  }
  const merged = []
  for (let i = 1; i <= 3; i++) {
    const p = join(IN_DIR, `${name}_p${i}.json`)
    if (!existsSync(p)) break
    merged.push(...JSON.parse(readFileSync(p, 'utf8')).products)
  }
  return merged
}

// ───────────────────── 解析 ─────────────────────

const OZ_TO_ML = 29.5735

function parseCapacity(text) {
  if (!text) return null
  const s = String(text)
  let m = s.match(/(\d+(?:\.\d+)?)\s*(?:fl\.?\s*)?oz\b/i)
  if (m) return Math.round(Number(m[1]) * OZ_TO_ML)
  m = s.match(/(\d+(?:\.\d+)?)\s*(?:L|liter|litre)\b/i)
  if (m) {
    const ml = Number(m[1]) * 1000
    if (ml >= 200 && ml <= 5000) return Math.round(ml)
  }
  m = s.match(/(\d{3,4})\s*ml\b/i)
  if (m) {
    const ml = Number(m[1])
    if (ml >= 200 && ml <= 5000) return ml
  }
  return null
}

function parseMaterial(text) {
  const s = String(text || '')
  if (/316\s*(?:stainless|steel|不锈钢)|18\/10/i.test(s)) return '18/10 不锈钢(316)'
  if (/18\/8|304/i.test(s)) return '18/8 不锈钢(304)'
  if (/stainless steel|不锈钢/i.test(s)) return '不锈钢'
  return null
}

/** 塑料/玻璃/陶瓷容器不是保温杯，直接排除 */
function isNonSteelVessel(text) {
  const s = String(text || '')
  if (/tritan|plastic|polypropylene|\bPP\b|glass|ceramic|silicon/i.test(s)) return true
  return false
}

/** 只有官网明示牌号才算可核实材质 */
function hasVerifiedGrade(material) {
  return Boolean(material && /18\/8|18\/10|304|316/.test(material))
}

function cleanText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function slugify(s) {
  return String(s)
    .toLowerCase()
    .replace(/[®™©]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}

const BRANDS = [
  {
    key: 'zojirushi',
    name: 'Zojirushi',
    nameCn: '象印',
    site: 'https://store.zojirushi.com',
    pick: (p) => /^Vacuum Insulated (Mugs|Bottles|Tumblers)$/.test(p.product_type || ''),
    prefer: (p) => /Mug|Bottle/i.test(p.title),
  },
  {
    key: 'thermos',
    name: 'Thermos',
    nameCn: '膳魔师',
    site: 'https://www.thermos.com',
    pick: (p) => /Drinkware/i.test(p.product_type || '') && !/insulator|koozie|can cooler/i.test(p.title),
    prefer: (p) => /Bottle|Mug|Tumbler/i.test(p.title),
  },
  {
    key: 'klean',
    name: 'Klean Kanteen',
    nameCn: 'Klean Kanteen',
    site: 'https://www.kleankanteen.com',
    pick: (p) => /Bottle|Tumbler|Cup|Mug/i.test(`${p.product_type} ${p.title}`) && !/insulator|koozie|can cooler/i.test(p.title),
    prefer: (p) => /Insulated|TKWide|Rise/i.test(p.title),
  },
]

/** Vectorize 的 id 上限 64 字节，超长时只截 slug，保证同一商品 id 稳定 */
function makeId(brandKey, handle, cap) {
  const suffix = `-${cap}ml`
  const head = `${brandKey}-`
  const maxSlug = 64 - head.length - suffix.length
  let slug = slugify(handle)
  if (slug.length > maxSlug) slug = slug.slice(0, maxSlug).replace(/-+$/, '')
  return `${head}${slug}${suffix}`
}

function variantsOf(p, brand) {
  const body = cleanText(p.body_html)
  const material = parseMaterial(`${body} ${p.title}`)
  const titleCap = parseCapacity(p.title)
  const out = []
  const seen = new Set()
  for (const v of p.variants || []) {
    const cap = parseCapacity(v.title) || titleCap
    if (!cap) continue
    const key = `${cap}`
    if (seen.has(key)) continue // 同容量多颜色只留一个
    seen.add(key)
    const priceUsd = Number(v.price)
    if (!Number.isFinite(priceUsd) || priceUsd <= 0) continue
    out.push({
      capacityMl: cap,
      priceUsd,
      variantTitle: v.title,
      material,
      available: v.available,
    })
  }
  if (!out.length && titleCap) {
    const priceUsd = Number(p.variants?.[0]?.price)
    if (priceUsd > 0) out.push({ capacityMl: titleCap, priceUsd, variantTitle: p.variants?.[0]?.title, material, available: p.variants?.[0]?.available })
  }
  return out.map((v) => ({
    ...v,
    id: makeId(brand.key, p.handle, v.capacityMl),
    model: (p.title.match(/[A-Z]{2}-[A-Z0-9]{2,6}/) || [])[0] || null,
    handle: p.handle,
    title: p.title,
    image: p.images?.[0]?.src || null,
    body,
    url: `${brand.site}/products/${p.handle}`,
    brand: brand.name,
    brandCn: brand.nameCn,
  }))
}

// ───────────────────── 组装候选 ─────────────────────

const fx = await getFx()
const all = []
for (const brand of BRANDS) {
  let products = []
  try {
    products = loadProducts(brand.key)
  } catch (e) {
    console.error(`✗ ${brand.key} 读取失败: ${e.message}`)
    continue
  }
  const picked = products.filter((p) => brand.pick(p) && p.images?.length && p.variants?.length)
  console.error(`  ${brand.name}: ${products.length} 产品 → ${picked.length} 命中`)
  for (const p of picked) all.push(...variantsOf(p, brand))
}

// 去重 + 只留保温容器（容量 300–1200ml 覆盖 500–1000 的主力段，另留小杯）
const strict = !args.includes('--allow-unverified')
const dropped = { plastic: 0, noGrade: 0, dup: 0, range: 0, noImage: 0 }
const seen = new Set()
const seenModel = new Set()
const candidates = all
  .filter((x) => {
    if (!x.image) { dropped.noImage++; return false }
    if (x.capacityMl < 450 || x.capacityMl > 1200) { dropped.range++; return false }
    if (isNonSteelVessel(`${x.title} ${x.body.slice(0, 600)}`)) { dropped.plastic++; return false }
    if (strict && !hasVerifiedGrade(x.material)) { dropped.noGrade++; return false }
    if (seen.has(x.id)) { dropped.dup++; return false }
    seen.add(x.id)
    const modelKey = `${x.brand}|${(x.model || x.handle).slice(0, 6)}|${x.capacityMl}`
    if (seenModel.has(modelKey)) { dropped.dup++; return false }
    seenModel.add(modelKey)
    return true
  })
  .sort((a, b) => a.capacityMl - b.capacityMl || a.priceUsd - b.priceUsd)

// 品牌轮转选品：每个品牌按容量从小到大出队，保证品牌与价位都摊开
const buckets = new Map()
for (const c of candidates) {
  if (!buckets.has(c.brand)) buckets.set(c.brand, [])
  buckets.get(c.brand).push(c)
}
const selected = []
let round = 0
const want = Math.max(limit, 12)
while (selected.length < want && round < 40) {
  let added = false
  for (const [, list] of buckets) {
    // 同一品牌同一容量段只取一款
    const used = new Set(selected.filter((s) => s.brand === list[0]?.brand).map((s) => Math.floor(s.capacityMl / 100)))
    const next = list.find((c) => !used.has(Math.floor(c.capacityMl / 100)))
    if (next) {
      selected.push(next)
      list.splice(list.indexOf(next), 1)
      added = true
      if (selected.length >= want) break
    }
  }
  if (!added) break
  round++
}
selected.sort((a, b) => a.brand.localeCompare(b.brand) || a.capacityMl - b.capacityMl)

// ───────────────────── 输出 ─────────────────────

const money = (n) => `¥${Math.round(n).toLocaleString('en-US')}`

if (dryRun) {
  console.log(`\n汇率 USD→CNY = ${fx.rate.toFixed(4)}（${fx.source}）`)
  console.log(`候选 ${candidates.length} 个 SKU，按品牌×容量段抽样后 ${selected.length} 个\n`)
  console.log('brand        | model      | cap    | material        | USD    | CNY      | img')
  console.log('-------------|------------|--------|-----------------|--------|----------|----')
  for (const c of selected.slice(0, Math.max(limit, 24))) {
    console.log(
      [
        c.brand.padEnd(12),
        String(c.model || '-').padEnd(10),
        String(c.capacityMl + 'ml').padEnd(6),
        String(c.material || '未标注').padEnd(15),
        ('$' + c.priceUsd).padEnd(6),
        money(c.priceUsd * fx.rate).padEnd(8),
        c.image ? 'ok' : '--',
      ].join(' | '),
    )
    console.log(`             ${c.title.slice(0, 66)}`)
  }
  const brands = new Set(selected.map((c) => c.brand))
  console.log(`\n品牌覆盖: ${[...brands].join(', ')}（${brands.size} 个）`)
  console.log(`材质已核实牌号: ${selected.filter((c) => hasVerifiedGrade(c.material)).length}/${selected.length}`)
  console.log(`过滤统计: 塑料/玻璃 ${dropped.plastic}｜无牌号 ${dropped.noGrade}｜重复 ${dropped.dup}｜容量越界 ${dropped.range}｜无图 ${dropped.noImage}`)
  writeFileSync(join(OUT_DIR, 'bottle-candidates.json'), JSON.stringify({ fx, selected }, null, 1))
  console.log(`\n候选已写入 scripts/output/bottle-candidates.json`)
  process.exit(0)
}

// ───────────────────── 入库 ─────────────────────

function sqlText(v) {
  if (v === null || v === undefined) return 'NULL'
  return `'${String(v).replace(/'/g, "''")}'`
}
const sqlNum = (v) => (Number.isFinite(v) ? String(v) : 'NULL')

function fetchImage(item) {
  mkdirSync(TMP_DIR, { recursive: true })
  const raw = join(TMP_DIR, `${item.id}.raw`)
  const webp = join(TMP_DIR, `${item.id}.webp`)
  execFileSync('curl', ['-fsSL', '--max-time', '30', '-A', UA, '-o', raw, item.image], { stdio: 'pipe' })

  const py = `
import sys, json
from PIL import Image
im = Image.open(sys.argv[1]); im.load()
w, h = im.size
short, long_ = min(w, h), max(w, h)
ratio = w / h
ok = short >= 300 and 0.55 <= ratio <= 2.1
if im.mode not in ('RGB','RGBA'): im = im.convert('RGBA')
if im.mode == 'RGBA':
    bg = Image.new('RGB', im.size, (255,255,255))
    bg.paste(im, mask=im.split()[3]); im = bg
im.thumbnail((800, 800), Image.LANCZOS)
im.save(sys.argv[2], 'WEBP', quality=82, method=4)
print(json.dumps({"ok": ok, "w": w, "h": h, "ow": im.width, "oh": im.height}))
`
  const meta = JSON.parse(execFileSync(PYTHON_BIN, ['-c', py, raw, webp], { encoding: 'utf8' }))
  if (!meta.ok) throw new Error(`图片不合格 ${meta.w}x${meta.h}`)

  execFileSync(
    WRANGLER_BIN,
    ['r2', 'object', 'put', `${R2_BUCKET}/sku/${item.id}.webp`, '--file', webp,
      '--content-type', 'image/webp',
      '--cache-control', 'public, max-age=31536000, immutable', '--remote'],
    { cwd: WORKER_DIR, stdio: 'pipe' },
  )
  return { url: `${R2_PUBLIC_BASE}/sku/${item.id}.webp`, ...meta, bytes: readFileSync(webp).length }
}

async function embed(items) {
  const toml = readFileSync('/Users/alistairbo/Library/Preferences/.wrangler/config/default.toml', 'utf8')
  const token = toml.match(/oauth_token\s*=\s*"([^"]+)"/)?.[1]
  if (!token) throw new Error('未找到 wrangler oauth token')
  const lines = []
  for (let i = 0; i < items.length; i += 20) {
    const batch = items.slice(i, i + 20)
    const resp = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/ai/run/@cf/baai/bge-m3`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: batch.map((x) => x.embedText) }),
    })
    if (!resp.ok) throw new Error(`Workers AI HTTP ${resp.status}: ${(await resp.text()).slice(0, 160)}`)
    const data = await resp.json()
    const vecs = data?.result?.data ?? []
    batch.forEach((x, idx) => {
      if (!vecs[idx]) return
      lines.push(JSON.stringify({
        id: x.id,
        values: vecs[idx],
        metadata: { id: x.id, name: x.name, brand: x.brand, department: 'home_goods', product_type: 'tableware', price: x.price },
      }))
    })
  }
  const p = join(OUT_DIR, 'bottle-vectors.ndjson')
  writeFileSync(p, lines.join('\n') + '\n')
  execFileSync(WRANGLER_BIN, ['vectorize', 'upsert', VECTOR_INDEX, '--file', p], { cwd: WORKER_DIR, stdio: 'pipe' })
  return lines.length
}

const targets = selected.slice(0, limit)
console.log(`\n[1/4] 图片：下载 → 校验 → WebP → R2（${targets.length} 款）`)
const done = []
for (const t of targets) {
  try {
    const media = fetchImage(t)
    done.push({ ...t, media })
    console.log(`  ✓ ${t.id}  ${t.capacityMl}ml  ${media.w}x${media.h} → ${(media.bytes / 1024).toFixed(1)}KB`)
  } catch (e) {
    console.log(`  ✗ ${t.id}  ${e.message}`)
  }
}

console.log(`\n[2/4] 写入 D1（${done.length} 款）`)
const rows = done.map((t) => {
  const price = Math.round(t.priceUsd * fx.rate)
  const specs = {
    material: t.material || undefined,
    capacity_ml: t.capacityMl,
    _price_fx: { usd: t.priceUsd, rate: Number(fx.rate.toFixed(4)), source: fx.source },
    _model: t.model || undefined,
  }
  return {
    id: t.id,
    name: `${t.brandCn === t.brand ? t.brand : `${t.brandCn} ${t.brand}`} ${t.model || t.title} ${t.capacityMl}ml 真空保温杯`,
    brand: t.brand,
    price,
    price_display: money(price),
    url: t.url,
    description: t.body.slice(0, 400),
    image: t.media.url,
    department: 'home_goods',
    product_type: 'tableware',
    subcategory: '保温杯',
    specs,
    embedText: `${t.brand} 保温杯 真空保温 不锈钢水杯 ${t.capacityMl}ml ${t.model || ''} ${t.body.slice(0, 300)}`,
  }
})

const sql = rows.map((r) => `INSERT OR REPLACE INTO products (
  id, name, brand, price, price_display, url, description, image,
  department, product_type, subcategory, image_status, specs_json, specs_source, is_verified, vector_id
) VALUES (
  ${sqlText(r.id)}, ${sqlText(r.name)}, ${sqlText(r.brand)}, ${sqlNum(r.price)}, ${sqlText(r.price_display)},
  ${sqlText(r.url)}, ${sqlText(r.description)}, ${sqlText(r.image)},
  ${sqlText(r.department)}, ${sqlText(r.product_type)}, ${sqlText(r.subcategory)},
  'r2_verified', ${sqlText(JSON.stringify(r.specs))}, 'official_page', 1, ${sqlText(r.id)}
);`).join('\n')

const sqlPath = join(OUT_DIR, 'bottle-ingest.sql')
writeFileSync(sqlPath, sql)
execFileSync(WRANGLER_BIN, ['d1', 'execute', D1_DB, '--remote', '--file', sqlPath], { cwd: WORKER_DIR, stdio: 'inherit' })

console.log(`\n[3/4] 生成向量（bge-m3 1024 维）`)
const n = await embed(rows)
console.log(`  ✓ ${n} 条已 upsert`)

console.log(`\n[4/4] 落本地数据快照`)
writeFileSync(join(OUT_DIR, 'bottle-ingested.json'), JSON.stringify({ fx, items: rows.map(({ embedText, ...r }) => r) }, null, 1))
console.log(`  ✓ scripts/output/bottle-ingested.json`)
console.log(`\n完成 ${rows.length} 款，品牌 ${[...new Set(rows.map((r) => r.brand))].join(' / ')}`)
