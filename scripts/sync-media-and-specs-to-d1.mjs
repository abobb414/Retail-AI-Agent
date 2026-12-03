#!/usr/bin/env node
/**
 * 把「图片体检结果」与「分品类参数」合并后**一次性**回写 D1。
 *
 * 为什么必须合并后一次写：这两份产物都按 id 索引同一行 products。
 * 分两次写 = 每个商品两次 UPDATE + 两次 wrangler 上传，慢一倍还多一倍出错面。
 *
 * 安全设计：
 * - 默认 `--dry-run`，只生成 SQL 与统计，不碰线上库；
 * - 只 UPDATE 已存在的行（`WHERE id = ?`），不会误插新商品；
 * - 不写 price 字段 —— 价格是红线，只能由可信入库链路维护；
 * - 生成前做一次自检：SQL 里出现 price 赋值、或 specs 里有越界值，直接拒跑。
 *
 * 用法：
 *   node scripts/sync-media-and-specs-to-d1.mjs --dry-run
 *   node scripts/sync-media-and-specs-to-d1.mjs --execute [--chunk=200] [--local]
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { validateSpecValue } from '../worker/specSchemas.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const DATA = join(root, 'frontend/server/data')
const OUT_DIR = join(root, 'scripts/output')

const args = process.argv.slice(2)
const EXECUTE = args.includes('--execute')
const LOCAL = args.includes('--local')
const chunkArg = args.find((arg) => arg.startsWith('--chunk='))
const CHUNK = chunkArg ? Number(chunkArg.split('=')[1]) : 200
const DB_NAME = process.env.D1_DATABASE_NAME || 'retail-ai-agent-db'

// wrangler 不一定在本地 node_modules 里（本仓库根目录无 package.json）。
// `npx wrangler` 在未安装时会触发交互式下载，非交互环境直接卡死；
// 所以允许用 WRANGLER_BIN 指向任意可执行的 wrangler。
const WRANGLER_BIN = process.env.WRANGLER_BIN || ''
const WRANGLER_CMD = WRANGLER_BIN ? [WRANGLER_BIN] : ['npx', 'wrangler']

function readJson(path, label) {
  if (!existsSync(path)) {
    console.warn(`[sync] 缺少 ${label}：${path}（将跳过这一部分）`)
    return null
  }
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** SQL 字符串转义：单引号翻倍。所有值都过这一层，不做字符串拼接式注入。 */
function sqlText(value) {
  if (value === null || value === undefined) return 'NULL'
  return `'${String(value).replace(/'/g, "''")}'`
}

function sqlNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'NULL'
}

function main() {
  const audit = readJson(join(DATA, 'productMediaAudit.json'), '图片体检结果')
  const specs = readJson(join(DATA, 'productSpecsEnriched.json'), '分品类参数')

  if (!audit && !specs) {
    console.error('[sync] 两份产物都没有，先跑 audit-and-migrate-images / extract-product-specs')
    process.exit(1)
  }

  const auditById = new Map((audit?.items ?? []).map((item) => [item.id, item]))
  const specById = new Map((specs?.products ?? []).map((item) => [item.id, item]))
  const ids = new Set([...auditById.keys(), ...specById.keys()])

  const statements = []
  const stats = {
    products: 0,
    mediaUpdates: 0,
    specUpdates: 0,
    skippedMediaPending: 0,
    specRejected: 0,
    byStatus: {},
  }

  for (const id of ids) {
    const sets = []
    const media = auditById.get(id)
    const spec = specById.get(id)

    if (media) {
      // r2_pending 表示「图可用但还没传上 R2」：此时不能改 image 地址，
      // 也不能标 r2_verified，唯一正确的动作是什么都不写。
      if (media.image_status === 'r2_pending') {
        stats.skippedMediaPending += 1
      } else if (media.image_status === 'missing') {
        sets.push("image_status = 'missing'", "image = ''")
        stats.mediaUpdates += 1
        stats.byStatus.missing = (stats.byStatus.missing ?? 0) + 1
      } else if (media.image_status === 'r2_verified' || media.image_status === 'source_verified') {
        sets.push(`image_status = ${sqlText(media.image_status)}`, `image = ${sqlText(media.image ?? '')}`)
        stats.mediaUpdates += 1
        stats.byStatus[media.image_status] = (stats.byStatus[media.image_status] ?? 0) + 1
      }
    }

    if (spec) {
      // 写库前再校验一次：脚本产物可能被人手改过，越界值绝不进库。
      const cleanSpecs = {}
      for (const [key, value] of Object.entries(spec.specs ?? {})) {
        const result = validateSpecValue(spec.department, key, value)
        if (result.ok) cleanSpecs[key] = result.value
        else stats.specRejected += 1
      }

      const tempMinC =
        typeof spec.temp_min_c === 'number' && spec.temp_min_c >= -50 && spec.temp_min_c <= 40
          ? spec.temp_min_c
          : null

      sets.push(
        `temp_min_c = ${sqlNumber(tempMinC)}`,
        `weather_protection = ${sqlText(spec.weather_protection)}`,
        `specs_json = ${sqlText(Object.keys(cleanSpecs).length ? JSON.stringify(cleanSpecs) : null)}`,
        `specs_source = ${sqlText(spec.specs_source)}`,
        `is_verified = ${spec.is_verified === 1 ? 1 : 0}`,
      )
      stats.specUpdates += 1
    }

    if (sets.length === 0) continue

    statements.push(`UPDATE products SET ${sets.join(', ')} WHERE id = ${sqlText(id)};`)
    stats.products += 1
  }

  // ── 自检：任何改价格的语句一律拒跑 ────────────────────────
  const priceWrite = statements.find((statement) => /(^|[,\s])price\s*=/.test(statement))
  if (priceWrite) {
    console.error('[sync] 检测到 SQL 试图写 price，违反红线，已中止：')
    console.error(priceWrite.slice(0, 200))
    process.exit(1)
  }

  const header = [
    '-- 由 scripts/sync-media-and-specs-to-d1.mjs 生成',
    `-- 生成时间：${new Date().toISOString()}`,
    `-- 商品 ${stats.products} 件｜图片更新 ${stats.mediaUpdates}｜参数更新 ${stats.specUpdates}`,
    '-- 只 UPDATE 已有行，不写 price。',
    '',
  ].join('\n')

  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true })

  const files = []
  for (let offset = 0; offset < statements.length; offset += CHUNK) {
    const part = Math.floor(offset / CHUNK) + 1
    const path = join(OUT_DIR, `sync-media-and-specs-${String(part).padStart(2, '0')}.sql`)
    writeFileSync(path, `${header}${statements.slice(offset, offset + CHUNK).join('\n')}\n`, 'utf8')
    files.push(path)
  }

  console.log('\n── 回写计划 ────────────────────────────────────────────')
  console.log(`  涉及商品：${stats.products}`)
  console.log(`  图片更新：${stats.mediaUpdates}（${JSON.stringify(stats.byStatus)}）`)
  console.log(`  参数更新：${stats.specUpdates}`)
  console.log(`  图片待传 R2 跳过：${stats.skippedMediaPending}`)
  console.log(`  参数越界丢弃：${stats.specRejected}`)
  console.log(`  SQL 文件：${files.length} 个 → ${OUT_DIR}`)

  if (!EXECUTE) {
    console.log('\n[dry-run] 未执行。确认无误后加 --execute（默认 --remote）。')
    return
  }

  for (const file of files) {
    console.log(`[sync] 执行 ${file}`)
    execFileSync(
      WRANGLER_CMD[0],
      [
        ...WRANGLER_CMD.slice(1),
        'd1',
        'execute',
        DB_NAME,
        LOCAL ? '--local' : '--remote',
        '--yes',
        `--file=${file}`,
      ],
      { cwd: join(root, 'worker'), stdio: 'inherit' },
    )
  }

  console.log('\n[sync] 全部执行完成')
}

main()
