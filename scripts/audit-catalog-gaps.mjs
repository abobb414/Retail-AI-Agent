#!/usr/bin/env node
/**
 * 全库缺口盘点（只读，不改任何数据）
 *
 * 统计口径以线上 D1 为准（productFacets.json 是派生产物，会滞后）。
 * 输出三张表：
 *   1. 垂类规模 —— 商品总数 < 10 的垂类（稀疏）
 *   2. 品牌集中度 —— 单一品牌占比 > 50% 的垂类（单品牌风险）
 *   3. 价位带断层 —— 入门/中端/高端某一档为空或过窄
 *
 * 另按「高频刚需概念」做关键词簇统计，因为 product_type 粒度太粗
 * （outerwear 108 件里混着冲锋衣/羽绒服/抓绒），无法回答「保温杯有几件」。
 *
 * 用法：
 *   node scripts/audit-catalog-gaps.mjs                # 用缓存快照
 *   node scripts/audit-catalog-gaps.mjs --refresh      # 先从 D1 拉全量
 *   node scripts/audit-catalog-gaps.mjs --json         # 只输出 JSON
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CACHE = join(ROOT, 'scripts/output/catalog-snapshot.json')
const REPORT = join(ROOT, 'scripts/output/catalog-gap-report.md')
const D1_DB = 'retail-ai-agent-db'
const WRANGLER_BIN = process.env.WRANGLER_BIN || 'wrangler'

const argv = new Set(process.argv.slice(2))
const refresh = argv.has('--refresh')
const jsonOnly = argv.has('--json')

// ───────────────────────── 取数 ─────────────────────────

function pullFromD1() {
  const sql = `SELECT id, name, brand, price, department, product_type, subcategory,
                      image_status, specs_source, is_verified
               FROM products ORDER BY department, product_type`
  const out = execFileSync(
    WRANGLER_BIN,
    ['d1', 'execute', D1_DB, '--remote', '--json', '--command', sql],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  // wrangler 会混入进度条/警告，截取第一个 JSON 数组
  const start = out.indexOf('[')
  const rows = JSON.parse(out.slice(start))[0].results
  mkdirSync(dirname(CACHE), { recursive: true })
  writeFileSync(CACHE, JSON.stringify({ pulled_at: new Date().toISOString(), rows }))
  return rows
}

function load() {
  if (refresh || !existsSync(CACHE)) return pullFromD1()
  return JSON.parse(readFileSync(CACHE, 'utf8')).rows
}

const rows = load()

// ───────────────────── 维度一：垂类规模 ─────────────────────

function groupBy(keyFn) {
  const m = new Map()
  for (const r of rows) {
    const k = keyFn(r) || '(unknown)'
    if (!m.has(k)) m.set(k, [])
    m.get(k).push(r)
  }
  return m
}

const byType = groupBy((r) => `${r.department}/${r.product_type}`)

// ───────────────────── 维度二：品牌集中度 ─────────────────────

function brandShare(list) {
  const c = new Map()
  for (const r of list) {
    const b = (r.brand || '(无品牌)').trim()
    c.set(b, (c.get(b) || 0) + 1)
  }
  const sorted = [...c.entries()].sort((a, b) => b[1] - a[1])
  const total = list.length || 1
  return {
    top: sorted[0],
    topShare: sorted[0] ? sorted[0][1] / total : 0,
    brandCount: sorted.length,
    list: sorted,
  }
}

// ───────────────────── 维度三：价位带 ─────────────────────

const BANDS = [
  { key: '入门', max: 300 },
  { key: '中端', max: 1000 },
  { key: '中高端', max: 3000 },
  { key: '高端', max: Infinity },
]

function bandOf(p) {
  for (const b of BANDS) if (p < b.max) return b.key
  return '高端'
}

function priceStats(list) {
  const ps = list.map((r) => Number(r.price)).filter((p) => Number.isFinite(p) && p > 0).sort((a, b) => a - b)
  if (!ps.length) return { n: 0, bands: {}, min: 0, med: 0, max: 0, emptyBands: BANDS.map((b) => b.key) }
  const q = (t) => ps[Math.min(ps.length - 1, Math.floor(ps.length * t))]
  const bands = {}
  for (const p of ps) {
    const k = bandOf(p)
    bands[k] = (bands[k] || 0) + 1
  }
  const emptyBands = BANDS.map((b) => b.key).filter((k) => !bands[k])
  return { n: ps.length, bands, min: ps[0], med: q(0.5), max: ps[ps.length - 1], emptyBands }
}

// ───────────────────── 关键词簇（真实概念粒度） ─────────────────────

const CONCEPTS = [
  // 户外冬装
  { id: 'hardshell', label: '冲锋衣', re: /冲锋衣|硬壳|hardshell|shell jacket|rain jacket/i, hint: '户外' },
  { id: 'down', label: '羽绒服', re: /羽绒|down jacket|puffer|800 ?fill|700 ?fill/i, hint: '户外' },
  { id: 'fleece', label: '抓绒衣', re: /抓绒|fleece/i, hint: '户外' },
  { id: 'trousers', label: '冲锋裤', re: /冲锋裤|软壳裤|hiking pants|ski pants/i, hint: '户外' },
  { id: 'hiking_shoes', label: '登山徒步鞋', re: /登山鞋|徒步鞋|hiking (shoe|boot)|trail (shoe|run)/i, hint: '户外' },
  // 饮水
  { id: 'bottle', label: '保温杯/水杯', re: /保温杯|水杯|随行杯|tumbler|bottle|thermos/i, hint: '家居' },
  // 清洁电器
  { id: 'robot_vacuum', label: '扫地机器人', re: /扫地机器人|扫拖|robot vacuum|roborock|roomba/i, hint: '电器' },
  { id: 'wet_dry', label: '洗地机', re: /洗地机|wet dry vacuum|floor washer/i, hint: '电器' },
  { id: 'cordless_vac', label: '无线吸尘器', re: /吸尘器|vacuum cleaner|v\d{2}\b/i, hint: '电器' },
  // 电脑外设
  { id: 'laptop', label: '笔记本电脑', re: /笔记本|thinkpad|macbook|xps|小新|yoga/i, hint: '数码' },
  { id: 'mouse', label: '鼠标', re: /鼠标|mouse|mx master/i, hint: '数码' },
  { id: 'keyboard', label: '机械键盘', re: /机械键盘|keyboard|keychron|客制化/i, hint: '数码' },
  { id: 'monitor', label: '显示器', re: /显示器|monitor|4k屏|2k屏/i, hint: '数码' },
  // 移动终端
  { id: 'phone', label: '手机', re: /手机|phone|iphone|小米1[0-9]|红米|redmi|galaxy/i, hint: '数码' },
  { id: 'tablet', label: '平板', re: /平板|ipad|matepad|pad \d/i, hint: '数码' },
  { id: 'headphone', label: '耳机', re: /耳机|headphone|earbud|wh-1000|wf-1000|airpods/i, hint: '数码' },
  // 其他高频刚需
  { id: 'backpack', label: '双肩包/背包', re: /双肩包|背包|backpack/i, hint: '服饰' },
  { id: 'luggage', label: '行李箱', re: /行李箱|拉杆箱|luggage|suitcase/i, hint: '服饰' },
  { id: 'airfryer', label: '空气炸锅', re: /空气炸锅|air fryer/i, hint: '电器' },
  { id: 'rice_cooker', label: '电饭煲', re: /电饭煲|电饭锅|rice cooker/i, hint: '电器' },
  { id: 'coffee', label: '咖啡机', re: /咖啡机|espresso|coffee machine/i, hint: '电器' },
  { id: 'hair_dryer', label: '吹风机', re: /吹风机|hair dryer|supersonic/i, hint: '电器' },
  { id: 'toothbrush', label: '电动牙刷', re: /电动牙刷|toothbrush/i, hint: '个护' },
  { id: 'shaver', label: '剃须刀', re: /剃须刀|shaver/i, hint: '个护' },
  { id: 'massage', label: '按摩椅/按摩仪', re: /按摩椅|按摩仪|massage/i, hint: '电器' },
  { id: 'purifier', label: '净化器/加湿器', re: /净化器|加湿器|purifier|humidifier/i, hint: '电器' },
  { id: 'sofa', label: '沙发', re: /沙发|sofa|couch/i, hint: '家具' },
  { id: 'mattress', label: '床垫', re: /床垫|mattress/i, hint: '家具' },
  { id: 'desk_chair', label: '办公椅', re: /办公椅|人体工学椅|office chair|gaming chair/i, hint: '家具' },
  { id: 'storage', label: '收纳柜', re: /收纳|储物柜|storage|cabinet|shelving/i, hint: '家具' },
  { id: 'bedding', label: '四件套/床品', re: /四件套|床品|被套|枕套|bedding|duvet/i, hint: '家居' },
  { id: 'tableware', label: '餐具', re: /餐具|餐盘|碗|tableware|plate|bowl/i, hint: '家居' },
  { id: 'cat_food', label: '猫粮', re: /猫粮|cat food/i, hint: '宠物' },
  { id: 'stroller', label: '婴儿推车', re: /婴儿车|推车|stroller/i, hint: '母婴' },
]

const conceptStats = CONCEPTS.map((c) => {
  const hit = rows.filter((r) => c.re.test(`${r.name} ${r.subcategory || ''}`))
  const bs = brandShare(hit)
  const ps = priceStats(hit)
  return {
    ...c,
    count: hit.length,
    brands: bs.brandCount,
    topBrand: bs.top?.[0] ?? '-',
    topShare: bs.topShare,
    min: ps.min, med: ps.med, max: ps.max,
    emptyBands: ps.emptyBands,
    ids: hit.map((r) => r.id),
  }
})

// ───────────────────── 判定规则 ─────────────────────

const THIN = 10 // 垂类 <10 件算稀疏
const CONCENTRATED = 0.5 // 单品牌 >50% 算集中
const NARROW_BRANDS = 3 // 少于 3 个品牌

const sparseTypes = [...byType.entries()]
  .map(([k, v]) => ({ type: k, count: v.length, ...summ(v) }))
  .filter((x) => x.count < THIN)
  .sort((a, b) => a.count - b.count)

function summ(list) {
  const bs = brandShare(list)
  const ps = priceStats(list)
  return { brands: bs.brandCount, topBrand: bs.top?.[0] ?? '-', topShare: bs.topShare, ...ps }
}

const concentratedTypes = [...byType.entries()]
  .map(([k, v]) => ({ type: k, count: v.length, ...summ(v) }))
  .filter((x) => x.count >= THIN && x.topShare > CONCENTRATED)
  .sort((a, b) => b.topShare - a.topShare)

const bandGaps = [...byType.entries()]
  .map(([k, v]) => ({ type: k, count: v.length, ...summ(v) }))
  .filter((x) => x.count >= THIN && x.emptyBands.length > 0)
  .sort((a, b) => b.emptyBands.length - a.emptyBands.length)

// ───────────────────── 输出 ─────────────────────

const result = {
  generated_at: new Date().toISOString(),
  total: rows.length,
  sparseTypes,
  concentratedTypes,
  bandGaps,
  concepts: conceptStats.map(({ ids, ...c }) => ({ ...c, ids: undefined, _n: ids.length })),
  conceptGaps: conceptStats
    .filter((c) => c.count < THIN || c.brands < NARROW_BRANDS)
    .sort((a, b) => a.count - b.count)
    .map(({ ids, ...c }) => c),
}

if (jsonOnly) {
  console.log(JSON.stringify(result, null, 2))
  process.exit(0)
}

const pct = (x) => `${(x * 100).toFixed(0)}%`
const money = (x) => (x ? `¥${Math.round(x).toLocaleString('en-US')}` : '-')
const L = []
const push = (s = '') => L.push(s)

push(`# 全库缺口盘点`)
push()
push(`生成时间：${result.generated_at}　数据源：线上 D1（${rows.length} 件）`)
push()
push(`> 口径说明：\`product_type\` 粒度太粗（\`outerwear\` 108 件里混着冲锋衣/羽绒服/抓绒），`)
push(`> 所以除了分类维度，另按**关键词簇**统计真实商品概念。`)
push()

push(`## 一、垂类规模（< ${THIN} 件算稀疏）`)
push()
push(`| 垂类（department/type） | 件数 | 品牌数 | 首位品牌 | 占比 | 价格带 |`)
push(`|---|---:|---:|---|---:|---|`)
for (const x of sparseTypes) push(`| \`${x.type}\` | **${x.count}** | ${x.brands} | ${x.topBrand} | ${pct(x.topShare)} | ${money(x.min)}–${money(x.max)} |`)
push()

push(`## 二、品牌集中度（单品牌 > ${pct(CONCENTRATED)}）`)
push()
push(`| 垂类 | 件数 | 首位品牌 | 占比 | 品牌数 |`)
push(`|---|---:|---|---:|---:|`)
if (!concentratedTypes.length) push(`| （无） | | | | |`)
for (const x of concentratedTypes) push(`| \`${x.type}\` | ${x.count} | **${x.topBrand}** | ${pct(x.topShare)} | ${x.brands} |`)
push()

push(`## 三、价位带断层（<300 / 300–1000 / 1000–3000 / ≥3000）`)
push()
push(`| 垂类 | 件数 | 入门 | 中端 | 中高端 | 高端 | 空档 |`)
push(`|---|---:|---:|---:|---:|---:|---|`)
for (const x of bandGaps) {
  const b = x.bands || {}
  push(`| \`${x.type}\` | ${x.count} | ${b['入门'] || 0} | ${b['中端'] || 0} | ${b['中高端'] || 0} | ${b['高端'] || 0} | ${x.emptyBands.join('、')} |`)
}
push()

push(`## 四、关键词簇（真实商品概念）`)
push()
push(`| 概念 | 件数 | 品牌数 | 首位品牌 | 占比 | 价格中位 | 品牌不足 |`)
push(`|---|---:|---:|---|---:|---:|---|`)
for (const c of conceptStats) {
  const flag = c.count < THIN ? '**稀少**' : c.brands < NARROW_BRANDS ? '**单品牌**' : ''
  push(`| ${c.label} | ${c.count} | ${c.brands} | ${c.topBrand} | ${pct(c.topShare)} | ${money(c.med)} | ${flag} |`)
}
push()

push(`## 五、需优先补货的概念（件数 < ${THIN} 或品牌 < ${NARROW_BRANDS}）`)
push()
for (const c of result.conceptGaps) {
  push(`- **${c.label}**：${c.count} 件 / ${c.brands} 个品牌${c.count === 0 ? '（**完全空白**）' : ''}`)
}
push()

mkdirSync(dirname(REPORT), { recursive: true })
writeFileSync(REPORT, L.join('\n'))
console.log(L.join('\n'))
console.log(`\n报告已写入 ${REPORT}`)
